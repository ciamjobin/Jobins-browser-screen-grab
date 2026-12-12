const tabId = Number(chrome.devtools?.inspectedWindow?.tabId);
let port = null;
let closing = false;
let heartbeatTimer = 0;
// Set once the port has been lost and is being reconnected (the worker was restarted). Such signals
// report a DevTools that was already open, never a new opening that may switch the capture mode.
let resumed = false;

// After the extension is reloaded this page outlives its runtime; retrying would only keep
// poking a half-registered service worker.
function extensionAlive() {
  try {
    return Boolean(chrome.runtime?.id);
  } catch {
    return false;
  }
}

function stop() {
  closing = true;
  clearInterval(heartbeatTimer);
}

function sendPresence(type) {
  if (!Number.isSafeInteger(tabId)) return;
  if (!extensionAlive()) {
    stop();
    return;
  }
  try {
    Promise.resolve(chrome.runtime.sendMessage({ type, tabId, resumed, source: 'devtools-page' })).catch(() => {});
  } catch {
    stop();
  }
}

function connect() {
  if (closing || !Number.isSafeInteger(tabId)) return;
  if (!extensionAlive()) {
    stop();
    return;
  }
  try {
    port = chrome.runtime.connect({ name: `jshotz-devtools:${tabId}${resumed ? ':resumed' : ''}` });
  } catch {
    stop();
    return;
  }
  port.onDisconnect.addListener(() => {
    port = null;
    resumed = true;
    if (!closing) setTimeout(connect, 250);
  });
  sendPresence('DEVTOOLS_HEARTBEAT');
}

if (Number.isSafeInteger(tabId)) {
  connect();
  heartbeatTimer = setInterval(() => sendPresence('DEVTOOLS_HEARTBEAT'), 1000);
  window.addEventListener('pagehide', () => {
    sendPresence('DEVTOOLS_CLOSED');
    stop();
  });
}
