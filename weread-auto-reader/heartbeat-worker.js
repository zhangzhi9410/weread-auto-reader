/* Dedicated Worker: no audio, network polling, or page event emulation. */
'use strict';
setInterval(() => postMessage({type: 'heartbeat'}), 1000);
