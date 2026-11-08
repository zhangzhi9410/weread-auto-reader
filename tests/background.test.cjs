'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const script = fs.readFileSync(path.join(__dirname, '../weread-auto-reader/background.js'), 'utf8');
const offscreenScript = fs.readFileSync(path.join(__dirname, '../weread-auto-reader/offscreen.js'), 'utf8');
const workerScript = fs.readFileSync(path.join(__dirname, '../weread-auto-reader/heartbeat-worker.js'), 'utf8');
const SOURCE = 'weread-auto-reader';
const STORE = 'wereadAutoReaderBackgroundSessions';
const ALARM = 'weread-auto-reader-recovery';
const ID = 'test-extension-id';
const EXTENSION_URL = `chrome-extension://${ID}/`;
const READER_URL = 'https://weread.qq.com/web/reader/test-book';
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const settle = async () => { for (let n = 0; n < 3; n++) await new Promise(setImmediate); };
function event() {
  const callbacks = [];
  return {addListener: fn => callbacks.push(fn), emit: (...args) => callbacks.map(fn => fn(...args)), callbacks};
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {resolve = yes; reject = no;});
  return {promise, resolve, reject};
}
function sharedState() {
  return {
    storage: {}, tabs: new Map([[1, {id: 1, url: READER_URL, autoDiscardable: true, discarded: false}]]),
    offscreen: false, alarms: new Map(), updates: [], sent: [], runtimeSent: [], creates: [], closes: 0,
    failures: {}, log: [], respond: async (_tabId, message) => ({active: true, token: message.token})
  };
}
function createHarness(shared = sharedState()) {
  const timers = new Map();
  let nextTimer = 1, now = 0;
  const onMessage = event(), onRemoved = event(), onUpdated = event(), onAlarm = event();
  function fail(operation) {
    if (shared.failures[operation] > 0) {
      shared.failures[operation]--;
      throw new Error(`Mock ${operation} failed`);
    }
  }
  const chrome = {
    runtime: {
      id: ID, getURL: file => EXTENSION_URL + file, onMessage,
      getContexts: async filter => {
        fail('contexts');
        assert.deepEqual(clone(filter), {contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [EXTENSION_URL + 'offscreen.html']});
        return shared.offscreen ? [{contextType: 'OFFSCREEN_DOCUMENT', documentUrl: EXTENSION_URL + 'offscreen.html'}] : [];
      },
      sendMessage: async message => { shared.runtimeSent.push(clone(message)); return {ok: true}; }
    },
    storage: {session: {
      get: async key => {fail('get'); return {[key]: clone(shared.storage[key])};},
      set: async data => {fail('save'); Object.assign(shared.storage, clone(data));}
    }},
    tabs: {
      onRemoved, onUpdated,
      get: async tabId => {fail('tabGet'); const tab = shared.tabs.get(tabId); if (!tab) throw new Error(`No tab with id: ${tabId}`); return clone(tab);},
      update: async (tabId, update) => {
        fail(update.autoDiscardable ? 'restore' : 'protect');
        const tab = shared.tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        shared.updates.push({tabId, update: clone(update)});
        Object.assign(tab, clone(update));
        return clone(tab);
      },
      sendMessage: async (tabId, message, options) => {
        shared.sent.push({tabId, message: clone(message), options: clone(options)});
        return shared.respond(tabId, clone(message), clone(options));
      }
    },
    offscreen: {
      createDocument: async options => {
        fail('create');
        assert.equal(shared.offscreen, false, 'only one offscreen document can exist');
        shared.creates.push(clone(options)); shared.offscreen = true;
      },
      closeDocument: async () => {fail('close'); shared.offscreen = false; shared.closes++;}
    },
    alarms: {
      onAlarm,
      create: async (name, options) => {fail('alarm'); shared.alarms.set(name, clone(options));},
      clear: async name => shared.alarms.delete(name)
    }
  };
  const context = vm.createContext({
    chrome, URL, console: {warn: (...args) => shared.log.push(args.join(' '))},
    setTimeout: (fn, delay) => {const id = nextTimer++; timers.set(id, {fn, at: now + delay}); return id;},
    clearTimeout: id => timers.delete(id)
  });
  vm.runInContext(script, context, {filename: 'background.js'});
  function sender(tabId = 1, documentId = `document-${tabId}`) {
    return {id: ID, tab: {id: tabId}, frameId: 0, documentId, url: READER_URL};
  }
  function request(action, token = 'run-1', from = sender()) {
    return raw({source: SOURCE, target: 'background', action, token}, from);
  }
  function raw(message, from) {
    return new Promise(resolve => {
      const keep = onMessage.callbacks[0](clone(message), clone(from), value => resolve(clone(value)));
      if (keep === false && (message?.source !== SOURCE || message?.target !== 'background')) resolve(undefined);
    });
  }
  return {
    shared, chrome, context, sender, request, raw,
    records: () => shared.storage[STORE]?.sessions || [],
    start: (token = 'run-1', from = sender()) => request('background-start', token, from),
    stop: (token = 'run-1', from = sender()) => request('background-stop', token, from),
    pulse: () => request('background-pulse', undefined, {id: ID, url: EXTENSION_URL + 'offscreen.html'}),
    alarm: async () => {onAlarm.emit({name: ALARM}); await settle();},
    advance: async delta => {
      now += delta;
      for (const [id, timer] of [...timers]) if (timer.at <= now) {timers.delete(id); timer.fn();}
      await settle();
    },
    restart: () => {timers.clear(); return createHarness(shared);},
    removeTab: async tabId => {shared.tabs.delete(tabId); onRemoved.emit(tabId); await settle();},
    navigate: async (tabId, changes) => {if (changes.url) shared.tabs.get(tabId).url = changes.url; onUpdated.emit(tabId, clone(changes)); await settle();}
  };
}

