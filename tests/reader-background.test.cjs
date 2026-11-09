'use strict';
// Integration tests execute the actual content scripts. The DOM only supplies a stable
// long chapter and inert panel controls; no reader state machine is reimplemented here.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const coreSource = fs.readFileSync(path.join(__dirname, '../weread-auto-reader/core.js'), 'utf8');
const readerSource = fs.readFileSync(path.join(__dirname, '../weread-auto-reader/reader.js'), 'utf8');
const SOURCE = 'weread-auto-reader';
const STORE = 'wereadAutoReaderSettings';
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const settle = async () => { for (let n = 0; n < 3; n++) await new Promise(setImmediate); };
function eventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {if (!listeners.has(type)) listeners.set(type, []);listeners.get(type).push(fn);},
    emit(type, event = {}) {for (const fn of listeners.get(type) || []) fn(event);}
  };
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {resolve = yes;reject = no;});
  return {promise, resolve, reject};
}
function createReader({saved, backgroundReply, section = false} = {}) {
  let now = 0, uuid = 0, messageListener, queries = 0, chapterObserverFn = null, sectionClicks = 0;
  const intervals = [], outgoing = [], writes = [], scrolls = [], warnings = [];
  const local = saved === undefined ? {} : {[STORE]: clone(saved)};
  const storageListeners = [];
  const location = {pathname: '/web/reader/integration-book', search: '', href: 'https://weread.qq.com/web/reader/integration-book', origin: 'https://weread.qq.com'};
  class Element {
    constructor(tag = 'DIV') {
      Object.assign(this, eventTarget());
      this.tagName = tag;this.isConnected = true;this.style = {};this.textContent = '';
      this.className = '';this.hidden = false;this.disabled = false;this.clientHeight = 200;this.clientWidth = 800;
      this.attributes = {};this.classList = {toggle() {}};
    }
    getBoundingClientRect() {return {width: this.clientWidth, height: this.clientHeight, left: 0, top: 0};}
    getAttribute(key) {return this.attributes[key] || null;}
    setAttribute(key, value) {this.attributes[key] = value;}
    querySelector() {return null;}
    attachShadow() {
      const nodes = new Map();
      this.shadowRoot = Object.assign(eventTarget(), {innerHTML: '', querySelector(selector) {
        if (!nodes.has(selector)) {
          const element = new Element();
          const name = selector.match(/^\[name="([^"]+)"\]$/)?.[1];
          if (name) {element.name = name;element.type = ['autoNext', 'pauseHidden'].includes(name) ? 'checkbox' : name === 'mode' ? 'select-one' : 'number';}
          nodes.set(selector, element);
        }
        return nodes.get(selector);
      }});
      return this.shadowRoot;
    }
    appendChild(child) {child.isConnected = true;child.parentElement = this;return child;}
    remove() {this.isConnected = false;}
    closest() {return null;}
    matches() {return false;}
    dispatchEvent(event) {this.emit(event.type, event);return true;}
  }
  const root = new Element('HTML');root.clientHeight = 900;root.scrollHeight = 20000;root.scrollTop = 500;
  root.scrollTo = ({top}) => {
    root.scrollTop = Math.max(0, Math.min(root.scrollHeight - root.clientHeight, top));
    scrolls.push({at: now, top: root.scrollTop});
  };
  const body = new Element('BODY');body.parentElement = root;
  const chapter = new Element();chapter.className = 'readerChapterContent';chapter.clientHeight = 19000;chapter.parentElement = body;
  const canvas = new Element('CANVAS');chapter.querySelector = () => canvas;
  const title = new Element('SPAN');title.textContent = '测试章节';
  const next = new Element('BUTTON');next.textContent = '下一章';next.title = '下一章';next.className = 'readerFooter_button';
  const page = new Element('BUTTON');page.textContent = '下一页';page.title = '下一页';page.className = 'readerFooter_button';
  page.addEventListener('click', () => {sectionClicks++;});
  const document = Object.assign(eventTarget(), {
    hidden: false, body, documentElement: root, scrollingElement: root,
    createElement: tag => new Element(tag.toUpperCase()),
    querySelector(selector) {
      queries++;
      if (selector === '.readerChapterContent') return chapter;
      if (selector === '.readerTopBar_title_chapter') return title;
      if (selector === '.readerCatalog_list_item_selected .readerCatalog_list_item_title_text') return title;
      return null;
    },
    querySelectorAll(selector) {
      queries++;
      if (selector.includes('button[title="下一章"]')) return [next];
      if (selector.includes('button[title="下一页"]')) return section ? [page] : [];
      if (selector === '.readerFooter button, .readerFooter a, .readerChapterContent button') return section ? [next, page] : [next];
      return [];
    }
  });
  const window = eventTarget();
  const chrome = {
    runtime: {
      id: 'reader-integration-extension',
      onMessage: {addListener(fn) {messageListener = fn;}},
      sendMessage(message) {
        outgoing.push(clone(message));
        try {return Promise.resolve(backgroundReply ? backgroundReply(clone(message)) : {ok: true});}
        catch (error) {return Promise.reject(error);}
      }
    },
    storage: {
      local: {
        async get(key) {return {[key]: clone(local[key])};},
        async set(data) {
          Object.assign(local, clone(data));writes.push(clone(data));
          for (const [key, value] of Object.entries(data)) for (const listener of storageListeners) listener({[key]: {newValue: clone(value)}}, 'local');
        }
      },
      onChanged: {addListener(fn) {storageListeners.push(fn);}}
    }
  };
  const context = vm.createContext({
    chrome, document, window, location, Element, URL,
    performance: {now: () => now}, crypto: {randomUUID: () => `run-token-${++uuid}`},
    console: {warn: (...args) => warnings.push(args)},
    getComputedStyle: () => ({display: 'block', visibility: 'visible', opacity: '1', overflowY: 'visible'}),
    MutationObserver: class {
      constructor(fn) {chapterObserverFn = fn;}
      observe() {}
      disconnect() {}
    },
    MouseEvent: class {constructor(type, options) {this.type = type;Object.assign(this, options);}},
    setInterval(fn, delay) {intervals.push({fn, delay});return intervals.length;}, clearInterval() {},
    setTimeout, clearTimeout
  });
  vm.runInContext(coreSource, context, {filename: 'core.js'});
  vm.runInContext(readerSource, context, {filename: 'reader.js'});
  function request(action, extra = {}) {
    return new Promise(resolve => {
      const result = messageListener({source: SOURCE, action, ...clone(extra)}, {id: chrome.runtime.id}, value => resolve(clone(value)));
      if (result === false && action !== 'background-tick') resolve(undefined);
    });
  }
  return {
    context, document, location, window, root, chrome, local, writes, outgoing, scrolls, warnings,
    queries: () => queries, now: () => now,
    starts: () => outgoing.filter(message => message.action === 'background-start'),
    stops: () => outgoing.filter(message => message.action === 'background-stop'),
    sectionClicks: () => sectionClicks,
    mutate: () => chapterObserverFn?.(),
    token: () => outgoing.filter(message => message.action === 'background-start').at(-1)?.token,
    request, status: () => request('status'), toggle: () => request('toggle'), update: settings => request('update', {settings}),
    pulse: token => request('background-tick', {token: token || outgoing.filter(message => message.action === 'background-start').at(-1)?.token}),
    elapse(ms) {now += ms;},
    async timer(ms = 100) {now += ms;for (const item of intervals) item.fn();await settle();},
    async warm(ms = 3000) {for (let elapsed = 0; elapsed < ms; elapsed += 100) {now += 100;for (const item of intervals) item.fn();await settle();}},
    async hide(value = true) {document.hidden = value;document.emit('visibilitychange');await settle();},
    async externalSettings(value) {local[STORE] = clone(value);for (const listener of storageListeners) listener({[STORE]: {newValue: clone(value)}}, 'local');await settle();}
  };
}
async function startedReader(options) {
  const h = createReader(options);await settle();
  await h.toggle();await settle();
  assert.equal((await h.status()).running, true);
  return h;
}

