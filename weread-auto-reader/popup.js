(() => {
  'use strict';
  const toggle = document.querySelector('#toggle');
  const settings = document.querySelector('#settings');
  let tabId;
  let busy = false;
  function unavailable(message) {
    toggle.disabled = true;
    settings.disabled = true;
    document.querySelector('#state').textContent = '等待打开阅读页';
    document.querySelector('#status').textContent = message;
    document.querySelector('#dot').classList.remove('active');
    document.querySelector('#chapter').hidden = true;
  }
  function paint(data) {
    if (!data?.reader) {
      unavailable(data?.error || '请先在微信读书网页版打开一本书，再开始自动阅读。');
      return;
    }
    toggle.disabled = false;
    settings.disabled = false;
    toggle.firstChild.textContent = data.running ? '暂停自动阅读 ' : '开始自动阅读 ';
    document.querySelector('#state').textContent = data.running ? '自动阅读已开启' : '可以开始阅读了';
    document.querySelector('#status').textContent = data.status;
    document.querySelector('#dot').classList.toggle('active', data.running);
    document.querySelector('#chapter').textContent = data.chapter;
    document.querySelector('#chapter').hidden = !data.chapter;
  }
  async function send(action) {
    if (tabId == null || busy) return;
    busy = true;
    try {
      const data = await chrome.tabs.sendMessage(tabId, {source:'weread-auto-reader', action});
      paint(data);
      return data;
    } catch {
      unavailable('请打开微信读书阅读页。如果刚安装或更新插件，请刷新阅读页后再试。');
    } finally {busy = false;}
  }
  toggle.addEventListener('click', () => void send('toggle'));
  settings.addEventListener('click', async () => {
    const data = await send('settings');
    if (data?.reader) window.close();
  });
  (async () => {
    try {
      const [tab] = await chrome.tabs.query({active:true, currentWindow:true});
      tabId = tab?.id;
      if (tabId == null) {unavailable('请切换到微信读书阅读页。'); return;}
      await send('status');
      setInterval(() => void send('status'), 1000);
    } catch {unavailable('无法连接当前标签页，请重新打开插件。');}
  })();
})();