test('start protects the tab and stop restores its exact original value, closes offscreen and clears alarm', async () => {
  const h = createHarness();
  assert.deepEqual(await h.start(), {ok: true});
  assert.equal(h.shared.tabs.get(1).autoDiscardable, false);
  assert.equal(h.records()[0].originalAutoDiscardable, true);
  assert.deepEqual(h.shared.creates, [{url: 'offscreen.html', reasons: ['WORKERS'], justification: 'Run a dedicated Worker to schedule explicitly enabled background reading sessions.'}]);
  assert.deepEqual(h.shared.alarms.get(ALARM), {periodInMinutes: 1});
  assert.deepEqual(await h.stop(), {ok: true});
  assert.equal(h.shared.tabs.get(1).autoDiscardable, true);
  assert.equal(h.shared.offscreen, false);
  assert.equal(h.shared.closes, 1);
  assert.equal(h.shared.alarms.size, 0);
  assert.equal(h.records().length, 0);
  assert.equal(h.shared.runtimeSent.length, 0, 'do not kill the Worker before closeDocument succeeds');
});

test('preexisting autoDiscardable=false is preserved after stopping', async () => {
  const state = sharedState();state.tabs.get(1).autoDiscardable = false;
  const h = createHarness(state);await h.start();await h.stop();
  assert.equal(state.tabs.get(1).autoDiscardable, false);
});

test('multiple tabs share one offscreen worker and stopping one does not stop the other', async () => {
  const h = createHarness();h.shared.tabs.set(2, {id: 2, url: READER_URL, autoDiscardable: true});
  await h.start();await h.start('run-2', h.sender(2));
  assert.equal(h.shared.creates.length, 1);
  await h.pulse();await settle();
  assert.deepEqual(h.shared.sent.map(call => call.options), [{documentId: 'document-1'}, {documentId: 'document-2'}]);
  await h.stop();assert.equal(h.shared.offscreen, true);assert.equal(h.records().length, 1);
  await h.stop('run-2', h.sender(2));assert.equal(h.shared.offscreen, false);assert.equal(h.shared.alarms.size, 0);
});

test('old-token stop and old-document stop cannot remove the replacement run', async () => {
  const h = createHarness();await h.start('old');await h.start('new', h.sender(1, 'new-document'));
  await h.stop('old');await h.stop('new', h.sender(1, 'document-1'));
  assert.equal(h.records()[0].token, 'new');assert.equal(h.records()[0].documentId, 'new-document');
  await h.stop('new', h.sender(1, 'new-document'));
  assert.equal(h.shared.tabs.get(1).autoDiscardable, true);
});

test('one pulse per tab is in flight; late inactive response cannot remove a new run', async () => {
  const h = createHarness();const pending = deferred();h.shared.respond = () => pending.promise;
  await h.start('old');await h.pulse();await h.pulse();await settle();
  assert.equal(h.shared.sent.length, 1);
  await h.start('new');await h.pulse();assert.equal(h.shared.sent.length, 1);
  pending.resolve({active: false, token: 'old'});await settle();
  assert.equal(h.records()[0].token, 'new');assert.equal(h.records()[0].failures, 0);
  h.shared.respond = async (_id, message) => ({active: true, token: message.token});
  await h.pulse();await settle();
  assert.equal(h.shared.sent.length, 2);assert.equal(h.shared.sent[1].message.token, 'new');
});