test('legacy pauseHidden=true migrates once to background reading and persists settings version 2', async () => {
  const h = createReader({saved: {pauseHidden: true, speed: 60, pageInterval: 17}});await settle();
  const state = await h.status();
  assert.equal(state.settings.pauseHidden, false);assert.equal(state.settings.settingsVersion, 2);
  assert.equal(state.settings.speed, 60);assert.equal(state.settings.pageInterval, 17);
  assert.equal(h.local[STORE].pauseHidden, false);assert.equal(h.local[STORE].settingsVersion, 2);
  await h.toggle();await settle();assert.equal(h.starts().length, 1);assert.equal((await h.status()).backgroundReady, true);
});

test('an explicit version-2 pauseHidden preference is preserved and avoids starting background work', async () => {
  const h = await startedReader({saved: {settingsVersion: 2, pauseHidden: true}});
  assert.equal((await h.status()).settings.pauseHidden, true);assert.equal(h.starts().length, 0);
  await h.warm();await h.hide();const top = h.root.scrollTop;
  await h.timer(1000);assert.equal(h.root.scrollTop, top);assert.match((await h.status()).status, /临时暂停/);
});

test('hidden pages scroll on extension ticks while the healthy-background local interval performs no reading', async () => {
  const h = await startedReader({saved: {settingsVersion: 2, speed: 40}});await h.warm();
  assert.ok(h.root.scrollTop > 500, 'the actual reader must have rendered and scrolled before background checks');
  await h.hide();const before = h.root.scrollTop;const queries = h.queries();const scrollCount = h.scrolls.length;
  for (let n = 0; n < 5; n++) await h.timer(100);
  assert.equal(h.root.scrollTop, before);assert.equal(h.queries(), queries);assert.equal(h.scrolls.length, scrollCount);
  h.elapse(500);assert.deepEqual(await h.pulse(), {active: true, token: h.token()});
  assert.equal(h.root.scrollTop - before, 40, 'one second of actual background time scrolls at the configured speed');
  assert.match((await h.status()).status, /^后台阅读/);
  const afterPulse = h.root.scrollTop;await h.timer(100);assert.equal(h.root.scrollTop, afterPulse);
});

