(() => {
  'use strict';
  if (globalThis.__wereadAutoReaderLoaded) return;
  globalThis.__wereadAutoReaderLoaded = true;
  const Core = globalThis.WeReadAutoCore;
  const STORAGE_KEY = 'wereadAutoReaderSettings';
  const HOST_ID = 'weread-auto-reader-panel';
  const CHAPTER = '.readerChapterContent';
  let settings = Core.sanitize();
  let running = false;
  let status = '准备好了，从当前阅读位置开始';
  let engine = Core.newState();
  let clock = 0;
  let lastTick = performance.now();
  let host, shadow, chapterObserver, observedChapter;
  let contentChangedAt = 0;
  let cachedView = null;
  let sampledAt = -Infinity;
  let collapsed = false;
  let settingsOpen = false;
  let scrollRemainder = 0;
  let stalledAt = null;
  let lastPaint = '';
  let backgroundToken = null;
  let backgroundReady = false;
  let connectingToken = null;
  let lastBackgroundPulse = 0;
  let lastBackgroundRequest = 0;

  async function releaseBackground(token) {
    if (!token) return;
    try {
      await chrome.runtime.sendMessage({source: 'weread-auto-reader', target: 'background', action: 'background-stop', token});
    } catch { /* The tab may be closing or the extension may have just been updated. */ }
  }
  function disconnectBackground() {
    const token = backgroundToken;
    backgroundToken = null;
    backgroundReady = false;
    connectingToken = null;
    void releaseBackground(token);
  }
  async function connectBackground(force = false) {
    if (!running || settings.pauseHidden) {disconnectBackground(); return;}
    if (connectingToken || (backgroundReady && !force)) return;
    const token = backgroundToken || crypto.randomUUID();
    backgroundToken = token;
    connectingToken = token;
    lastBackgroundRequest = performance.now();
    try {
      const result = await chrome.runtime.sendMessage({source: 'weread-auto-reader', target: 'background', action: 'background-start', token});
      if (backgroundToken !== token || !running || settings.pauseHidden) {
        await releaseBackground(token);
        return;
      }
      if (!result?.ok) throw new Error(result?.error || '后台服务没有响应');
      backgroundReady = true;
      lastBackgroundPulse = performance.now();
      render();
    } catch (error) {
      if (backgroundToken === token && running) {
        stop('后台服务未启动，请在扩展管理页重新加载插件，并刷新阅读页');
        console.warn('[WeRead background]', error);
      }
    } finally {
      if (connectingToken === token) connectingToken = null;
    }
  }

  const isReader = () => /^\/web\/reader\/[^/]+/.test(location.pathname);
  const visible = element => {
    if (!element || !element.isConnected) return false;
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  };
  const compactText = element => (element?.textContent || '').replace(/\s+/g, ' ').trim();
  function getScroller(chapter) {
    for (let node = chapter?.parentElement; node && node !== document.body; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 3) return node;
    }
    return document.scrollingElement || document.documentElement;
  }
  function forwardButton(selectors, labelPattern) {
    const candidates = document.querySelectorAll(selectors);
    return [...candidates].find(element => {
      const label = compactText(element) || element.getAttribute('aria-label') || element.title || '';
      if (!labelPattern.test(label)) return false;
      if (!visible(element) || element.disabled || element.getAttribute('aria-disabled') === 'true') return false;
      if (/(?:^|[\s_-])disabled(?:$|[\s_-])/i.test(element.className)) return false;
      if (element.tagName === 'A') {
        const url = new URL(element.href, location.href);
        if (url.origin !== location.origin || !url.pathname.startsWith('/web/reader/')) return false;
      }
      return true;
    }) || null;
  }
  function nextButton() {
    return forwardButton('.readerFooter button, .readerFooter a, button[title="下一章"], button[aria-label="下一章"], a[rel="next"]',
      /^(下一章|下一章节|下[一1]章\s*[›>→»]?|Next chapter)$/i);
  }
  function sectionButton() {
    // WeRead splits long chapters into sections and shows 下一页 in the footer; the
    // horizontal reader exposes the same action as a render-target pager button.
    return forwardButton('.readerFooter button, .readerFooter a, button[title="下一页"], button[aria-label="下一页"], .renderTarget_pager_button_right',
      /^(下一页|下页|Next page)$/i);
  }
  function hasBlocker() {
    const selectors = '[role="dialog"], [aria-modal="true"], .wr_dialog, .wr_dialog_wrap, .wr_dialog_container, .login_dialog, .readerPayDialog, .readerPaywall, .readerChapterContent .wr_btn, .readerCatalog, .reader_font_control_panel';
    if ([...document.querySelectorAll(selectors)].some(visible)) return true;
    // Only inspect reader controls, never book prose: a book may itself mention purchasing.
    return [...document.querySelectorAll('.readerFooter button, .readerFooter a, .readerChapterContent button')]
      .some(element => visible(element) && /购买|开通|订阅|登录|解锁|扫码|付费/.test(compactText(element)));
  }
  function observeChapter(chapter) {
    if (chapter === observedChapter) return;
    chapterObserver?.disconnect();
    observedChapter = chapter;
    contentChangedAt = performance.now();
    if (chapter) {
      chapterObserver = new MutationObserver(() => {
        contentChangedAt = performance.now();
        sampledAt = -Infinity;
      });
      chapterObserver.observe(chapter, {childList: true, subtree: true, characterData: true});
    }
  }
  function sample(now) {
    const chapter = document.querySelector(CHAPTER);
    observeChapter(chapter);
    const scroller = getScroller(chapter);
    const title = compactText(document.querySelector('.readerTopBar_title_chapter'));
    const selected = document.querySelector('.readerCatalog_list_item_selected .readerCatalog_list_item_title_text');
    const next = nextButton();
    const section = sectionButton();
    const loading = [...document.querySelectorAll('.readerChapterContentLoading, .readerChapterContent .wr_loading')].some(visible);
    const rendered = chapter?.querySelector('canvas, .renderTargetContainer, .chapterContent, [data-wr-id]');
    return {
      chapter, scroller, next, section, contentVersion: contentChangedAt,
      chapterKey: `${location.pathname}${location.search}|${title}|${compactText(selected)}`,
      title: title || compactText(selected) || '当前章节',
      loading: loading || now - contentChangedAt < 650,
      ready: visible(chapter) && Boolean(rendered) && chapter.clientHeight > 8,
      blocked: hasBlocker(), hasNext: Boolean(next), hasNextSection: Boolean(section)
    };
  }
  function stop(message = '已暂停，保留当前阅读位置') {
    running = false;
    disconnectBackground();
    status = message;
    engine.pending = null;
    engine.pagePending = null;
    scrollRemainder = 0;
    stalledAt = null;
    render();
  }
  function start() {
    if (!isReader()) return false;
    running = true;
    engine = Core.newState(clock);
    sampledAt = -Infinity;
    scrollRemainder = 0;
    stalledAt = null;
    lastTick = performance.now();
    status = '准备开始阅读…';
    collapsed = false;
    void connectBackground();
    render();
    return true;
  }
  function resetPacing() {
    const {activeMs, pending} = engine;
    engine = {...Core.newState(clock), activeMs, pending};
    scrollRemainder = 0;
    sampledAt = -Infinity;
  }
  function paintControls() {
    if (!shadow) return;
    for (const [key, value] of Object.entries(settings)) {
      const field = shadow.querySelector(`[name="${key}"]`);
      if (!field) continue;
      if (field.type === 'checkbox') field.checked = value;
      else field.value = value;
    }
    shadow.querySelector('#speed-value').textContent = `${settings.speed} 像素/秒`;
    shadow.querySelector('#scroll-options').hidden = settings.mode !== 'scroll';
    shadow.querySelector('#page-options').hidden = settings.mode !== 'page';
  }
  async function saveSettings(patch) {
    settings = Core.sanitize({...settings, ...patch});
    if (running) void connectBackground();
    resetPacing();
    paintControls();
    try {
      await chrome.storage.local.set({[STORAGE_KEY]: settings});
    } catch {
      stop('设置保存失败，请刷新页面后重试');
    }
    render();
  }
  function mount() {
    if (host?.isConnected) return;
    host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'all:initial!important;position:fixed!important;left:20px!important;bottom:20px!important;z-index:2147483646!important;display:block!important;';
    shadow = host.attachShadow({mode: 'open'});
    shadow.innerHTML = `
      <style>
        :host{color-scheme:light;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#243c38}
        .panel,.chip{font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#243c38}
        *{box-sizing:border-box} [hidden]{display:none!important}
        button,input,select{font:inherit}button{cursor:pointer}button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #83c9ae;outline-offset:3px}
        .panel{width:282px;border:1px solid #d6e4dc;border-radius:20px;background:#fbfcf7;box-shadow:0 8px 35px #183e3426;overflow:hidden}
        header{display:flex;align-items:center;gap:9px;padding:15px 16px 8px}.mark{display:grid;place-items:center;background:#e1eee6;color:#26735b;width:30px;height:30px;border-radius:10px;font-size:18px}
        .name{font-size:14px;font-weight:700;flex:1;letter-spacing:.5px}.icon{border:0;background:transparent;color:#6c7d75;border-radius:7px;padding:4px 7px;font-size:17px}.icon:hover{background:#eaf0e9}
        .body{padding:2px 16px 16px}.eyebrow{font-size:10px;letter-spacing:1.8px;color:#718277;margin-bottom:8px}.status{font-size:13px;color:#50665e;min-height:40px;margin:0 0 10px;line-height:1.6;overflow-wrap:anywhere}
        .actions{display:flex;gap:8px}.primary{flex:1;background:#246d55;color:white;border:1px solid #246d55;border-radius:11px;padding:10px 14px;font-weight:600}.primary:hover{background:#1b5944}.secondary{border:1px solid #d6e1d7;border-radius:11px;background:#f2f5ee;color:#465f52;padding:8px 12px}
        .meta{display:flex;align-items:center;justify-content:space-between;margin-top:10px;font-size:11px;color:#77867d}.dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:#aab7ac;margin-right:5px}.dot.active{background:#33936c}
        .settings{padding:15px 16px;border-top:1px solid #e0e8dd;max-height:58vh;overflow:auto}.field{display:block;margin-bottom:13px}.label{display:flex;justify-content:space-between;font-size:12px;margin-bottom:7px;color:#53675c}.value{color:#26735b;font-variant-numeric:tabular-nums}
        select,input[type=number]{width:100%;padding:8px 10px;background:#fff;border:1px solid #d4dfd4;border-radius:8px;color:#243c38}input[type=range]{width:100%;accent-color:#287658;cursor:pointer}input[type=checkbox]{accent-color:#287658;width:15px;height:15px;margin:0 8px 0 0;flex-shrink:0}
        .check{display:flex;align-items:center;font-size:12px;margin:12px 0;color:#53675c}.hint{font-size:11px;line-height:1.7;color:#7e8a7f;margin:9px 0 0}.chip{display:flex;align-items:center;gap:8px;border:1px solid #cddfd2;border-radius:25px;padding:10px 16px;background:#fbfcf7;color:#28674f;box-shadow:0 5px 20px #183e3426;font-size:13px}
        @media(max-width:480px){.panel{width:260px}.settings{max-height:45vh}}
        @media(prefers-reduced-motion:no-preference){button{transition:background .15s}}
      </style>
      <section class="panel" aria-label="微信读书自动阅读助手">
        <header><span class="mark" aria-hidden="true">▤</span><span class="name">自动阅读助手</span><button class="icon" id="collapse" title="收起面板" aria-label="收起面板">−</button></header>
        <div class="body"><div class="eyebrow">让阅读，慢慢向前</div><p class="status" id="status" role="status" aria-live="off"></p>
          <div class="actions"><button class="primary" id="toggle">开始阅读</button><button class="secondary" id="settings-toggle" aria-expanded="false">设置</button></div>
          <div class="meta"><span><i class="dot" id="dot"></i><span id="mode-label"></span></span><span>Alt + Shift + R</span></div>
        </div>
        <div class="settings" id="settings" hidden>
          <label class="field"><span class="label">阅读方式</span><select name="mode"><option value="scroll">连续向下滚动</option><option value="page">定时向下翻一屏</option></select></label>
          <label class="field" id="scroll-options"><span class="label">滚动速度 <span class="value" id="speed-value"></span></span><input name="speed" type="range" min="5" max="160" step="5"></label>
          <label class="field" id="page-options"><span class="label">每屏停留（秒）</span><input name="pageInterval" type="number" min="2" max="120" step="1"></label>
          <label class="field"><span class="label">章末至少停留（秒）</span><input name="chapterWait" type="number" min="2" max="60" step="1"></label>
          <label class="field"><span class="label">定时停止（分钟，0 为不限）</span><input name="stopAfter" type="number" min="0" max="240" step="1"></label>
          <label class="check"><input name="autoNext" type="checkbox">读完后自动进入下一章</label>
          <label class="check"><input name="pauseHidden" type="checkbox">最小化或切换标签页时暂停</label>
          <p class="hint">默认在最小化后继续阅读；勾选上项后才会暂停。手动滚动、点击正文或按 Esc 暂停。刷新页面后需重新开始。</p>
        </div>
      </section>
      <button class="chip" id="expand" hidden aria-label="展开自动阅读面板"><span aria-hidden="true">▤</span><span id="chip-text">自动阅读</span></button>`;
    document.documentElement.appendChild(host);
    shadow.querySelector('#toggle').addEventListener('click', () => running ? stop() : start());
    shadow.querySelector('#settings-toggle').addEventListener('click', () => {settingsOpen = !settingsOpen; render();});
    shadow.querySelector('#collapse').addEventListener('click', () => {collapsed = true; render();});
    shadow.querySelector('#expand').addEventListener('click', () => {collapsed = false; render();});
    shadow.addEventListener('change', event => {
      const field = event.target;
      if (!field.name) return;
      const value = field.type === 'checkbox' ? field.checked : field.value;
      if (field.type === 'number' && field.value.trim() === '') {paintControls(); return;}
      void saveSettings({[field.name]: value});
    });
    shadow.querySelector('[name="speed"]').addEventListener('input', event => {
      shadow.querySelector('#speed-value').textContent = `${event.target.value} 像素/秒`;
    });
    paintControls();
    lastPaint = '';
    render();
  }
  function render() {
    if (!shadow) return;
    const signature = JSON.stringify([running, status, collapsed, settingsOpen, settings.mode, settings.pauseHidden, backgroundReady]);
    if (signature === lastPaint) return;
    lastPaint = signature;
    shadow.querySelector('.panel').hidden = collapsed;
    shadow.querySelector('#expand').hidden = !collapsed;
    shadow.querySelector('#settings').hidden = !settingsOpen;
    shadow.querySelector('#settings-toggle').setAttribute('aria-expanded', String(settingsOpen));
    shadow.querySelector('#status').textContent = status;
    shadow.querySelector('#toggle').textContent = running ? '暂停阅读' : '开始阅读';
    shadow.querySelector('#dot').classList.toggle('active', running);
    const modeLabel = settings.mode === 'scroll' ? '连续滚动' : '定时翻屏';
    shadow.querySelector('#mode-label').textContent = modeLabel + (settings.pauseHidden ? '' : (backgroundReady ? ' · 后台已连接' : ' · 支持后台'));
    shadow.querySelector('#chip-text').textContent = running ? '阅读中 · 展开' : '自动阅读 · 已暂停';
    shadow.querySelector('#expand').title = status;
  }
  function clickForward(element) {
    // WeRead's navigation handlers expect non-zero pointer coordinates. This remains
    // a normal synthetic event; no trusted-event spoofing is used.
    const rect = element.getBoundingClientRect();
    element.dispatchEvent(new MouseEvent('click', {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: Math.max(1, rect.left + rect.width / 2),
      clientY: Math.max(1, rect.top + rect.height / 2), button: 0, detail: 1
    }));
    sampledAt = -Infinity;
  }
  function tick() {
    const now = performance.now();
    const delta = Math.max(now - lastTick, 0);
    lastTick = now;
    if (!isReader()) {
      if (running) stop('已离开阅读页');
      if (host) {host.remove(); host = null; shadow = null;}
      chapterObserver?.disconnect();
      observedChapter = null;
      return;
    }
    mount();
    if (!running) return;
    const hidden = document.hidden;
    if (hidden && settings.pauseHidden) {
      status = '标签页在后台，已临时暂停';
      render();
      return;
    }
    clock += delta;
    if (now - sampledAt >= 350 || !cachedView?.chapter?.isConnected) {
      cachedView = sample(now);
      sampledAt = now;
    }
    const view = cachedView;
    const scroller = view.scroller;
    const viewport = scroller.clientHeight;
    const remaining = Math.max(0, scroller.scrollHeight - viewport - scroller.scrollTop);
    const result = Core.advance(engine, {...view, hidden, viewport, atBottom: remaining <= 3}, settings, clock, delta);
    status = hidden && !settings.pauseHidden ? `后台阅读 · ${result.text}` : result.text;
    if (result.kind === 'stop') stop(result.text);
    if (result.kind === 'scroll') {
      scrollRemainder += result.amount;
      const amount = Math.floor(scrollRemainder);
      if (amount > 0) {
        scrollRemainder -= amount;
        const before = scroller.scrollTop;
        scroller.scrollTo({top: before + amount, behavior: 'instant'});
        if (scroller.scrollTop <= before && remaining > 3) {
          stalledAt ??= clock;
          if (clock - stalledAt > 6000) stop('页面无法继续滚动，请关闭弹窗或切换为纵向阅读');
        } else stalledAt = null;
      }
    } else if (result.kind === 'next') {
      // Recheck the live element and blockers immediately before every navigation action.
      const next = nextButton();
      if (hasBlocker() || !next || !visible(next)) stop('下一章入口暂不可用，请检查页面');
      else clickForward(next);
    } else if (result.kind === 'next-page') {
      const section = sectionButton();
      if (hasBlocker() || !section || !visible(section)) stop('下一页入口暂不可用，请检查页面');
      else clickForward(section);
    }
    render();
  }
  function safeTick() {
    try {tick();} catch (error) {
      stop('页面结构发生变化，请刷新页面后重试');
      console.warn('[WeRead Auto Reader]', error);
    }
  }
  const fromPanel = event => event.composedPath().includes(host);
  const manualPause = event => {
    if (running && event.isTrusted && !fromPanel(event)) stop('检测到手动操作，已暂停');
  };
  window.addEventListener('wheel', manualPause, {passive: true, capture: true});
  window.addEventListener('touchstart', manualPause, {passive: true, capture: true});
  document.addEventListener('pointerdown', event => {
    if (!running || !event.isTrusted || fromPanel(event)) return;
    if (event.target instanceof Element && event.target.closest(`${CHAPTER}, .readerFooter, .readerControls, .readerCatalog, .readerTopBar`)) manualPause(event);
  }, true);
  window.addEventListener('keydown', event => {
    const target = event.composedPath()[0];
    const editing = target instanceof Element && (target.matches('input,textarea,select') || target.isContentEditable);
    if (event.altKey && event.shiftKey && event.code === 'KeyR' && !editing && isReader()) {
      event.preventDefault();
      running ? stop() : start();
    } else if (event.key === 'Escape' && running) stop();
    else if (!editing && ['ArrowDown','ArrowUp','PageDown','PageUp','Home','End',' '].includes(event.key)) manualPause(event);
  }, true);
  document.addEventListener('visibilitychange', () => {
    lastTick = performance.now();
    sampledAt = -Infinity;
    if (running && document.hidden && settings.pauseHidden) {status = '标签页在后台，已临时暂停'; render();}
    if (running && !settings.pauseHidden) {
      if (performance.now() - lastBackgroundPulse > 5000) void connectBackground(true);
      safeTick();
    }
  });
  window.addEventListener('pagehide', () => stop('页面已离开，重新打开后请点击开始'));
  window.addEventListener('resize', () => {sampledAt = -Infinity;});

  const ready = (async () => {
    try {
      const saved = await chrome.storage.local.get(STORAGE_KEY);
      settings = Core.migrate(saved[STORAGE_KEY]);
      if (JSON.stringify(saved[STORAGE_KEY]) !== JSON.stringify(settings)) {
        await chrome.storage.local.set({[STORAGE_KEY]: settings});
      }
    } catch {status = '无法读取设置，已使用默认值';}
    if (isReader()) mount();
    // Foreground keeps smooth movement; hidden pages are driven by extension messages.
    // A local timer is only a recovery path when background pulses disappear.
    setInterval(() => {
      if (running && !settings.pauseHidden) {
        const now = performance.now();
        if (now - lastBackgroundPulse > 5000 && now - lastBackgroundRequest > 5000) void connectBackground(true);
        if (document.hidden && backgroundReady && now - lastBackgroundPulse < 5000) return;
      }
      safeTick();
    }, 100);
  })();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[STORAGE_KEY]) return;
    const next = Core.sanitize(changes[STORAGE_KEY].newValue);
    if (JSON.stringify(next) === JSON.stringify(settings)) return;
    settings = next;
    if (running) void connectBackground();
    resetPacing();
    paintControls();
    render();
  });
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.source !== 'weread-auto-reader' || message.target === 'background') return false;
    if (message.action === 'background-tick') {
      const active = running && !settings.pauseHidden && message.token === backgroundToken;
      if (active) {
        lastBackgroundPulse = performance.now();
        backgroundReady = true;
        if (document.hidden) safeTick();
      }
      sendResponse({active: active && running && backgroundToken === message.token, token: message.token});
      return false;
    }
    ready.then(async () => {
      if (message.action === 'toggle') running ? stop() : start();
      if (message.action === 'settings' && isReader()) {mount(); collapsed = false; settingsOpen = true; render();}
      if (message.action === 'update') await saveSettings(message.settings || {});
      sendResponse({reader: isReader(), running, status, settings, backgroundReady, chapter: cachedView?.title || '', activeSeconds: Math.floor(engine.activeMs / 1000)});
    }).catch(() => sendResponse({reader: false, error: '阅读助手暂不可用，请刷新阅读页'}));
    return true;
  });
})();