test('late pulse rejection and timeout cannot penalize a replacement run', async () => {
  for (const failure of ['reject', 'timeout']) {
    const h = createHarness();const pending = deferred();h.shared.respond = () => pending.promise;
    await h.start('old');await h.pulse();await settle();await h.start('new');
    if (failure === 'reject') pending.reject(new Error('Old document disappeared'));
    else await h.advance(8001);
    await settle();assert.equal(h.records()[0].token, 'new');assert.equal(h.records()[0].failures, 0);
  }
});

test('sender validation rejects other extensions, subframes, bad hosts, missing tab and missing document', async () => {
  const h = createHarness();
  const invalid = [
    {...h.sender(), id: 'different-id'}, {...h.sender(), frameId: 1}, {...h.sender(), frameId: undefined},
    {...h.sender(), tab: undefined}, {...h.sender(), tab: {id: -1}}, {...h.sender(), documentId: undefined},
    {...h.sender(), documentId: ''}, {...h.sender(), url: 'http://weread.qq.com/web/reader/book'},
    {...h.sender(), url: 'https://weread.qq.com.evil.example/web/reader/book'},
    {...h.sender(), url: 'https://weread.qq.com/web/shelf'}, {...h.sender(), url: 'https://weread.qq.com/web/reader/'},
    {...h.sender(), url: 'https://evil.example/?next=https://weread.qq.com/web/reader/book'}
  ];
  for (const sender of invalid) assert.equal((await h.start('run', sender)).ok, false);
  assert.equal(h.shared.creates.length, 0);assert.equal(h.records().length, 0);
  for (const token of ['', null, 123, 'x'.repeat(201)]) assert.equal((await h.start(token)).ok, false);
});

test('offscreen pulses require exact extension URL, same extension id and no tab', async () => {
  const h = createHarness();await h.start();
  for (const sender of [h.sender(), {id: ID, url: EXTENSION_URL + 'offscreen.html?x'}, {id: 'foreign', url: EXTENSION_URL + 'offscreen.html'}, {id: ID, url: EXTENSION_URL + 'offscreen.html', tab: {id: 1}}]) {
    assert.equal((await h.request('background-pulse', undefined, sender)).ok, false);
  }
  assert.equal(h.shared.sent.length, 0);
  assert.deepEqual(await h.pulse(), {ok: true});await settle();assert.equal(h.shared.sent.length, 1);
  assert.deepEqual(h.shared.sent[0].message, {source: SOURCE, action: 'background-tick', token: 'run-1'});
});

test('closed tab cleanup removes stored session and shared resources', async () => {
  const h = createHarness();await h.start();await h.removeTab(1);
  assert.equal(h.records().length, 0);assert.equal(h.shared.offscreen, false);assert.equal(h.shared.alarms.size, 0);
});

test('chapter SPA URL change stays active, full-page navigation and leaving reader release it', async () => {
  const h = createHarness();await h.start();
  await h.navigate(1, {url: READER_URL + '-next-chapter'});
  assert.equal(h.records().length, 1);
  await h.navigate(1, {status: 'loading'});
  assert.equal(h.records().length, 0);assert.equal(h.shared.tabs.get(1).autoDiscardable, true);
  await h.start('run-2');await h.navigate(1, {url: 'https://weread.qq.com/web/shelf'});
  assert.equal(h.records().length, 0);assert.equal(h.shared.tabs.get(1).autoDiscardable, true);
});

test('service worker restart restores session, reuses offscreen, targets stored document and retains original setting', async () => {
  let h = createHarness();await h.start('persisted-run');
  h = h.restart();await settle();
  assert.equal(h.records()[0].token, 'persisted-run');assert.equal(h.shared.creates.length, 1);
  assert.equal(h.shared.sent.at(-1).options.documentId, 'document-1');
  await h.stop('persisted-run');assert.equal(h.shared.tabs.get(1).autoDiscardable, true);
});

test('recovery alarm recreates missing offscreen and reconciles inactive content sessions', async () => {
  const h = createHarness();await h.start();h.shared.offscreen = false;
  await h.alarm();assert.equal(h.shared.creates.length, 2);
  h.shared.respond = async (_id, message) => ({active: false, token: message.token});
  await h.alarm();assert.equal(h.records().length, 0);assert.equal(h.shared.offscreen, false);assert.equal(h.shared.alarms.size, 0);
});

