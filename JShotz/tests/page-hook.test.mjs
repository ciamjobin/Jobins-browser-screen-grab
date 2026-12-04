import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';

const pageHookSource = await readFile(resolve('flow-screenshot-extension/page-hook.js'), 'utf8');

function createHookEnvironment() {
  const attributes = new Map();
  const listeners = new Map();
  const posted = [];
  const root = {
    addEventListener(type, listener) {
      const callbacks = listeners.get(type) || [];
      callbacks.push(listener);
      listeners.set(type, callbacks);
    },
    dispatchEvent(event) {
      for (const listener of listeners.get(event.type) || []) listener.call(this, event);
      return true;
    },
    getAttribute(name) {
      return attributes.get(name) ?? null;
    },
    hasAttribute(name) {
      return attributes.has(name);
    },
    setAttribute(name, value) {
      attributes.set(name, String(value));
    }
  };
  const nativeFetch = async () => ({
    ok: true,
    status: 200,
    headers: { forEach(callback) { callback('application/json', 'content-type'); } },
    clone() {
      return { text: async () => '{"ok":true}' };
    }
  });
  function FakeXmlHttpRequest() {}
  const nativeOpen = function () {};
  const nativeSend = function () {};
  const nativeSetRequestHeader = function () {};
  FakeXmlHttpRequest.prototype.open = nativeOpen;
  FakeXmlHttpRequest.prototype.send = nativeSend;
  FakeXmlHttpRequest.prototype.setRequestHeader = nativeSetRequestHeader;

  const window = {
    fetch: nativeFetch,
    console: { warn() {}, error() {} },
    addEventListener(type, listener) {
      const callbacks = listeners.get(`window:${type}`) || [];
      callbacks.push(listener);
      listeners.set(`window:${type}`, callbacks);
    },
    dispatchEvent(event) {
      for (const listener of listeners.get(`window:${event.type}`) || []) listener(event);
    },
    postMessage(message) {
      posted.push(message);
    }
  };
  vm.runInNewContext(pageHookSource, {
    URL,
    XMLHttpRequest: FakeXmlHttpRequest,
    document: { documentElement: root, referrer: '' },
    location: { href: 'https://example.test/flow', origin: 'https://example.test' },
    window
  });

  return { nativeFetch, nativeOpen, nativeSend, nativeSetRequestHeader, posted, root, window, FakeXmlHttpRequest };
}

test('only hooks page networking while API capture is explicitly enabled', async () => {
  const environment = createHookEnvironment();
  const { FakeXmlHttpRequest, nativeFetch, nativeOpen, nativeSend, nativeSetRequestHeader, posted, root, window } =
    environment;

  assert.equal(window.fetch, nativeFetch);
  assert.equal(FakeXmlHttpRequest.prototype.open, nativeOpen);
  assert.equal(FakeXmlHttpRequest.prototype.send, nativeSend);
  assert.equal(FakeXmlHttpRequest.prototype.setRequestHeader, nativeSetRequestHeader);

  root.setAttribute('data-jshotz-api-capture', '1');
  root.dispatchEvent({ type: 'jshotz-api-capture-change' });
  assert.notEqual(window.fetch, nativeFetch);

  await window.fetch('/api/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"orderId":42}'
  });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].detail.url, 'https://example.test/api/orders');
  assert.equal(posted[0].detail.method, 'POST');

  root.setAttribute('data-jshotz-api-capture', '0');
  root.dispatchEvent({ type: 'jshotz-api-capture-change' });
  assert.equal(window.fetch, nativeFetch);
  assert.equal(FakeXmlHttpRequest.prototype.open, nativeOpen);
  assert.equal(FakeXmlHttpRequest.prototype.send, nativeSend);
  assert.equal(FakeXmlHttpRequest.prototype.setRequestHeader, nativeSetRequestHeader);
});

