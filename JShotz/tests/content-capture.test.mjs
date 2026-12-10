import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';

const contentSource = await readFile(resolve('flow-screenshot-extension/content.js'), 'utf8');

class FakeElement {
  constructor(tagName, { attributes = {}, parent = null, text = '', value = '', rect } = {}) {
    this.tagName = tagName.toUpperCase();
    this.attributes = new Map(Object.entries(attributes));
    this.parentElement = parent;
    this.children = [];
    this.innerText = text;
    this.value = value;
    this.name = '';
    this.id = '';
    this.isContentEditable = false;
    this.style = {};
    this.rect = rect || { left: 0, top: 0, width: 100, height: 30 };
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    if (parent) parent.children.push(this);
  }

  addEventListener() {}

  append(...children) {
    for (const child of children) {
      child.parentElement = this;
      this.children.push(child);
    }
  }

  remove() {
    if (!this.parentElement) return;
    const index = this.parentElement.children.indexOf(this);
    if (index >= 0) this.parentElement.children.splice(index, 1);
    this.parentElement = null;
  }

  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getBoundingClientRect() {
    return { ...this.rect };
  }

  querySelectorAll(selector) {
    const matches = [];
    const visit = (element) => {
      for (const child of element.children) {
        if (child.matches(selector)) matches.push(child);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }

  closest(selector) {
    for (let current = this; current; current = current.parentElement) {
      if (current.matches(selector)) return current;
    }
    return null;
  }

  matches(selector) {
    return selector.split(',').some((rawSelector) => {
      const part = rawSelector.trim();
      const role = /^\[role="([^"]+)"\]$/.exec(part);
      const type = /^(?:input)?\[type="([^"]+)"\]$/.exec(part);
      const attribute = /^\[([^=\]]+)="([^"]+)"\]$/.exec(part);
      if (part === '*') return true;
      if (role) return this.getAttribute('role') === role[1];
      if (type) return this.tagName === 'INPUT' && this.getAttribute('type') === type[1];
      if (attribute) return this.getAttribute(attribute[1]) === attribute[2];
      if (part === '[type="submit"]') return this.getAttribute('type') === 'submit';
      if (part === 'a[href]') return this.tagName === 'A' && this.hasAttribute('href');
      return this.tagName === part.toUpperCase();
    });
  }
}

class FakeInputElement extends FakeElement {}
class FakeTextAreaElement extends FakeElement {}

class FakeSelectElement extends FakeElement {
  constructor(options) {
    super('select', options);
    this.options = options.options || [];
    this.selectedIndex = options.selectedIndex ?? -1;
  }
}

function createEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, listener) {
      const callbacks = listeners.get(type) || [];
      callbacks.push(listener);
      listeners.set(type, callbacks);
    },
    dispatch(type, event) {
      for (const listener of listeners.get(type) || []) listener(event);
    }
  };
}

