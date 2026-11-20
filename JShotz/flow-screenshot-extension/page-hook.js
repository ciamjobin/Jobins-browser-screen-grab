// Runs in the page's MAIN world so it can wrap the page's own fetch/XHR and read response bodies.
(() => {
  // Injected again whenever a recording starts on an already-open page; wrapping fetch/XHR a second
  // time would report every call twice.
  if (document.documentElement.hasAttribute('data-flow-recorder-hook')) return;

  const MAX_BODY = 6000;
  const DIAGNOSTIC_ATTRIBUTE = 'data-jshotz-diagnostics';
  const DIAGNOSTIC_EVENT = 'jshotz-diagnostics-change';
  const nativeConsole = new Map();
  let diagnosticWindowAt = 0;
  let diagnosticCount = 0;
  let suppressedDiagnostics = 0;

  function diagnosticText(values) {
    return values.map((value) => {
      if (typeof value === 'string') return value.slice(0, 1600);
      if (value === null || ['undefined', 'number', 'boolean', 'bigint'].includes(typeof value)) return String(value);
      try {
        if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack || ''}`.slice(0, 1600);
      } catch {
        return '[unreadable error]';
      }
      return `[${typeof value} omitted]`;
    }).join(' ').slice(0, 2000);
  }

  function postDiagnostic(detail) {
    if (document.documentElement.getAttribute(DIAGNOSTIC_ATTRIBUTE) !== '1') return;
    const now = Date.now();
    if (now - diagnosticWindowAt >= 1000) {
      if (suppressedDiagnostics) {
        window.postMessage({
          source: 'flow-recorder-diagnostic',
          detail: { kind: 'suppressed', message: `${suppressedDiagnostics} browser diagnostics suppressed during a burst` }
        }, '*');
      }
      diagnosticWindowAt = now;
      diagnosticCount = 0;
      suppressedDiagnostics = 0;
    }
    if (++diagnosticCount > 100) {
      if (++suppressedDiagnostics === 1) {
        window.postMessage({
          source: 'flow-recorder-diagnostic',
          detail: { kind: 'suppressed', message: 'Browser diagnostics exceeded 100 events/second; suppressing this burst' }
        }, '*');
      }
      return;
    }
    window.postMessage({
      source: 'flow-recorder-diagnostic',
      detail: { ...detail, pageUrl: location.href, occurredAt: new Date(now).toISOString() }
    }, '*');
  }

  function refreshDiagnosticHooks() {
    const enabled = document.documentElement.getAttribute(DIAGNOSTIC_ATTRIBUTE) === '1';
    for (const level of ['warn', 'error']) {
      const currentConsole = window.console;
      if (!currentConsole) continue;
      if (enabled && !nativeConsole.has(level) && typeof currentConsole[level] === 'function') {
        const original = currentConsole[level];
        const wrapped = function (...args) {
          const result = original.apply(this, args);
          postDiagnostic({ kind: `console-${level}`, message: diagnosticText(args) });
          return result;
        };
        nativeConsole.set(level, { original, wrapped });
        currentConsole[level] = wrapped;
      } else if (!enabled && nativeConsole.has(level)) {
        const { original, wrapped } = nativeConsole.get(level);
        if (currentConsole[level] === wrapped) currentConsole[level] = original;
        nativeConsole.delete(level);
      }
    }
    if (!enabled) {
      diagnosticCount = 0;
      suppressedDiagnostics = 0;
    }
  }

  window.addEventListener('error', (event) => {
    postDiagnostic({
      kind: event.message ? 'page-error' : 'resource-error',
      message: String(event.message || 'Resource failed to load').slice(0, 1600),
      sourceUrl: String(event.filename || event.target?.src || event.target?.href || '').slice(0, 500),
      line: event.lineno || 0,
      column: event.colno || 0
    });
  }, true);
  window.addEventListener('unhandledrejection', (event) => {
    postDiagnostic({ kind: 'unhandled-rejection', message: diagnosticText([event.reason]) });
  });
  document.documentElement.addEventListener(DIAGNOSTIC_EVENT, refreshDiagnosticHooks);
  refreshDiagnosticHooks();

  function trim(text) {
    const value = String(text ?? '');
    return value.length > MAX_BODY
      ? `${value.slice(0, MAX_BODY)}\n\n... truncated (${value.length} chars total)`
      : value;
  }

  function headersToText(headers) {
    if (!headers) return '(none)';
    try {
      if (typeof headers.forEach === 'function' && !Array.isArray(headers)) {
        const lines = [];
        headers.forEach((value, name) => lines.push(`${name}: ${value}`));
        return lines.join('\n') || '(none)';
      }
      const entries = Array.isArray(headers) ? headers : Object.entries(headers);
      return entries.map(([name, value]) => `${name}: ${value}`).join('\n') || '(none)';
    } catch {
      return '(headers unavailable)';
    }
  }

  // fetch/XHR are usually called with a relative path, so resolve before filtering.
  function absoluteUrl(url) {
    try {
      return new URL(String(url ?? ''), location.href).href;
    } catch {
      return String(url ?? '');
    }
  }

  function post(detail) {
    const url = absoluteUrl(detail.url);
    if (!/^https?:/i.test(url)) return;
    let target;
    try {
      target = new URL(url);
    } catch {
      target = null;
    }
    window.postMessage(
      {
        source: 'flow-recorder-api',
        detail: {
          ...detail,
          url,
          pageUrl: location.href,
          pageOrigin: location.origin,
          pageReferrer: document.referrer || '',
          targetOrigin: target?.origin || '',
          targetHost: target?.host || ''
        }
      },
      '*'
    );
  }

  const API_CAPTURE_ATTRIBUTE = 'data-jshotz-api-capture';
  const API_CAPTURE_EVENT = 'jshotz-api-capture-change';
  let originalFetch;
  let wrappedFetch;
  let originalOpen;
  let wrappedOpen;
  let originalSend;
  let wrappedSend;
  let originalSetRequestHeader;
  let wrappedSetRequestHeader;

  function installApiHooks() {
    if (wrappedFetch || typeof window.fetch !== 'function') return;

    originalFetch = window.fetch;
    wrappedFetch = async function (input, init) {
      const options = init || {};
      const url = typeof input === 'string' ? input : input?.url;
      const method = String(options.method || input?.method || 'GET').toUpperCase();
      const requestHeaders = headersToText(options.headers || input?.headers);
      const payload =
        typeof options.body === 'string' ? trim(options.body) : options.body ? '(non-text body)' : '(no request body)';

      let response;
      try {
        response = await originalFetch.apply(this, arguments);
      } catch (error) {
        post({
          outcome: 'failure',
          url,
          method,
          status: 0,
          requestHeaders,
          payload,
          responseHeaders: '(none)',
          body: `Request failed: ${error.message}`
        });
        throw error;
      }

      try {
        const body = await response.clone().text();
        post({
          outcome: response.ok ? 'success' : 'failure',
          url,
          method,
          status: response.status,
          requestHeaders,
          payload,
          responseHeaders: headersToText(response.headers),
          body: trim(body)
        });
      } catch {
        /* Streamed or already-consumed bodies cannot be cloned. */
      }

      return response;
    };
    window.fetch = wrappedFetch;

    originalOpen = XMLHttpRequest.prototype.open;
    originalSend = XMLHttpRequest.prototype.send;
    originalSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
    wrappedOpen = function (method, url) {
      this.__flowRecorder = { method: String(method || 'GET').toUpperCase(), url: String(url || ''), headers: [] };
      return originalOpen.apply(this, arguments);
    };
    wrappedSetRequestHeader = function (name, value) {
      this.__flowRecorder?.headers.push(`${name}: ${value}`);
      return originalSetRequestHeader.apply(this, arguments);
    };
    wrappedSend = function (body) {
      const info = this.__flowRecorder;
      if (info) {
        info.payload = typeof body === 'string' ? trim(body) : body ? '(non-text body)' : '(no request body)';

        this.addEventListener('loadend', () => {
          let text;
          try {
            text =
              this.responseType === '' || this.responseType === 'text'
                ? this.responseText
                : `(${this.responseType} response)`;
          } catch {
            text = '(response body unavailable)';
          }

          post({
            outcome: this.status >= 200 && this.status < 300 ? 'success' : 'failure',
            url: info.url,
            method: info.method,
            status: this.status,
            requestHeaders: info.headers.join('\n') || '(none)',
            payload: info.payload,
            responseHeaders: this.getAllResponseHeaders() || '(none)',
            body: this.status === 0 ? 'Request failed before a response was received.' : trim(text)
          });
        });
      }
      return originalSend.apply(this, arguments);
    };
    XMLHttpRequest.prototype.open = wrappedOpen;
    XMLHttpRequest.prototype.setRequestHeader = wrappedSetRequestHeader;
    XMLHttpRequest.prototype.send = wrappedSend;
  }

  function removeApiHooks() {
    if (!wrappedFetch) return;
    if (window.fetch === wrappedFetch) window.fetch = originalFetch;
    if (XMLHttpRequest.prototype.open === wrappedOpen) XMLHttpRequest.prototype.open = originalOpen;
    if (XMLHttpRequest.prototype.send === wrappedSend) XMLHttpRequest.prototype.send = originalSend;
    if (XMLHttpRequest.prototype.setRequestHeader === wrappedSetRequestHeader) {
      XMLHttpRequest.prototype.setRequestHeader = originalSetRequestHeader;
    }
    originalFetch = null;
    wrappedFetch = null;
    originalOpen = null;
    wrappedOpen = null;
    originalSend = null;
    wrappedSend = null;
    originalSetRequestHeader = null;
    wrappedSetRequestHeader = null;
  }

  function refreshApiHooks() {
    if (document.documentElement.getAttribute(API_CAPTURE_ATTRIBUTE) === '1') {
      installApiHooks();
    } else {
      removeApiHooks();
    }
  }

  document.documentElement.addEventListener(API_CAPTURE_EVENT, refreshApiHooks);
  refreshApiHooks();

  // The DOM is shared with the isolated world, so this is a reliable "hook installed" flag.
  document.documentElement.setAttribute('data-flow-recorder-hook', '1');
})();