test('keeps working when a page wrapped fetch and XHR on top of the hooks before they were removed', async () => {
  const { FakeXmlHttpRequest, nativeFetch, posted, root, window } = createHookEnvironment();

  root.setAttribute('data-jshotz-api-capture', '1');
  root.dispatchEvent({ type: 'jshotz-api-capture-change' });
  const hookedFetch = window.fetch;
  const hookedSend = FakeXmlHttpRequest.prototype.send;
  const pageFetch = (...args) => hookedFetch.apply(window, args);
  const pageSend = function (...args) { return hookedSend.apply(this, args); };
  window.fetch = pageFetch;
  FakeXmlHttpRequest.prototype.send = pageSend;

  root.setAttribute('data-jshotz-api-capture', '0');
  root.dispatchEvent({ type: 'jshotz-api-capture-change' });

  assert.equal(window.fetch, pageFetch);
  assert.equal(FakeXmlHttpRequest.prototype.send, pageSend);
  const response = await window.fetch('/api/orders');
  assert.equal(response.status, 200);
  assert.doesNotThrow(() => new FakeXmlHttpRequest().send('body'));
  assert.equal(posted.length, 0);
  assert.notEqual(window.fetch, nativeFetch);
});

test('records page failures only while diagnostics are enabled and leaves console methods untouched', () => {
  const { posted, root, window, nativeFetch } = createHookEnvironment();
  const consoleCalls = [];
  const nativeWarn = (...args) => { consoleCalls.push(args); return 'native-result'; };
  window.console.warn = nativeWarn;
  const nativeError = window.console.error;
  window.dispatchEvent({ type: 'error', message: 'outside recording' });
  assert.deepEqual(posted, []);

  root.setAttribute('data-jshotz-diagnostics', '1');
  root.dispatchEvent({ type: 'jshotz-diagnostics-change' });
  assert.equal(window.console.warn, nativeWarn);
  assert.equal(window.console.error, nativeError);
  root.dispatchEvent({ type: 'jshotz-diagnostics-change' });
  assert.equal(window.console.warn, nativeWarn);
  assert.equal(window.console.warn('Request failed', { password: 'not-serialized' }), 'native-result');
  window.console.error('Server returned 500');
  window.dispatchEvent({
    type: 'error', message: 'ReferenceError: missingVariable', filename: 'https://example.test/app.js',
    lineno: 12, colno: 3
  });
  window.dispatchEvent({ type: 'unhandledrejection', reason: 'Promise rejected' });
  window.dispatchEvent({ type: 'error', target: { src: 'https://example.test/missing.png' } });
  assert.deepEqual(posted.map(({ detail }) => detail.kind),
    ['page-error', 'unhandled-rejection', 'resource-error']);
  assert.equal(posted[0].detail.line, 12);
  assert.equal(consoleCalls.length, 1);
  assert.equal(window.fetch, nativeFetch);

  root.setAttribute('data-jshotz-diagnostics', '0');
  root.dispatchEvent({ type: 'jshotz-diagnostics-change' });
  assert.equal(window.console.warn, nativeWarn);
  assert.equal(window.console.error, nativeError);
  window.console.warn('not recorded');
  window.dispatchEvent({ type: 'unhandledrejection', reason: 'also not recorded' });
  assert.equal(posted.length, 3);
});

test('bounds browser diagnostic bursts and marks suppression explicitly', () => {
  const { posted, root, window } = createHookEnvironment();
  root.setAttribute('data-jshotz-diagnostics', '1');
  root.dispatchEvent({ type: 'jshotz-diagnostics-change' });
  for (let index = 0; index < 120; index += 1) {
    if (index === 90) root.dispatchEvent({ type: 'jshotz-diagnostics-change' });
    window.dispatchEvent({ type: 'error', message: `error ${index}` });
  }
  assert.equal(posted.filter(({ detail }) => detail.kind === 'page-error').length, 100);
  assert.equal(posted.filter(({ detail }) => detail.kind === 'suppressed').length, 1);
  assert.match(posted.at(-1).detail.message, /100 events\/second/);
});