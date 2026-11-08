/* MV3 service worker. Only the lifecycle queue mutates persisted sessions. */
(() => {
  'use strict';
  const SOURCE = 'weread-auto-reader';
  const STORE = 'wereadAutoReaderBackgroundSessions';
  const ALARM = 'weread-auto-reader-recovery';
  const OFFSCREEN_URL = chrome.runtime.getURL('offscreen.html');
  const PULSE_TIMEOUT = 8000;
  const MAX_FAILURES = 3;
  const sessions = new Map();
  const inFlight = new Map();
  let loaded = false;
  let queue = Promise.resolve();

  function serial(work) {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  }
  const errorText = error => error instanceof Error ? error.message : String(error);
  const isMissingTab = error => /No tab|Invalid tab ID|tab.*closed/i.test(errorText(error));
  const tokenValid = token => typeof token === 'string' && token.length > 0 && token.length <= 200;
  function readerURL(value) {
    try {
      const url = new URL(value);
      return url.origin === 'https://weread.qq.com' && /^\/web\/reader\/[^/]+/.test(url.pathname);
    } catch { return false; }
  }
  function contentSender(sender) {
    return sender?.id === chrome.runtime.id && Number.isInteger(sender.tab?.id) && sender.tab.id >= 0 &&
      sender.frameId === 0 && typeof sender.documentId === 'string' && sender.documentId.length > 0 && readerURL(sender.url);
  }
  function pulseSender(sender) {
    return sender?.id === chrome.runtime.id && !sender.tab && sender.url === OFFSCREEN_URL;
  }
  function sameSession(record) {
    // Object identity also rejects a repeated token in a replacement document.
    return sessions.get(record.tabId) === record && record.phase === 'active';
  }
  function persistedRecord(record) {
    return {
      tabId: record.tabId, token: record.token, documentId: record.documentId,
      originalAutoDiscardable: record.originalAutoDiscardable,
      phase: record.phase, failures: record.failures
    };
  }
  async function save() {
    await chrome.storage.session.set({[STORE]: {version: 1, sessions: [...sessions.values()].map(persistedRecord)}});
  }
  async function load() {
    if (loaded) return;
    const data = (await chrome.storage.session.get(STORE))[STORE];
    for (const item of data?.version === 1 && Array.isArray(data.sessions) ? data.sessions : []) {
      if (!Number.isInteger(item.tabId) || item.tabId < 0 || !tokenValid(item.token) ||
          typeof item.documentId !== 'string' || !item.documentId || typeof item.originalAutoDiscardable !== 'boolean') continue;
      sessions.set(item.tabId, {
        ...persistedRecord(item), phase: item.phase === 'restoring' ? 'restoring' : 'active',
        failures: Number.isInteger(item.failures) ? Math.max(0, Math.min(MAX_FAILURES, item.failures)) : 0
      });
    }
    loaded = true;
  }
  async function hasOffscreen() {
    return (await chrome.runtime.getContexts({contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [OFFSCREEN_URL]})).length > 0;
  }
  function bounded(promise, timeout = PULSE_TIMEOUT) {
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Background pulse timed out')), timeout);
    });
    return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
  }
  async function syncResources() {
    const active = [...sessions.values()].some(record => record.phase === 'active');
    // Restorations keep the recovery alarm until the original tab setting is restored.
    if (sessions.size) await chrome.alarms.create(ALARM, {periodInMinutes: 1});
    if (active) {
      if (!await hasOffscreen()) {
        await chrome.offscreen.createDocument({
          url: 'offscreen.html', reasons: ['WORKERS'],
          justification: 'Run a dedicated Worker to schedule explicitly enabled background reading sessions.'
        });
      }
    } else {
      if (await hasOffscreen()) {
        // Closing destroys its Worker as well. Do not stop the Worker first: if closeDocument
        // fails, a surviving document must remain usable by a subsequent reading session.
        await chrome.offscreen.closeDocument();
      }
      if (!sessions.size) await chrome.alarms.clear(ALARM);
    }
  }
  async function remove(record, tabClosed = false) {
    if (sessions.get(record.tabId) !== record) return;
    // Persist restoration intent before touching the browser setting. SW restarts can finish it.
    record.phase = 'restoring';
    await save();
    if (!tabClosed) {
      try {
        await chrome.tabs.update(record.tabId, {autoDiscardable: record.originalAutoDiscardable});
      } catch (error) {
        if (!isMissingTab(error)) throw error;
      }
    }
    sessions.delete(record.tabId);
    try { await save(); }
    catch (error) {
      sessions.set(record.tabId, record);
      throw error;
    }
  }
  async function cleanup(record, tabClosed = false) {
    try { await remove(record, tabClosed); }
    finally { await syncResources(); }
  }
  function launchPulse(record) {
    if (!sameSession(record) || inFlight.has(record.tabId)) return;
    const flight = {record};
    inFlight.set(record.tabId, flight);
    const message = {source: SOURCE, action: 'background-tick', token: record.token};
    // Do not hold the lifecycle queue while waiting for content: stop/start must remain responsive.
    bounded(Promise.resolve().then(() => chrome.tabs.sendMessage(record.tabId, message, {documentId: record.documentId})))
      .then(response => serial(async () => {
        if (!sameSession(record)) return;
        if (response?.token !== record.token || typeof response.active !== 'boolean') {
          await failPulse(record);
        } else if (!response.active) {
          await cleanup(record);
        } else if (record.failures) {
          record.failures = 0;
          await save();
        }
      }), () => serial(() => failPulse(record)))
      .catch(error => console.warn('[WeRead background]', errorText(error)))
      .finally(() => { if (inFlight.get(record.tabId) === flight) inFlight.delete(record.tabId); });
  }
  async function failPulse(record) {
    if (!sameSession(record)) return;
    record.failures++;
    if (record.failures >= MAX_FAILURES) await cleanup(record);
    else await save();
  }
  async function recover() {
    await load();
    for (const record of [...sessions.values()]) {
      if (record.phase === 'restoring') {
        try { await remove(record); }
        catch (error) { console.warn('[WeRead background] Restore pending:', errorText(error)); }
        continue;
      }
      try {
        const tab = await chrome.tabs.get(record.tabId);
        if (!readerURL(tab.url) || tab.discarded) {
          await remove(record);
          continue;
        }
        if (tab.autoDiscardable !== false) await chrome.tabs.update(record.tabId, {autoDiscardable: false});
      } catch (error) {
        if (isMissingTab(error)) await remove(record, true);
        else {
          record.failures++;
          if (record.failures >= MAX_FAILURES) await remove(record);
        }
      }
    }
    await save();
    await syncResources();
    for (const record of sessions.values()) launchPulse(record);
  }
  async function start(sender, token) {
    await load();
    const tabId = sender.tab.id;
    const previous = sessions.get(tabId);
    // Duplicated delivery of start is idempotent; it does not replace an in-flight identity.
    if (previous?.phase === 'active' && previous.token === token && previous.documentId === sender.documentId) {
      await syncResources();
      return;
    }
    const tab = await chrome.tabs.get(tabId);
    if (!readerURL(tab.url) || tab.discarded) throw new Error('The reading tab is no longer available');
    const record = {
      tabId, token, documentId: sender.documentId,
      originalAutoDiscardable: previous ? previous.originalAutoDiscardable : tab.autoDiscardable !== false,
      phase: 'active', failures: 0
    };
    sessions.set(tabId, record);
    try {
      // Store the original setting first, so a worker interruption cannot strand a protected tab.
      await save();
      await chrome.tabs.update(tabId, {autoDiscardable: false});
      await syncResources();
    } catch (error) {
      if (previous) {
        sessions.set(tabId, previous);
        try { await save(); } catch { /* Return the original initialization error. */ }
      } else {
        try { await remove(record); }
        catch (rollbackError) { console.warn('[WeRead background] Rollback pending:', errorText(rollbackError)); }
      }
      try { await syncResources(); } catch { /* The recovery alarm retries any persisted restoration. */ }
      throw error;
    }
  }
  async function stop(sender, token) {
    await load();
    const record = sessions.get(sender.tab.id);
    if (!record || record.token !== token || record.documentId !== sender.documentId) return;
    await cleanup(record);
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.source !== SOURCE || message.target !== 'background') return false;
    const action = message.action;
    if (action === 'background-pulse') {
      if (!pulseSender(sender)) { sendResponse({ok: false, error: 'Invalid offscreen sender'}); return false; }
      serial(async () => {
        await load();
        for (const record of sessions.values()) launchPulse(record);
      }).then(() => sendResponse({ok: true}), error => sendResponse({ok: false, error: errorText(error)}));
      return true;
    }
    if (action !== 'background-start' && action !== 'background-stop') {
      sendResponse({ok: false, error: 'Unknown background action'});
      return false;
    }
    if (!contentSender(sender) || !tokenValid(message.token)) {
      sendResponse({ok: false, error: 'Invalid reader sender or session token'});
      return false;
    }
    serial(() => action === 'background-start' ? start(sender, message.token) : stop(sender, message.token))
      .then(() => sendResponse({ok: true}), error => sendResponse({ok: false, error: errorText(error)}));
    return true;
  });
  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === ALARM) serial(recover).catch(error => console.warn('[WeRead background] Recovery:', errorText(error)));
  });
  chrome.tabs.onRemoved.addListener(tabId => {
    serial(async () => {
      // A tab event can wake a new SW before its session storage has been read.
      await load();
      const record = sessions.get(tabId);
      if (record) await cleanup(record, true);
    }).catch(error => console.warn('[WeRead background] Closed tab:', errorText(error)));
  });
  chrome.tabs.onUpdated.addListener((tabId, changes) => {
    // SPA chapter URL changes remain active. A full-page load or leaving the reader releases the document.
    if (changes.status !== 'loading' && !(changes.url && !readerURL(changes.url))) return;
    const recordAtEvent = sessions.get(tabId);
    const coldEvent = !loaded;
    serial(async () => {
      await load();
      // On a cold wake, this queued cleanup precedes later start messages. Once loaded,
      // preserve the observed identity so delayed navigation cannot release a replacement run.
      const record = recordAtEvent || (coldEvent ? sessions.get(tabId) : null);
      if (record) await cleanup(record);
    }).catch(error => console.warn('[WeRead background] Navigation:', errorText(error)));
  });
  // Runs on every SW incarnation, not only extension/browser startup.
  serial(recover).catch(error => console.warn('[WeRead background] Initialization:', errorText(error)));
})();