test('foreground background-ticks acknowledge activity without duplicating local timer movement', async () => {
  const h = await startedReader({saved: {settingsVersion: 2, speed: 40}});await h.warm();
  const before = h.root.scrollTop;
  h.elapse(100);assert.equal((await h.pulse()).active, true);assert.equal(h.root.scrollTop, before);
  await h.timer(0);assert.equal(h.root.scrollTop - before, 4);
  assert.equal((await h.pulse()).active, true);assert.equal(h.root.scrollTop - before, 4);
});

test('a stale-token pulse neither reads the DOM nor scrolls the replacement session', async () => {
  const h = await startedReader();const oldToken = h.token();await h.toggle();await h.toggle();await settle();
  assert.notEqual(h.token(), oldToken);await h.warm();await h.hide();h.elapse(1000);
  const top = h.root.scrollTop, queries = h.queries();
  assert.deepEqual(await h.pulse(oldToken), {active: false, token: oldToken});
  assert.equal(h.root.scrollTop, top);assert.equal(h.queries(), queries);assert.equal((await h.status()).running, true);
  assert.equal((await h.pulse()).active, true);assert.ok(h.root.scrollTop > top);
});

test('late start acknowledgements after stop and restart cannot reconnect or stop the obsolete run', async () => {
  for (const outcome of ['resolved', 'rejected']) {
    const pending = [];
    const h = createReader({backgroundReply(message) {
      if (message.action === 'background-start') {const next = deferred();pending.push(next);return next.promise;}
      return {ok: true};
    }});
    await settle();await h.toggle();const oldToken = h.token();await h.toggle();await h.toggle();const newToken = h.token();
    assert.notEqual(newToken, oldToken);
    if (outcome === 'resolved') pending[0].resolve({ok: true});else pending[0].reject(new Error('Old start failed'));
    await settle();let state = await h.status();assert.equal(state.running, true);assert.equal(state.backgroundReady, false);
    assert.ok(h.stops().some(message => message.token === oldToken));
    assert.equal(h.stops().some(message => message.token === newToken), false);
    pending[1].resolve({ok: true});await settle();state = await h.status();assert.equal(state.running, true);assert.equal(state.backgroundReady, true);
    assert.equal((await h.pulse(oldToken)).active, false);assert.equal((await h.pulse(newToken)).active, true);
  }
});

test('a late successful start acknowledgement after a final stop releases its token without restarting', async () => {
  const pending = deferred();
  const h = createReader({backgroundReply: message => message.action === 'background-start' ? pending.promise : {ok: true}});
  await settle();await h.toggle();const token = h.token();await h.toggle();pending.resolve({ok: true});await settle();
  const state = await h.status();assert.equal(state.running, false);assert.equal(state.backgroundReady, false);
  assert.ok(h.stops().some(message => message.token === token));assert.equal((await h.pulse(token)).active, false);
});

test('enabling pauseHidden releases the background token; disabling it creates a new run token', async () => {
  const h = await startedReader();await h.warm();const oldToken = h.token();
  await h.update({pauseHidden: true});await settle();
  let state = await h.status();assert.equal(state.running, true);assert.equal(state.backgroundReady, false);
  assert.ok(h.stops().some(message => message.token === oldToken));assert.equal((await h.pulse(oldToken)).active, false);
  await h.hide();const top = h.root.scrollTop;await h.timer(1000);assert.equal(h.root.scrollTop, top);
  await h.update({pauseHidden: false});await settle();state = await h.status();
  assert.equal(state.backgroundReady, true);assert.notEqual(h.token(), oldToken);
  for (let n = 0; n < 4; n++) {h.elapse(1000);await h.pulse();}
  assert.ok(h.root.scrollTop > top);
});

test('storage preference changes from another tab release an existing background session too', async () => {
  const h = await startedReader();const token = h.token();
  const settings = (await h.status()).settings;
  await h.externalSettings({...settings, pauseHidden: true});
  assert.equal((await h.status()).backgroundReady, false);assert.ok(h.stops().some(message => message.token === token));
  assert.equal((await h.pulse(token)).active, false);
});

