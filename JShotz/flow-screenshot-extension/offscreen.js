// Chromium only: bridges the service worker to the canvas module, which needs a DOM, and builds
// documents as Blob URLs the worker can download without opening an extension tab.
import { handlers as imageHandlers } from './image-worker.js';
import { outputHandlers } from './output-build.js';

const handlers = { ...imageHandlers, ...outputHandlers };

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== 'offscreen') return false;

  const handler = handlers[message.type];
  if (!handler) {
    sendResponse({ error: `Unknown offscreen message: ${message.type}` });
    return true;
  }

  Promise.resolve(handler(message))
    .then(sendResponse)
    .catch((error) => sendResponse({ error: error.message }));
  return true;
});
