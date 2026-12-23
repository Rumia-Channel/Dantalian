// narou.rs settings UI: browser EPUB conversion is a server-side setting.
//
//   node --test worker/tests/narou_manage_unit.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../../static/js/narou-manage.js', import.meta.url), 'utf8');

function makeElement(id) {
  return {
    id, className: '', textContent: '', value: '', checked: false, disabled: false, hidden: false, href: '', target: '', rel: '',
    listeners: new Map(),
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(listener);
    },
    reportValidity() { return true; },
    append() {},
  };
}
function trigger(element, type) {
  for (const listener of element.listeners.get(type) || []) listener({ preventDefault() {}, target: element });
}
async function flush() {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve));
}
function createPage(serverSettings, options = {}) {
  const requests = [];
  const elements = new Map();
  for (const id of ['narou-settings', 'narou-url', 'narou-open', 'narou-favorites', 'narou-browser-epub', 'narou-tags', 'narou-result', 'narou-check']) {
    elements.set(id, makeElement(id));
  }
  const container = elements.get('narou-settings');
  const form = makeElement('form');
  const submitButton = makeElement('submit');
  const controls = [elements.get('narou-url'), elements.get('narou-favorites'), elements.get('narou-browser-epub'), elements.get('narou-tags'), submitButton, elements.get('narou-check')];
  form.elements = controls;
  container.hasForm = false;
  container.querySelector = (selector) => selector === 'form' && container.hasForm ? form : null;
  container._html = '';
  Object.defineProperty(container, 'innerHTML', {
    get() { return this._html; },
    set(value) {
      this._html = value;
      this.hasForm = value.includes('<form');
      const checked = (id) => new RegExp('<input id="' + id + '"[^>]*\\bchecked\\b').test(value);
      elements.get('narou-favorites').checked = checked('narou-favorites');
      elements.get('narou-browser-epub').checked = checked('narou-browser-epub');
      elements.get('narou-result').textContent = '';
    },
  });
  const document = {
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => makeElement(tag),
  };
  const sandbox = {
    console, JSON, Promise, Set, Array, Object, String, Number, Date, Error, RegExp,
    document,
    escapeAttr: (value) => String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    escapeHtml: (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    fetch: async (url, init = {}) => {
      const method = init.method || 'GET';
      const body = init.body === undefined ? undefined : JSON.parse(init.body);
      requests.push({ url: String(url), method, body });
      if (String(url) !== '/api/settings') throw new Error('unexpected request: ' + url);
      if (method === 'PUT' && options.failPut) {
        return { ok: false, status: 500, json: async () => ({ error: 'server unavailable' }) };
      }
      if (method === 'PUT') {
        const delay = options.putDelayMs || 0;
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        Object.assign(serverSettings, body);
      }
      return { ok: true, status: 200, json: async () => ({ ...serverSettings }) };
    },
    narouClient: {
      loadCatalogue: async () => ({ state: 'ready', tags: [], items: [] }),
      openUrl: () => '',
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'narou-manage.js' });
  return { window: sandbox, container, form, elements, requests };
}
function serverSettings(overrides = {}) {
  return {
    'narou.url': 'https://narou.example.test',
    'narou.tags': '[]',
    'narou.use_favorites': 'true',
    'narou.browser_epub': 'false',
    ...overrides,
  };
}

test('browser EPUB checkbox is restored from the server setting, not browser storage', async () => {
  const server = serverSettings({ 'narou.browser_epub': 'true' });
  const first = createPage(server);
  await first.window.renderNarouSettings();
  assert.equal(first.elements.get('narou-browser-epub').checked, true);
  assert.deepEqual(first.requests, [{ url: '/api/settings', method: 'GET', body: undefined }]);
  assert.doesNotMatch(source, /localStorage|sessionStorage|indexedDB/);
});

test('toggling browser EPUB saves only that setting to the server and a fresh browser sees it', async () => {
  const server = serverSettings({ 'narou.browser_epub': 'true' });
  const first = createPage(server);
  await first.window.renderNarouSettings();
  const checkbox = first.elements.get('narou-browser-epub');
  checkbox.checked = false;
  trigger(checkbox, 'change');
  await flush();
  assert.deepEqual(first.requests.at(-1), { url: '/api/settings', method: 'PUT', body: { 'narou.browser_epub': 'false' } });
  assert.equal(server['narou.browser_epub'], 'false');
  assert.equal(checkbox.disabled, false);
  assert.match(first.elements.get('narou-result').textContent, /サーバーに保存しました/);

  const second = createPage(server);
  await second.window.renderNarouSettings();
  const reloaded = second.elements.get('narou-browser-epub');
  assert.equal(reloaded.checked, false);
  assert.doesNotMatch(second.container.innerHTML, /<input id="narou-browser-epub"[^>]*\bchecked\b/);

  reloaded.checked = true;
  trigger(reloaded, 'change');
  await flush();
  assert.equal(server['narou.browser_epub'], 'true');
  assert.equal(reloaded.checked, true);
});

test('failed browser EPUB save reverts the checkbox and reports the server error', async () => {
  const server = serverSettings({ 'narou.browser_epub': 'true' });
  const page = createPage(server, { failPut: true });
  await page.window.renderNarouSettings();
  const checkbox = page.elements.get('narou-browser-epub');
  checkbox.checked = false;
  trigger(checkbox, 'change');
  await flush();
  assert.equal(server['narou.browser_epub'], 'true');
  assert.equal(checkbox.checked, true, 'UI rolls back to the saved server value');
  assert.equal(checkbox.disabled, false);
  assert.match(page.elements.get('narou-result').textContent, /保存できませんでした: server unavailable/);
});

test('saving the narou settings form persists URL, tags, favorites and browser EPUB together', async () => {
  const server = serverSettings();
  const page = createPage(server);
  await page.window.renderNarouSettings();
  page.elements.get('narou-url').value = 'https://narou.example.test/';
  page.elements.get('narou-favorites').checked = false;
  page.elements.get('narou-browser-epub').checked = true;
  page.elements.get('narou-tags').value = 'sf ファンタジー\n恋愛\n\nsf ファンタジー';
  trigger(page.form, 'submit');
  await flush();
  const save = page.requests.find((request) => request.method === 'PUT');
  assert.deepEqual(save.body, {
    'narou.url': 'https://narou.example.test/',
    'narou.tags': JSON.stringify(['sf ファンタジー', '恋愛']),
    'narou.use_favorites': 'false',
    'narou.browser_epub': 'true',
  });
  assert.equal(server['narou.browser_epub'], 'true');
  assert.equal(page.elements.get('narou-browser-epub').disabled, false);
});