test('failed background initialization explicitly stops reading and releases its token', async () => {
  for (const failure of ['negative-response', 'rejection']) {
    const h = createReader({backgroundReply(message) {
      if (message.action === 'background-start') {
        if (failure === 'rejection') return Promise.reject(new Error('Extension unavailable'));
        return {ok: false, error: 'Offscreen creation failed'};
      }
      return {ok: true};
    }});
    await settle();await h.toggle();await settle();const state = await h.status();
    assert.equal(state.running, false);assert.equal(state.backgroundReady, false);assert.match(state.status, /后台服务未启动/);
    assert.ok(h.stops().some(message => message.token === h.token()));
    await h.hide();const top = h.root.scrollTop;h.elapse(1000);assert.equal((await h.pulse()).active, false);await h.timer(100);
    assert.equal(h.root.scrollTop, top);
  }
});

test('visibility transitions and duplicate pulses do not double-scroll; a long freeze has bounded catch-up', async () => {
  const h = await startedReader({saved: {settingsVersion: 2, speed: 40}});await h.warm();
  const foreground = h.root.scrollTop;await h.hide();assert.equal(h.root.scrollTop, foreground);
  h.elapse(1000);await h.pulse();const hidden = h.root.scrollTop;assert.equal(hidden - foreground, 40);
  await h.pulse();await h.timer(0);assert.equal(h.root.scrollTop, hidden);
  await h.hide(false);assert.equal(h.root.scrollTop, hidden);await h.pulse();assert.equal(h.root.scrollTop, hidden);
  await h.timer(100);assert.equal(h.root.scrollTop - hidden, 4);
  await h.hide();const beforeSleep = h.root.scrollTop;h.elapse(60000);await h.pulse();
  const catchUp = h.root.scrollTop - beforeSleep;
  assert.ok(catchUp > 0 && catchUp <= 100, `resuming should move a small amount, not a minute of content (${catchUp}px)`);
  assert.equal((await h.status()).running, true);
});

test('paged mode flips once per due interval across hidden and visible scheduling sources', async () => {
  const h = await startedReader({saved: {settingsVersion: 2, mode: 'page', pageInterval: 2}});await h.warm();
  await h.hide();const before = h.root.scrollTop;h.elapse(2000);await h.pulse();const after = h.root.scrollTop;
  assert.equal(after - before, Math.floor(h.root.clientHeight * 0.82));
  await h.pulse();await h.timer(0);await h.hide(false);await h.pulse();await h.timer(100);
  assert.equal(h.root.scrollTop, after, 'the same due interval must not trigger a second flip after foregrounding');
});

test('a section boundary clicks 下一页 and continues without stopping or changing chapter', async () => {
  const h = await startedReader({saved: {settingsVersion: 2, speed: 40, chapterWait: 2}, section: true});
  h.root.scrollTop = h.root.scrollHeight - h.root.clientHeight;
  await h.warm(4600);
  assert.equal(h.sectionClicks(), 1, 'the live 下一页 button must be clicked once');
  assert.equal((await h.status()).running, true);
  assert.match((await h.status()).status, /正在翻到下一页/);
  h.root.scrollTop = 0;h.mutate();
  await h.warm(2400);
  assert.equal((await h.status()).running, true);
  assert.ok(h.root.scrollTop > 0, 'reading resumes at the start of the new section');
});

test('pagehide stops reading, releases the current token and rejects subsequent background ticks', async () => {
  const h = await startedReader();await h.warm();const token = h.token(), top = h.root.scrollTop;
  h.window.emit('pagehide');await settle();const state = await h.status();
  assert.equal(state.running, false);assert.equal(state.backgroundReady, false);assert.match(state.status, /页面已离开/);
  assert.ok(h.stops().some(message => message.token === token));
  h.document.hidden = true;h.elapse(1000);assert.equal((await h.pulse(token)).active, false);await h.timer(100);
  assert.equal(h.root.scrollTop, top);
});

test('a hidden route leaving the reader stops on the next background message', async () => {
  const h = await startedReader();await h.warm();await h.hide();const token = h.token();
  h.location.pathname = '/web/shelf';h.elapse(1000);
  assert.equal((await h.pulse(token)).active, false);
  assert.equal((await h.status()).running, false);assert.ok(h.stops().some(message => message.token === token));
});

test('a long hidden interval still honors the configured stop timer before moving again', async () => {
  const h = await startedReader({saved: {settingsVersion: 2, stopAfter: 1}});await h.warm();await h.hide();
  const token = h.token(), top = h.root.scrollTop;h.elapse(60000);
  assert.deepEqual(await h.pulse(token), {active: false, token});
  assert.equal(h.root.scrollTop, top);assert.match((await h.status()).status, /定时阅读已结束/);
  assert.ok(h.stops().some(message => message.token === token));
});