test('restart removes orphan tab records instead of protecting unrelated navigation', async () => {
  let h = createHarness();await h.start();h.shared.tabs.get(1).url = 'https://example.com/';
  h = h.restart();await settle();
  assert.equal(h.records().length, 0);assert.equal(h.shared.tabs.get(1).autoDiscardable, true);assert.equal(h.shared.offscreen, false);
});

test('three failed pulses clean up, but success resets consecutive failure count', async () => {
  const h = createHarness();await h.start();h.shared.respond = async () => {throw new Error('Content unavailable');};
  for (let n = 0; n < 2; n++) {await h.pulse();await settle();}
  assert.equal(h.records()[0].failures, 2);
  h.shared.respond = async (_id, message) => ({active: true, token: message.token});
  await h.pulse();await settle();assert.equal(h.records()[0].failures, 0);
  h.shared.respond = async () => {throw new Error('Content unavailable');};
  for (let n = 0; n < 3; n++) {await h.pulse();await settle();}
  assert.equal(h.records().length, 0);assert.equal(h.shared.tabs.get(1).autoDiscardable, true);assert.equal(h.shared.offscreen, false);
});

test('unanswered sendMessage has an eight-second bound and repeated timeouts release session', async () => {
  const h = createHarness();await h.start();h.shared.respond = () => new Promise(() => {});
  for (let n = 0; n < 3; n++) {
    await h.pulse();await settle();await h.advance(7999);
    assert.equal(h.shared.sent.length, n + 1);
    await h.pulse();assert.equal(h.shared.sent.length, n + 1, 'no overlapping dispatch before timeout');
    await h.advance(2);
  }
  assert.equal(h.records().length, 0);assert.equal(h.shared.tabs.get(1).autoDiscardable, true);assert.equal(h.shared.alarms.size, 0);
});

test('stop is responsive while content acknowledgement is still pending', async () => {
  const h = createHarness();await h.start();h.shared.respond = () => new Promise(() => {});
  await h.pulse();await settle();
  assert.deepEqual(await h.stop(), {ok: true});assert.equal(h.shared.offscreen, false);
  await h.advance(8001);assert.equal(h.records().length, 0);
});

test('invalid or mismatched pulse acknowledgement is retried rather than treated as current inactivity', async () => {
  const h = createHarness();await h.start('current');
  h.shared.respond = async () => ({active: false, token: 'old'});
  await h.pulse();await settle();assert.equal(h.records()[0].token, 'current');assert.equal(h.records()[0].failures, 1);
});

test('initialization failures roll back tab protection, stored session, offscreen and alarm', async () => {
  for (const operation of ['save', 'protect', 'create', 'alarm']) {
    const h = createHarness();await settle();h.shared.failures[operation] = 1;
    const result = await h.start();
    assert.equal(result.ok, false, operation);assert.match(result.error, new RegExp(operation));
    assert.equal(h.records().length, 0, operation);
    assert.equal(h.shared.tabs.get(1).autoDiscardable, true, operation);
    assert.equal(h.shared.offscreen, false, operation);assert.equal(h.shared.alarms.size, 0, operation);
  }
});

test('failed restoration is persisted and recovery retries it without keeping a worker alive', async () => {
  const h = createHarness();await h.start();h.shared.failures.restore = 1;
  assert.equal((await h.stop()).ok, false);
  assert.equal(h.records()[0].phase, 'restoring');assert.equal(h.shared.offscreen, false);
  assert.equal(h.shared.alarms.has(ALARM), true);
  await h.alarm();assert.equal(h.records().length, 0);assert.equal(h.shared.tabs.get(1).autoDiscardable, true);assert.equal(h.shared.alarms.size, 0);
});

test('duplicate start is idempotent and does not overwrite original autoDiscardable', async () => {
  const h = createHarness();await h.start();await h.start();
  assert.equal(h.shared.updates.length, 1);assert.equal(h.shared.creates.length, 1);
  assert.equal(h.records()[0].originalAutoDiscardable, true);
});

test('cold worker wake does not miss a full-page loading event before storage resolves', async () => {
  let h = createHarness();await h.start('persisted');
  h = h.restart();
  h.chrome.tabs.onUpdated.emit(1, {status: 'loading'});
  await settle();
  assert.equal(h.records().length, 0);assert.equal(h.shared.tabs.get(1).autoDiscardable, true);
  assert.equal(h.shared.offscreen, false);assert.equal(h.shared.alarms.size, 0);
});

