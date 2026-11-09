/* Shared, side-effect-free settings and reader state machine. */
(function (root) {
  'use strict';
  const DEFAULTS = Object.freeze({
    mode: 'scroll', speed: 35, pageInterval: 15, chapterWait: 5,
    autoNext: true, pauseHidden: false, stopAfter: 0, settingsVersion: 2
  });
  const LIMITS = Object.freeze({speed: [5, 160], pageInterval: [2, 120], chapterWait: [2, 60], stopAfter: [0, 240]});
  function sanitize(input = {}) {
    const clean = {...DEFAULTS};
    if (!input || typeof input !== 'object') return clean;
    if (input.mode === 'scroll' || input.mode === 'page') clean.mode = input.mode;
    for (const [key, [min, max]] of Object.entries(LIMITS)) {
      const value = Number(input[key]);
      if (input[key] !== '' && input[key] != null && Number.isFinite(value)) {
        clean[key] = Math.round(Math.max(min, Math.min(max, value)));
      }
    }
    for (const key of ['autoNext', 'pauseHidden']) {
      if (typeof input[key] === 'boolean') clean[key] = input[key];
    }
    return clean;
  }
  function migrate(input) {
    // v1 always defaulted to pausing hidden pages. Enable the new background mode once.
    const saved = input && typeof input === 'object' ? input : {};
    return sanitize(saved.settingsVersion === 2 ? saved : {...saved, pauseHidden: false});
  }
  function newState(now = 0) {
    return {chapterKey: null, readyAt: now, nextPageAt: now, bottomAt: null,
      noNextAt: null, pending: null, pagePending: null, blockedAt: null, missingAt: null, activeMs: 0};
  }
  // Times here use an active clock: hidden-tab waiting never consumes a page dwell.
  function advance(state, view, options, now, delta) {
    if (view.hidden && options.pauseHidden) return {kind: 'wait', text: '标签页在后台，已临时暂停'};
    state.activeMs += Math.max(0, delta);
    if (options.stopAfter && state.activeMs >= options.stopAfter * 60000) {
      return {kind: 'stop', text: '定时阅读已结束'};
    }
    if (view.blocked) {
      state.blockedAt ??= now;
      if (now - state.blockedAt >= 1000) return {kind: 'stop', text: '页面有弹窗或阅读限制，请处理后继续'};
      return {kind: 'wait', text: '等待页面弹窗关闭'};
    }
    state.blockedAt = null;
    if (!view.ready || view.loading) {
      state.missingAt ??= now;
      if (now - state.missingAt > 25000) return {kind: 'stop', text: '章节加载超时，请检查网络后重试'};
      return {kind: 'wait', text: '等待章节加载…'};
    }
    if (state.missingAt !== null) {
      // A same-chapter redraw must not consume the final-screen or page dwell.
      state.readyAt = now;
      state.nextPageAt = now + options.pageInterval * 1000;
      state.bottomAt = null;
      state.noNextAt = null;
    }
    state.missingAt = null;
    if (state.pagePending) {
      // A section turn keeps the same chapter key, so watch the rendered content instead.
      // The horizontal pager may also cross a chapter boundary in one click.
      const turnFinished = view.chapterKey !== state.pagePending.key ||
        (state.pagePending.version === undefined
          ? !view.atBottom || !view.hasNextSection
          : view.contentVersion !== state.pagePending.version);
      if (turnFinished) {
        state.pagePending = null;
        state.readyAt = now;
        state.nextPageAt = now + options.pageInterval * 1000;
        state.bottomAt = null;
        state.noNextAt = null;
      } else if (now - state.pagePending.at > 15000) {
        return {kind: 'stop', text: '翻页未完成，已暂停，请手动检查'};
      } else {
        return {kind: 'wait', text: '正在翻到下一页…'};
      }
    }
    if (state.pending) {
      if (view.chapterKey === state.pending.key) {
        if (now - state.pending.at > 15000) return {kind: 'stop', text: '切章未完成，已暂停，请手动检查'};
        return {kind: 'wait', text: '正在切换下一章…'};
      }
      state.pending = null;
    }
    if (view.chapterKey !== state.chapterKey) {
      state.chapterKey = view.chapterKey;
      state.readyAt = now;
      state.nextPageAt = now + options.pageInterval * 1000;
      state.bottomAt = null;
      state.noNextAt = null;
    }
    if (now - state.readyAt < 1200) return {kind: 'wait', text: '章节已加载，准备阅读'};
    if (!view.atBottom) {
      state.bottomAt = null;
      state.noNextAt = null;
      if (options.mode === 'page') {
        if (now < state.nextPageAt) return {kind: 'wait', text: `${Math.ceil((state.nextPageAt - now) / 1000)} 秒后向下翻屏`};
        state.nextPageAt = now + options.pageInterval * 1000;
        return {kind: 'scroll', amount: Math.max(1, view.viewport * 0.82), text: '正在向下翻屏'};
      }
      // Background pulses arrive about once a second. Account for that whole second,
      // while never catching up many seconds of scrolling after a frozen tab or sleep.
      const maxStep = view.hidden && !options.pauseHidden ? 1500 : 250;
      return {kind: 'scroll', amount: options.speed * Math.min(delta, maxStep) / 1000, text: '正在连续阅读'};
    }
    state.bottomAt ??= now;
    // A full page interval at the bottom lets the final screen be read before leaving.
    const dwell = Math.max(options.chapterWait, options.mode === 'page' ? options.pageInterval : 0) * 1000;
    const remaining = dwell - (now - state.bottomAt);
    if (remaining > 0) return {kind: 'wait', text: `${view.hasNextSection ? '分节' : '章末'}停留 · ${Math.ceil(remaining / 1000)} 秒`};
    // Long chapters are split into sections. WeRead shows 下一页 at the end of a
    // section and 下一章 only after the final section, so finish the chapter first.
    if (view.hasNextSection) {
      state.pagePending = {at: now, version: view.contentVersion, key: view.chapterKey};
      return {kind: 'next-page', text: '正在翻到下一页…'};
    }
    if (!options.autoNext) return {kind: 'stop', text: '已到章末，自动切章已关闭'};
    if (!view.hasNext) {
      state.noNextAt ??= now;
      if (now - state.noNextAt < 4000) return {kind: 'wait', text: '正在确认下一章入口…'};
      return {kind: 'stop', text: '未找到可用的下一章入口，已暂停'};
    }
    state.pending = {key: view.chapterKey, at: now};
    return {kind: 'next', text: '正在切换下一章…'};
  }
  const api = {DEFAULTS, LIMITS, sanitize, migrate, newState, advance};
  root.WeReadAutoCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(globalThis);