function createContentEnvironment({ sendMessageResult = { ok: true }, now = 0 } = {}) {
  const documentEvents = createEventTarget();
  const windowEvents = createEventTarget();
  const rootEvents = createEventTarget();
  const root = new FakeElement('html');
  root.addEventListener = rootEvents.addEventListener;
  root.dispatchEvent = (event) => rootEvents.dispatch(event.type, event);
  root.scrollHeight = 3000;
  const body = new FakeElement('body', { parent: root });
  const allElements = () => [root, ...root.querySelectorAll('*')];
  const document = {
    ...documentEvents,
    documentElement: root,
    body,
    activeElement: null,
    createElement: (tagName) => new FakeElement(tagName),
    getElementById: (id) => allElements().find((element) => element.id === id) || null,
    querySelector: (selector) => allElements().find((element) => element.matches(selector)) || null,
    querySelectorAll: (selector) => allElements().filter((element) => element.matches(selector))
  };
  const sent = [];
  const timers = new Map();
  const mutationObservers = [];
  const runtimeMessageListeners = [];
  let nextTimer = 1;
  let currentTime = now;
  const window = {
    ...windowEvents,
    innerHeight: 800,
    innerWidth: 1280,
    location: { href: 'https://example.test/account' },
    scrollY: 0,
    getSelection: () => ({ toString: () => '' })
  };
  const context = {
    Date: { now: () => currentTime },
    Element: FakeElement,
    Event: class {
      constructor(type) {
        this.type = type;
      }
    },
    HTMLInputElement: FakeInputElement,
    HTMLSelectElement: FakeSelectElement,
    HTMLTextAreaElement: FakeTextAreaElement,
    MutationObserver: class {
      constructor(callback) {
        this.callback = callback;
        this.disconnected = false;
        mutationObservers.push(this);
      }
      observe(_target, options) {
        this.options = options;
      }
      disconnect() {
        this.disconnected = true;
      }
    },
    chrome: {
      runtime: {
        sendMessage(message) {
          sent.push(message);
          return Promise.resolve(sendMessageResult);
        },
        onMessage: {
          addListener(listener) {
            runtimeMessageListeners.push(listener);
          }
        }
      }
    },
    clearTimeout(timer) {
      timers.delete(timer);
    },
    getComputedStyle(element) {
      return { overflowY: element.style.overflowY || '' };
    },
    document,
    setTimeout(callback, delay) {
      const timer = nextTimer++;
      timers.set(timer, { callback, delay });
      return timer;
    },
    window
  };
  vm.runInNewContext(contentSource, context);

  return {
    body,
    document,
    root,
    sent,
    window,
    dispatchRuntimeMessage(message) {
      let response;
      for (const listener of runtimeMessageListeners) {
        listener(message, {}, (value) => {
          response = value;
        });
      }
      return response;
    },
    notifyMutations() {
      for (const observer of mutationObservers) {
        if (!observer.disconnected) observer.callback([]);
      }
    },
    notifyAttributeMutation(attributeName) {
      for (const observer of mutationObservers) {
        if (!observer.disconnected && observer.options?.attributeFilter?.includes(attributeName)) {
          observer.callback([{ type: 'attributes', attributeName }]);
        }
      }
    },
    setNow(value) {
      currentTime = value;
    },
    runTimers() {
      while (timers.size) {
        const [timer, pending] = timers.entries().next().value;
        timers.delete(timer);
        pending.callback();
      }
    },
    captures() {
      return sent.filter((message) => message.type === 'CLICK_CAPTURE');
    },
    sent,
    async flush() {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
}

test('forwards browser diagnostics only from the current page while diagnostics are enabled', () => {
  const environment = createContentEnvironment();
  const { window, sent } = environment;
  const data = { source: 'flow-recorder-diagnostic', detail: { kind: 'console-error', message: 'Page failed' } };
  window.dispatch('message', { source: window, data });
  assert.equal(sent.filter(({ type }) => type === 'BROWSER_DIAGNOSTIC').length, 0);
  environment.dispatchRuntimeMessage({ type: 'DIAGNOSTIC_HOOK_CONFIG', enabled: true });
  window.dispatch('message', { source: {}, data });
  window.dispatch('message', { source: window, data });
  assert.equal(sent.filter(({ type }) => type === 'BROWSER_DIAGNOSTIC').length, 1);
  environment.dispatchRuntimeMessage({ type: 'DIAGNOSTIC_HOOK_CONFIG', enabled: false });
  window.dispatch('message', { source: window, data });
  assert.equal(sent.filter(({ type }) => type === 'BROWSER_DIAGNOSTIC').length, 1);
});

test('captures a selected dropdown value but ignores dropdown opening and scrolling', () => {
  const environment = createContentEnvironment();
  const { body, document, root, window } = environment;

  document.dispatch('scroll', { target: document });
  window.scrollY = 900;
  document.dispatch('scroll', { target: document });
  environment.runTimers();
  assert.equal(environment.captures().length, 1);
  assert.equal(environment.captures()[0].reason, 'scrolled');

  const trigger = new FakeElement('button', {
    attributes: { 'aria-expanded': 'false', 'aria-haspopup': 'listbox' },
    parent: body,
    text: 'Select plan'
  });
  const list = new FakeElement('div', { attributes: { role: 'listbox' }, parent: root });
  list.clientHeight = 400;
  list.scrollHeight = 2400;
  list.scrollTop = 1200;
  const option = new FakeElement('div', {
    attributes: { role: 'option' },
    parent: list,
    text: 'Retirement plan'
  });

  window.dispatch('click', { target: trigger });
  document.dispatch('scroll', { target: list });
  environment.runTimers();
  assert.equal(environment.captures().length, 1);

  window.dispatch('click', { target: option });
  assert.equal(environment.captures().at(-1).type, 'CLICK_CAPTURE');
  assert.equal(environment.captures().at(-1).reason, 'selection');
  assert.equal(environment.captures().at(-1).label, 'Retirement plan');

  const select = new FakeSelectElement({
    attributes: { 'aria-label': 'Contribution rate' },
    parent: body,
    options: [{ text: 'Choose a value', value: '' }, { text: '6%', value: '6' }],
    selectedIndex: 1
  });
  window.dispatch('input', { target: select });
  window.dispatch('change', { target: select });
  environment.runTimers();
  assert.equal(environment.captures().at(-1).type, 'CLICK_CAPTURE');
  assert.equal(environment.captures().at(-1).reason, 'selection');
  assert.equal(environment.captures().at(-1).label, 'Contribution rate = 6%');
  assert.equal(environment.captures().filter((capture) => capture.reason === 'field-edited').length, 0);
});

test('captures a fixed modal once and only records intentional modal actions', async () => {
  const environment = createContentEnvironment();
  const { body, document, window } = environment;
  const dialog = new FakeElement('div', {
    attributes: { role: 'dialog' },
    parent: body,
    text: 'Terms and Conditions',
    rect: { left: 240, top: 120, width: 800, height: 460 }
  });
  const action = new FakeElement('button', { parent: dialog, text: 'Accept' });
  const input = new FakeInputElement('input', {
    attributes: { 'aria-label': 'Comments' },
    parent: dialog,
    value: 'Approved'
  });

  environment.notifyMutations();
  environment.runTimers();
  const opening = environment.captures().at(-1);
  assert.equal(opening.reason, 'dialog-opened');
  assert.equal(opening.modal.compact, true);
  assert.equal(opening.modal.left, 240);
  assert.equal(opening.modal.width, 800);

  window.scrollY = 900;
  document.dispatch('scroll', { target: document });
  dialog.scrollTop = 200;
  document.dispatch('scroll', { target: dialog });
  environment.runTimers();
  assert.equal(environment.captures().length, 1);

  window.dispatch('click', { target: action });
  environment.runTimers();
  await environment.flush();
  assert.equal(environment.captures().length, 2);
  assert.equal(environment.captures().at(-1).reason, 'modal-click');
  assert.equal(environment.captures().some((capture) => capture.reason === 'click'), false);
  assert.equal(environment.captures().some((capture) => capture.reason === 'click-loaded'), false);

  window.dispatch('input', { target: input });
  environment.runTimers();
  assert.equal(environment.captures().at(-1).reason, 'modal-edited');
  assert.equal(environment.captures().at(-1).label, 'Comments edited');
});

test('treats an aria-modal window as a modal capture surface', async () => {
  const environment = createContentEnvironment();
  const { body, document, window } = environment;
  const dialog = new FakeElement('section', {
    attributes: { 'aria-modal': 'true' },
    parent: body,
    text: 'Confirm payment',
    rect: { left: 260, top: 160, width: 760, height: 400 }
  });
  const action = new FakeElement('button', { parent: dialog, text: 'Confirm' });

  environment.notifyMutations();
  environment.runTimers();
  assert.equal(environment.captures().at(-1).reason, 'dialog-opened');
  assert.equal(environment.captures().at(-1).label, 'Confirm payment');

  window.scrollY = 900;
  document.dispatch('scroll', { target: document });
  environment.runTimers();
  assert.equal(environment.captures().length, 1);

  window.dispatch('click', { target: action });
  environment.runTimers();
  await environment.flush();
  assert.equal(environment.captures().length, 2);
  assert.equal(environment.captures().at(-1).reason, 'modal-click');
});

test('detects an existing element when aria-modal is enabled', () => {
  const environment = createContentEnvironment();
  const { body } = environment;
  const dialog = new FakeElement('section', {
    parent: body,
    text: 'Review submission',
    rect: { left: 260, top: 160, width: 760, height: 400 }
  });

  dialog.setAttribute('aria-modal', 'true');
  environment.notifyAttributeMutation('aria-modal');
  environment.runTimers();

  assert.equal(environment.captures().length, 1);
  assert.equal(environment.captures()[0].reason, 'dialog-opened');
});

test('captures a cookie consent banner with the page instead of cropping it as a modal', () => {
  const environment = createContentEnvironment();
  const { body } = environment;
  new FakeElement('section', {
    parent: body,
    text: 'In addition to cookies that are strictly necessary, reject optional cookies or manage cookies.',
    rect: { left: 0, top: 635, width: 1280, height: 165 }
  });

  environment.notifyMutations();
  environment.runTimers();

  const capture = environment.captures().at(-1);
  assert.equal(capture.reason, 'dialog-opened');
  assert.equal(capture.modal.compact, false);
  assert.equal(capture.modal.width, 1280);
  assert.equal(capture.modal.height, 165);
});

test('records the click that opens a dialog, then the dialog it opened', async () => {
  const environment = createContentEnvironment();
  const { body, window } = environment;
  const trigger = new FakeElement('button', { parent: body, text: 'Continue' });

  window.dispatch('click', { target: trigger });
  new FakeElement('div', {
    attributes: { role: 'dialog' },
    parent: body,
    text: 'Terms of service',
    rect: { left: 220, top: 120, width: 840, height: 460 }
  });
  environment.notifyMutations();
  environment.runTimers();
  await environment.flush();

  // The click is a step of its own and is never withdrawn; the dialog follows it.
  const captures = environment.captures();
  assert.deepEqual(captures.map((capture) => capture.reason), ['click', 'dialog-opened']);
  assert.equal(captures[0].label, 'Continue');
  assert.equal(captures[0].dialogGrace, undefined);
  assert.equal(environment.sent.filter((message) => message.type === 'CANCEL_ACTION').length, 0);
});

test('records an edit before a pointer press or a scroll can move the field away', () => {
  const environment = createContentEnvironment();
  const { body, document, window } = environment;
  const field = new FakeInputElement('input', {
    attributes: { 'aria-label': 'Phone number' },
    parent: body,
    rect: { left: 100, top: 400, width: 200, height: 30 }
  });
  const button = new FakeElement('button', { parent: body, text: 'Continue' });

  window.dispatch('input', { target: field });
  assert.equal(environment.captures().length, 0, 'waits for typing to stop');
  field.rect = { left: 100, top: 210, width: 200, height: 30 };
  window.dispatch('pointerdown', { target: button });
  const [edit] = environment.captures();
  assert.equal(edit.reason, 'field-edited');
  assert.equal(edit.label, 'Phone number edited');
  assert.equal(edit.highlight.top, 210, 'the marker is measured when the picture is requested');
  environment.runTimers();
  assert.equal(environment.captures().length, 1, 'the pending timer does not record it twice');

  // A scroll after typing has paused records the edit first, and a field that scrolled out of view
  // gets no marker at all instead of a marker over whatever took its place.
  environment.setNow(10_000);
  window.dispatch('input', { target: field });
  environment.setNow(10_400);
  field.rect = { left: 100, top: -500, width: 200, height: 30 };
  document.dispatch('scroll', { target: document });
  const second = environment.captures().at(-1);
  assert.equal(second.reason, 'field-edited');
  assert.equal(second.highlight, undefined);
  assert.equal(environment.captures().length, 2);
});

test('a keystroke-driven scroll does not end an edit early', () => {
  const environment = createContentEnvironment();
  const { body, document, window } = environment;
  const field = new FakeInputElement('input', { attributes: { 'aria-label': 'Notes' }, parent: body });

  environment.setNow(5000);
  window.dispatch('input', { target: field });
  environment.setNow(5050);
  document.dispatch('scroll', { target: document });
  assert.equal(environment.captures().length, 0);
  environment.runTimers();
  assert.equal(environment.captures().length, 1);
});

test('records a modal click as the modal looked at the click and adds a step only when the modal changes', async () => {
  const environment = createContentEnvironment();
  const { body, window } = environment;
  const dialog = new FakeElement('div', {
    attributes: { role: 'dialog' },
    parent: body,
    text: 'Terms and Conditions',
    rect: { left: 240, top: 120, width: 800, height: 460 }
  });
  const done = new FakeElement('button', { parent: dialog, text: 'Done' });
  const next = new FakeElement('button', { parent: dialog, text: 'Next' });
  environment.notifyMutations();
  environment.runTimers();
  const before = environment.captures().length;

  window.dispatch('click', { target: done });
  assert.equal(environment.captures().length, before + 1, 'sent at the click, without waiting for the page');
  const click = environment.captures().at(-1);
  assert.equal(click.reason, 'modal-click');
  assert.equal(click.label, 'Done');
  assert.equal(click.modal.left, 240);
  environment.runTimers();
  await environment.flush();
  assert.equal(environment.captures().length, before + 1, 'an unchanged modal adds nothing');

  window.dispatch('click', { target: next });
  dialog.innerText = 'Step 2 of 2: enter the code';
  environment.runTimers();
  await environment.flush();
  const reasons = environment.captures().slice(before).map((capture) => capture.reason);
  assert.deepEqual(reasons, ['modal-click', 'modal-click', 'message-shown']);
  assert.match(environment.captures().at(-1).label, /^Next: Step 2 of 2/);
});

test('an open cookie banner does not stop edits, scrolls and selections on the page from being recorded', () => {
  const environment = createContentEnvironment();
  const { body, document, window } = environment;
  new FakeElement('section', {
    parent: body,
    text: 'In addition to cookies that are strictly necessary, reject optional cookies or manage cookies.',
    rect: { left: 0, top: 635, width: 1280, height: 165 }
  });
  const field = new FakeInputElement('input', { attributes: { 'aria-label': 'First name' }, parent: body });
  environment.notifyMutations();
  environment.runTimers();
  assert.equal(environment.captures().at(-1).reason, 'dialog-opened');
  const before = environment.captures().length;

  window.dispatch('input', { target: field });
  environment.runTimers();
  assert.equal(environment.captures().length, before + 1);
  assert.equal(environment.captures().at(-1).reason, 'field-edited');
  assert.equal(environment.captures().at(-1).label, 'First name edited');

  environment.setNow(20_000);
  window.scrollY = 0;
  document.dispatch('scroll', { target: document });
  window.scrollY = 900;
  document.dispatch('scroll', { target: document });
  environment.runTimers();
  assert.equal(environment.captures().at(-1).reason, 'scrolled');
});

test('records every field of a burst of edits, not only the last one', () => {
  const environment = createContentEnvironment();
  const { body, window } = environment;
  const email = new FakeInputElement('input', { attributes: { 'aria-label': 'Email address' }, parent: body });
  const phone = new FakeInputElement('input', { attributes: { 'aria-label': 'Phone number' }, parent: body });

  window.dispatch('input', { target: email });
  window.dispatch('input', { target: phone });
  environment.runTimers();
  assert.deepEqual(
    environment.captures().map((capture) => capture.label),
    ['Email address edited', 'Phone number edited']
  );
});

test('reads the real field of an event that a shadow root reports as its host', () => {
  const environment = createContentEnvironment();
  const { body, window } = environment;
  const host = new FakeElement('div', { parent: body });
  const inner = new FakeInputElement('input', { attributes: { 'aria-label': 'Email address' }, parent: host });

  window.dispatch('input', { target: host, composedPath: () => [inner, host, body] });
  environment.runTimers();
  assert.equal(environment.captures().at(-1).label, 'Email address edited');
});

test('records a value that changed without any input event once the field is left', () => {
  const environment = createContentEnvironment();
  const { body, window } = environment;
  const email = new FakeInputElement('input', { attributes: { 'aria-label': 'Email address' }, parent: body, value: '' });
  const other = new FakeInputElement('input', { attributes: { 'aria-label': 'Nickname' }, parent: body, value: 'kept' });

  window.dispatch('focusin', { target: email });
  email.value = 'jo@example.test';
  window.dispatch('focusout', { target: email });
  assert.equal(environment.captures().at(-1).label, 'Email address edited');

  // A field that was only focused, or whose edit an input event already reported, is not repeated.
  window.dispatch('focusin', { target: other });
  window.dispatch('focusout', { target: other });
  environment.setNow(5000);
  window.dispatch('focusin', { target: email });
  window.dispatch('input', { target: email });
  window.dispatch('focusout', { target: email });
  environment.runTimers();
  assert.deepEqual(environment.captures().map((capture) => capture.label), ['Email address edited', 'Email address edited']);
});

test('explains in the log why an edit was ignored', () => {
  const environment = createContentEnvironment();
  const { body, window } = environment;
  new FakeElement('div', {
    attributes: { role: 'dialog' },
    parent: body,
    text: 'Confirm',
    rect: { left: 240, top: 120, width: 800, height: 460 }
  });
  const behind = new FakeInputElement('input', { attributes: { 'aria-label': 'Email address' }, parent: body });
  environment.notifyMutations();
  environment.runTimers();

  window.dispatch('input', { target: behind });
  environment.runTimers();
  const traces = environment.sent.filter((message) => message.type === 'EDIT_TRACE');
  assert.equal(traces.length, 1);
  assert.equal(traces[0].decision, 'ignored-behind-dialog');
  assert.equal(traces[0].tag, 'input');
});

test('answers where the marked element is now, so the marker can follow a page that moved', () => {
  const environment = createContentEnvironment();
  const { body, window } = environment;
  const button = new FakeElement('button', { parent: body, text: 'Get a new code', rect: { left: 300, top: 400, width: 120, height: 32 } });

  window.dispatch('click', { target: button });
  const click = environment.captures().at(-1);
  assert.equal(click.highlight.top, 400);
  assert.equal(click.highlightElement, undefined, 'the element itself is never sent');

  button.rect = { left: 300, top: 470, width: 120, height: 32 };
  const moved = environment.dispatchRuntimeMessage({ type: 'GET_ACTION_HIGHLIGHT', actionAt: click.actionAt });
  assert.equal(moved.found, true);
  assert.equal(moved.highlight.top, 470);

  button.rect = { left: 300, top: 5000, width: 120, height: 32 };
  assert.equal(environment.dispatchRuntimeMessage({ type: 'GET_ACTION_HIGHLIGHT', actionAt: click.actionAt }).highlight, null);
  assert.equal(environment.dispatchRuntimeMessage({ type: 'GET_ACTION_HIGHLIGHT', actionAt: 12345 }).found, false);
});

test('asks for a picture when a pointer goes down inside a dialog, not elsewhere', () => {
  const environment = createContentEnvironment();
  const { body, window } = environment;
  const outside = new FakeElement('button', { parent: body, text: 'Outside' });
  const dialog = new FakeElement('div', {
    attributes: { role: 'dialog' },
    parent: body,
    text: 'Confirm',
    rect: { left: 240, top: 120, width: 800, height: 460 }
  });
  const inside = new FakeElement('button', { parent: dialog, text: 'Close' });
  environment.notifyMutations();
  environment.runTimers();

  window.dispatch('pointerdown', { target: outside, isTrusted: true });
  environment.setNow(5000);
  assert.equal(environment.sent.filter((message) => message.type === 'PRE_CLICK_GRAB').length, 0);
  window.dispatch('pointerdown', { target: inside, isTrusted: true });
  assert.equal(environment.sent.filter((message) => message.type === 'PRE_CLICK_GRAB').length, 1);
  window.dispatch('pointerdown', { target: inside, isTrusted: false });
  assert.equal(environment.sent.filter((message) => message.type === 'PRE_CLICK_GRAB').length, 1);
});

test('captures nested and aria-expanded links immediately before navigation', () => {
  const environment = createContentEnvironment();
  const { body, window } = environment;
  const link = new FakeElement('a', {
    attributes: { href: '/registration', 'aria-expanded': 'false' },
    parent: body,
    text: 'Open registration'
  });
  const icon = new FakeElement('span', { parent: link });

  window.dispatch('click', {
    target: icon,
    composedPath: () => [icon, link, body]
  });

  assert.equal(environment.captures().length, 1);
  assert.equal(environment.captures()[0].reason, 'link');
  assert.equal(environment.captures()[0].label, 'Open registration');

  const accessibleLink = new FakeElement('div', {
    attributes: { role: 'link' },
    parent: body,
    text: 'Review account details'
  });
  window.dispatch('click', { target: accessibleLink });
  assert.equal(environment.captures().at(-1).reason, 'link');
  assert.equal(environment.captures().at(-1).label, 'Review account details');

  const newTabLink = new FakeElement('a', {
    attributes: { href: '/privacy', target: '_blank' },
    parent: body,
    text: 'Privacy and security'
  });
  window.dispatch('click', { target: newTabLink });
  assert.equal(environment.captures().at(-1).opensNewTab, true);
});

test('captures logout controls immediately before page unload', () => {
  const environment = createContentEnvironment();
  const logout = new FakeElement('button', {
    parent: environment.body,
    text: 'Sign out'
  });

  environment.window.dispatch('click', { target: logout });

  assert.equal(environment.captures().length, 1);
  assert.equal(environment.captures()[0].reason, 'click');
  assert.equal(environment.captures()[0].label, 'Sign out');
});

test('captures a script-driven link that has no href', async () => {
  const environment = createContentEnvironment();
  const panel = new FakeElement('div', { parent: environment.body, text: 'Enter your security code' });
  const resend = new FakeElement('a', { parent: panel, text: 'Resend security code' });
  const label = new FakeElement('span', { parent: resend, text: 'Resend security code' });

  environment.window.dispatch('click', { target: label });
  environment.window.dispatch('click', { target: panel });
  environment.runTimers();
  await environment.flush();

  assert.deepEqual(
    environment.captures().map(({ reason, label: captured }) => ({ reason, label: captured })),
    [{ reason: 'click', label: 'Resend security code' }]
  );
  assert.equal(
    environment.sent.filter((message) => message.type === 'ACTION_TRACE' && message.decision === 'ignored-not-interactive').length,
    1
  );
});

test('captures an inline message that a click reveals on the same page', async () => {
  const environment = createContentEnvironment({ now: 1000 });
  const resend = new FakeElement('button', { parent: environment.body, text: 'Resend security code' });
  new FakeElement('div', { parent: environment.body, attributes: { role: 'alert' }, text: 'Old banner text' });

  environment.window.dispatch('click', { target: resend });
  // The confirmation is rendered after the click handler's request completes.
  new FakeElement('div', {
    parent: environment.body,
    attributes: { 'aria-live': 'polite' },
    text: 'Security code re-sent to XXX-XXX-3359.'
  });
  environment.setNow(1600);
  environment.runTimers();
  await environment.flush();

  assert.deepEqual(
    environment.captures().map(({ reason, label }) => ({ reason, label })),
    [
      { reason: 'click', label: 'Resend security code' },
      { reason: 'message-shown', label: 'Security code re-sent to XXX-XXX-3359.' }
    ]
  );
});

test('does not report an unchanged message or a message on a new route', async () => {
  const environment = createContentEnvironment({ now: 1000 });
  const button = new FakeElement('button', { parent: environment.body, text: 'Continue' });
  new FakeElement('div', { parent: environment.body, attributes: { role: 'status' }, text: 'Already shown' });

  environment.window.dispatch('click', { target: button });
  environment.window.location.href = 'https://example.test/next';
  new FakeElement('div', { parent: environment.body, attributes: { role: 'alert' }, text: 'Welcome to the next page' });
  environment.runTimers();
  await environment.flush();

  assert.deepEqual(environment.captures().map(({ reason }) => reason), ['click']);
});

test('reports the first trusted user input once per page so a waiting page load is captured', () => {
  const environment = createContentEnvironment({ now: 1000 });
  const field = new FakeElement('input', { parent: environment.body });
  const inputs = () => environment.sent.filter((message) => message.type === 'USER_INPUT_STARTED');

  environment.window.dispatch('pointerdown', { type: 'pointerdown', target: field, isTrusted: false });
  assert.equal(inputs().length, 0);

  environment.window.dispatch('pointerdown', { type: 'pointerdown', target: field, isTrusted: true });
  environment.window.dispatch('keydown', { type: 'keydown', key: 'a', target: field, isTrusted: true });
  assert.deepEqual(inputs().map(({ input, pageUrl }) => [input, pageUrl]), [
    ['pointerdown', environment.window.location.href]
  ]);

  environment.window.location.href = 'https://example.test/next';
  environment.window.dispatch('wheel', { type: 'wheel', target: environment.document, isTrusted: true });
  assert.equal(inputs().length, 2);
  assert.equal(inputs()[1].pageUrl, 'https://example.test/next');
});

test('records each screenful of one continuous scroll, not only where it stops', () => {
  const environment = createContentEnvironment({ now: 1000 });
  const { document, window } = environment;
  const positions = [];
  for (let offset = 100; offset <= 2200; offset += 100) positions.push(offset);
  for (const offset of positions) {
    window.scrollY = offset;
    document.dispatch('scroll', { target: document });
  }
  environment.runTimers();

  const labels = environment.captures().map(({ reason, label }) => `${reason}:${label}`);
  assert.ok(labels.length >= 3, labels.join(' | '));
  assert.ok(labels.every((label) => label.startsWith('scrolled:')), labels.join(' | '));
  assert.equal(labels.at(-1), 'scrolled:end of page');
  assert.equal(new Set(labels).size, labels.length);
});

test('records a click before the action that follows it', async () => {
  const environment = createContentEnvironment({ now: 1000 });
  const submit = new FakeElement('button', { parent: environment.body, text: 'Continue' });
  const option = new FakeElement('button', {
    parent: environment.body,
    attributes: { role: 'switch', 'aria-checked': 'true' },
    text: 'Text (SMS) me'
  });

  environment.window.dispatch('click', { target: submit });
  environment.runTimers();
  await environment.flush();
  environment.setNow(4000);
  environment.window.dispatch('click', { target: option });
  environment.runTimers();
  await environment.flush();

  // The click must not be dated after the toggle, or the document orders the two frames backwards.
  assert.deepEqual(
    environment.captures().map(({ reason, actionAt }) => ({ reason, actionAt })),
    [{ reason: 'click', actionAt: 1000 }, { reason: 'toggle', actionAt: 4000 }]
  );
});

test('preserves action time through delayed capture paths', async () => {
  const clickEnvironment = createContentEnvironment({ now: 1000 });
  const clickTrigger = new FakeElement('button', { parent: clickEnvironment.body, text: 'Continue' });
  clickEnvironment.window.dispatch('click', { target: clickTrigger });
  clickEnvironment.setNow(2000);
  clickEnvironment.runTimers();
  await clickEnvironment.flush();
  clickEnvironment.runTimers();
  await clickEnvironment.flush();
  assert.equal(clickEnvironment.captures().filter((capture) => capture.reason === 'click').length, 1);
  assert.equal(clickEnvironment.captures().some((capture) => capture.reason === 'click-loaded'), false);
  assert.equal(clickEnvironment.captures().find((capture) => capture.reason === 'click').actionAt, 1000);

  const editEnvironment = createContentEnvironment({ now: 3000 });
  editEnvironment.runTimers();
  const field = new FakeInputElement('input', {
    attributes: { 'aria-label': 'Member name', type: 'text' },
    parent: editEnvironment.body,
    value: 'Jobin'
  });
  editEnvironment.window.dispatch('input', { target: field });
  editEnvironment.setNow(4000);
  editEnvironment.runTimers();
  assert.equal(editEnvironment.captures().at(-1).actionAt, 3000);

  const selectionEnvironment = createContentEnvironment({ now: 5000 });
  selectionEnvironment.runTimers();
  selectionEnvironment.window.getSelection = () => ({ toString: () => 'Selected agreement text' });
  selectionEnvironment.document.dispatch('selectionchange', {});
  selectionEnvironment.setNow(6000);
  selectionEnvironment.runTimers();
  assert.equal(selectionEnvironment.captures().at(-1).actionAt, 5000);

  const scrollEnvironment = createContentEnvironment({ now: 7000 });
  scrollEnvironment.runTimers();
  scrollEnvironment.document.dispatch('scroll', { target: scrollEnvironment.document });
  scrollEnvironment.setNow(8000);
  scrollEnvironment.window.scrollY = 900;
  scrollEnvironment.document.dispatch('scroll', { target: scrollEnvironment.document });
  scrollEnvironment.setNow(9000);
  scrollEnvironment.runTimers();
  assert.equal(scrollEnvironment.captures().at(-1).actionAt, 8000);

  const dialogEnvironment = createContentEnvironment({ now: 10000 });
  dialogEnvironment.runTimers();
  dialogEnvironment.setNow(11000);
  new FakeElement('div', {
    attributes: { role: 'dialog' },
    parent: dialogEnvironment.body,
    text: 'Confirm submission',
    rect: { left: 220, top: 120, width: 840, height: 460 }
  });
  dialogEnvironment.notifyMutations();
  dialogEnvironment.setNow(12000);
  dialogEnvironment.runTimers();
  assert.equal(dialogEnvironment.captures().at(-1).actionAt, 11000);
});

test('does not recapture a re-rendered modal but captures a distinct modal', () => {
  const environment = createContentEnvironment();
  const { body } = environment;
  const original = new FakeElement('div', {
    attributes: { role: 'dialog' },
    parent: body,
    text: 'Edit profile',
    rect: { left: 240, top: 150, width: 800, height: 440 }
  });

  environment.notifyMutations();
  environment.runTimers();
  assert.equal(environment.captures().length, 1);

  original.setAttribute('hidden', '');
  const replacement = new FakeElement('div', {
    attributes: { role: 'dialog' },
    parent: body,
    text: 'Edit profile',
    rect: { left: 240, top: 150, width: 800, height: 440 }
  });
  environment.notifyMutations();
  environment.runTimers();
  assert.equal(environment.captures().length, 1);

  replacement.setAttribute('hidden', '');
  new FakeElement('div', {
    attributes: { role: 'dialog', 'aria-label': 'Confirm discard' },
    parent: body,
    text: 'Discard changes?',
    rect: { left: 240, top: 150, width: 800, height: 440 }
  });
  environment.notifyMutations();
  environment.runTimers();
  assert.equal(environment.captures().length, 2);
  assert.equal(environment.captures().at(-1).label, 'Confirm discard');
});

test('captures scrolling only inside a large scrollable modal', () => {
  const environment = createContentEnvironment();
  const { body, document, window } = environment;
  const dialog = new FakeElement('div', {
    attributes: { role: 'dialog' },
    parent: body,
    text: 'Privacy policy',
    rect: { left: 180, top: 80, width: 920, height: 640 }
  });
  dialog.clientHeight = 600;
  dialog.scrollHeight = 1600;
  dialog.style.overflowY = 'auto';

  environment.notifyMutations();
  environment.runTimers();
  assert.equal(environment.captures().at(-1).reason, 'dialog-opened');
  assert.equal(environment.captures().at(-1).modal.compact, false);

  window.scrollY = 900;
  document.dispatch('scroll', { target: document });
  document.dispatch('scroll', { target: dialog });
  dialog.scrollTop = 500;
  document.dispatch('scroll', { target: dialog });
  environment.runTimers();

  assert.equal(environment.captures().length, 2);
  const capture = environment.captures().at(-1);
  assert.equal(capture.reason, 'modal-scrolled');
  assert.equal(capture.label, 'Privacy policy 50% down');
  assert.equal(capture.modal.compact, false);
});

test('does not capture scrolls from an ordinary modal with a scrollbar', () => {
  const environment = createContentEnvironment();
  const { body, document } = environment;
  const dialog = new FakeElement('div', {
    attributes: { role: 'dialog' },
    parent: body,
    text: 'Standard terms',
    rect: { left: 280, top: 160, width: 720, height: 480 }
  });
  dialog.clientHeight = 440;
  dialog.scrollHeight = 1600;
  dialog.scrollTop = 700;
  dialog.style.overflowY = 'auto';

  environment.notifyMutations();
  environment.runTimers();
  assert.equal(environment.captures().at(-1).modal.compact, false);

  document.dispatch('scroll', { target: dialog });
  environment.runTimers();
  assert.equal(environment.captures().length, 1);
});

test('drops a pending page-scroll capture when a modal opens', () => {
  const environment = createContentEnvironment();
  const { body, document, window } = environment;

  document.dispatch('scroll', { target: document });
  window.scrollY = 900;
  document.dispatch('scroll', { target: document });

  new FakeElement('div', {
    attributes: { role: 'dialog' },
    parent: body,
    text: 'Confirm changes',
    rect: { left: 260, top: 150, width: 700, height: 360 }
  });
  environment.notifyMutations();
  environment.runTimers();

  assert.deepEqual(environment.captures().map((capture) => capture.reason), ['dialog-opened']);
});

test('handles recorder output hotkeys', () => {
  const environment = createContentEnvironment();
  const keyboardEvent = (key, { altKey = false, ctrlKey = true, shiftKey = false } = {}) => ({
    key,
    ctrlKey,
    altKey,
    shiftKey,
    metaKey: false,
    repeat: false,
    prevented: false,
    stopped: false,
    preventDefault() {
      this.prevented = true;
    },
    stopPropagation() {
      this.stopped = true;
    }
  });

  const save = keyboardEvent('s', { ctrlKey: true, shiftKey: true });
  environment.window.dispatch('keydown', save);
  assert.equal(save.prevented, true);
  assert.equal(save.stopped, true);
  assert.equal(environment.sent.at(-1).type, 'OPEN_OUTPUT_DIALOG');
  assert.equal(environment.sent.at(-1).mode, 'checkpoint');

  const finalSave = keyboardEvent('s');
  environment.window.dispatch('keydown', finalSave);
  assert.equal(finalSave.prevented, true);
  assert.equal(finalSave.stopped, true);
  assert.equal(environment.sent.at(-1).type, 'OPEN_OUTPUT_DIALOG');
  assert.equal(environment.sent.at(-1).mode, 'final');
  assert.equal(environment.sent.at(-1).reveal, undefined);

  const locationSave = keyboardEvent('s', { altKey: true });
  environment.window.dispatch('keydown', locationSave);
  assert.equal(locationSave.prevented, true);
  assert.equal(locationSave.stopped, true);
  assert.equal(environment.sent.at(-1).type, 'OPEN_OUTPUT_DIALOG');
  assert.equal(environment.sent.at(-1).mode, 'final');

  const oldFinalSave = keyboardEvent('s', { altKey: true, ctrlKey: false });
  const messagesBeforeOldShortcut = environment.sent.length;
  environment.window.dispatch('keydown', oldFinalSave);
  assert.equal(oldFinalSave.prevented, false);
  assert.equal(oldFinalSave.stopped, false);
  assert.equal(environment.sent.length, messagesBeforeOldShortcut);
});

test('waits for static text changes after an in-page action link', async () => {
  const environment = createContentEnvironment({ now: 1000 });
  const resend = new FakeElement('a', {
    attributes: { href: '#' },
    parent: environment.body,
    text: 'Resend security code'
  });

  environment.window.dispatch('click', { target: resend });
  assert.equal(environment.captures().length, 0);

  new FakeElement('div', {
    parent: environment.body,
    text: 'A new security code was sent. Please use the most recent code.'
  });
  environment.notifyMutations();
  environment.runTimers();
  await environment.flush();
  environment.runTimers();
  await environment.flush();

  assert.equal(environment.captures().length, 1);
  assert.equal(environment.captures()[0].reason, 'link-action');
  assert.equal(environment.captures()[0].label, 'Resend security code');
  assert.equal(environment.captures()[0].actionAt, 1000);
});

test('labels each native and ARIA toggle with its current state', () => {
  const environment = createContentEnvironment({ now: 1000 });
  const firstChoice = new FakeInputElement('input', {
    attributes: { 'aria-label': 'Email verification', type: 'radio' },
    parent: environment.body
  });
  const secondChoice = new FakeInputElement('input', {
    attributes: { 'aria-label': 'Text verification', type: 'radio' },
    parent: environment.body
  });
  firstChoice.type = 'radio';
  secondChoice.type = 'radio';

  firstChoice.checked = true;
  environment.window.dispatch('change', { target: firstChoice });
  environment.setNow(1100);
  firstChoice.checked = false;
  secondChoice.checked = true;
  environment.window.dispatch('change', { target: secondChoice });

  const paperless = new FakeElement('div', {
    attributes: { 'aria-checked': 'false', 'aria-label': 'Paperless delivery', role: 'checkbox' },
    parent: environment.body
  });
  environment.setNow(1200);
  environment.window.dispatch('click', { target: paperless });
  paperless.setAttribute('aria-checked', 'true');
  environment.runTimers();

  assert.deepEqual(
    environment.captures().map(({ reason, label }) => ({ reason, label })),
    [
      { reason: 'toggle', label: 'Email verification = checked' },
      { reason: 'toggle', label: 'Text verification = checked' },
      { reason: 'toggle', label: 'Paperless delivery = checked' }
    ]
  );
});