test('cold worker wake handles tab removal and does not retain orphan sessions', async () => {
  let h = createHarness();await h.start('persisted');h = h.restart();
  h.shared.tabs.delete(1);h.chrome.tabs.onRemoved.emit(1);await settle();
  assert.equal(h.records().length, 0);assert.equal(h.shared.offscreen, false);assert.equal(h.shared.alarms.size, 0);
});

test('queued old navigation does not remove a newly started document', async () => {
  const h = createHarness();await h.start('old');
  const release = deferred();const originalCreate = h.chrome.offscreen.createDocument;
  h.shared.offscreen = false;
  h.chrome.offscreen.createDocument = async options => {await release.promise;return originalCreate(options);};
  const recovering = h.alarm();await settle();
  const starting = h.start('new', h.sender(1, 'new-document'));
  h.chrome.tabs.onUpdated.emit(1, {status: 'loading'});
  release.resolve();await recovering;await starting;await settle();
  assert.equal(h.records()[0].token, 'new');assert.equal(h.records()[0].documentId, 'new-document');
});

test('concurrent start and stop serialize resource creation and restore protection', async () => {
  const h = createHarness();await settle();
  const release = deferred();const originalCreate = h.chrome.offscreen.createDocument;
  h.chrome.offscreen.createDocument = async options => {await release.promise;return originalCreate(options);};
  const starting = h.start();await settle();
  const stopping = h.stop();await settle();
  assert.equal(h.shared.tabs.get(1).autoDiscardable, false);
  release.resolve();assert.deepEqual(await starting, {ok: true});assert.deepEqual(await stopping, {ok: true});
  assert.equal(h.records().length, 0);assert.equal(h.shared.offscreen, false);assert.equal(h.shared.tabs.get(1).autoDiscardable, true);
});

test('close failure leaves a live offscreen document reusable until the next successful cleanup', async () => {
  const h = createHarness();await h.start();h.shared.failures.close = 1;
  assert.equal((await h.stop()).ok, false);assert.equal(h.records().length, 0);
  assert.equal(h.shared.offscreen, true);assert.equal(h.shared.alarms.has(ALARM), true);
  assert.equal(h.shared.runtimeSent.length, 0, 'no premature Worker shutdown');
  await h.start('next');assert.equal(h.shared.creates.length, 1);
  await h.stop('next');assert.equal(h.shared.offscreen, false);assert.equal(h.shared.alarms.size, 0);
});

test('Worker actually schedules a heartbeat every 1000ms', () => {
  let callback, interval;const sent = [];
  vm.runInNewContext(workerScript, {setInterval: (fn, ms) => {callback = fn;interval = ms;}, postMessage: value => sent.push(clone(value))});
  assert.equal(interval, 1000);callback();callback();
  assert.deepEqual(sent, [{type: 'heartbeat'}, {type: 'heartbeat'}]);
});

test('offscreen creates a dedicated Worker, relays only heartbeats and terminates on shutdown', async () => {
  let worker, messageHandler;const sent = [], lifecycle = {};
  const runtimeMessages = event();
  class MockWorker {
    constructor(url) {this.url = url;this.terminated = false;worker = this;}
    addEventListener(type, fn) {assert.equal(type, 'message');messageHandler = fn;}
    terminate() {this.terminated = true;}
  }
  vm.runInNewContext(offscreenScript, {
    Worker: MockWorker, setTimeout, clearTimeout,
    addEventListener: (name, fn) => {lifecycle[name] = fn;},
    chrome: {runtime: {id: ID, getURL: file => EXTENSION_URL + file, onMessage: runtimeMessages, sendMessage: async message => {sent.push(clone(message));return {ok: true};}}}
  });
  assert.equal(worker.url, EXTENSION_URL + 'heartbeat-worker.js');
  messageHandler({data: {type: 'unrelated'}});await settle();assert.equal(sent.length, 0);
  messageHandler({data: {type: 'heartbeat'}});await settle();
  assert.deepEqual(sent, [{source: SOURCE, target: 'background', action: 'background-pulse'}]);
  assert.equal(worker.terminated, false);
  lifecycle.pagehide();assert.equal(worker.terminated, true);
  messageHandler({data: {type: 'heartbeat'}});await settle();assert.equal(sent.length, 1);
  lifecycle.beforeunload();
});
