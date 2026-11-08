/* The WORKERS offscreen reason is backed by a real dedicated Worker. */
(() => {
  'use strict';
  const SOURCE = 'weread-auto-reader';
  const worker = new Worker(chrome.runtime.getURL('heartbeat-worker.js'));
  let stopped = false;
  let forwarding = false;
  let timer;
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    worker.terminate();
  }
  worker.addEventListener('message', event => {
    if (stopped || forwarding || event.data?.type !== 'heartbeat') return;
    forwarding = true;
    // Bound this acknowledgement too: a stalled SW must not permanently block the Worker relay.
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Heartbeat acknowledgement timed out')), 5000);
    });
    Promise.race([
      Promise.resolve().then(() => chrome.runtime.sendMessage({source: SOURCE, target: 'background', action: 'background-pulse'})),
      timeout
    ]).catch(() => { /* A later heartbeat or the recovery alarm can restart a sleeping service worker. */ })
      .finally(() => { clearTimeout(timer); forwarding = false; });
  });
  // closeDocument destroys the context; explicit teardown also handles normal page lifecycle events.
  addEventListener('pagehide', stop, {once: true});
  addEventListener('beforeunload', stop, {once: true});
})();
