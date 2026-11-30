// Test harness: loads the extension's classic scripts into a Node `vm`
// context with a fake `self` and `chrome`, the way Chrome loads them into a
// service worker or content script. Each lib file attaches its API to
// `self.Nota*`, so tests call it through `ctx.self`.
//
// Values created inside the context have that context's prototypes, so
// `assert.deepStrictEqual` against a plain object fails. Pass them through
// `plain()` first.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const EXTENSION_ROOT = path.resolve(__dirname, '..', '..');

function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// Records listeners so tests can fire Chrome events by hand.
function createEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(fn) {
      listeners.push(fn);
    },
    removeListener(fn) {
      const i = listeners.indexOf(fn);
      if (i !== -1) listeners.splice(i, 1);
    },
    hasListener(fn) {
      return listeners.includes(fn);
    },
  };
}

// In-memory chrome.storage area (promise style, as the extension uses it).
// Values are deep-copied on the way in and out, like real storage.
function createStorageArea() {
  const data = {};
  const copy = (v) => (v === undefined ? undefined : structuredClone(v));
  return {
    data,
    async get(keys) {
      if (keys == null) return copy(data);
      if (typeof keys === 'string') keys = [keys];
      const out = {};
      if (Array.isArray(keys)) {
        for (const k of keys) if (k in data) out[k] = copy(data[k]);
      } else {
        for (const [k, def] of Object.entries(keys)) out[k] = k in data ? copy(data[k]) : def;
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) data[k] = copy(v);
    },
    async remove(keys) {
      for (const k of [].concat(keys)) delete data[k];
    },
    async clear() {
      for (const k of Object.keys(data)) delete data[k];
    },
    async getBytesInUse() {
      return Buffer.byteLength(JSON.stringify(data));
    },
  };
}

function createFakeChrome() {
  const calls = {
    sendMessage: [],
    tabsSendMessage: [],
    alarmsCreate: [],
    openPopup: 0,
    contextMenusCreate: [],
  };

  const runtime = {
    lastError: undefined,
    onMessage: createEvent(),
    onInstalled: createEvent(),
    onStartup: createEvent(),
    sendMessage(message, callback) {
      calls.sendMessage.push(message);
      if (callback) callback(undefined);
    },
  };

  // Tests set this to decide how a tab answers chrome.tabs.sendMessage:
  // a function (tabId, message) => response, or { lastError: '...' } to
  // simulate a page without the content script.
  const tabs = {
    responder: null,
    sendMessage(tabId, message, callback) {
      calls.tabsSendMessage.push({ tabId, message });
      if (!callback) return;
      const r = tabs.responder;
      if (r && r.lastError) {
        runtime.lastError = { message: r.lastError };
        try {
          callback(undefined);
        } finally {
          runtime.lastError = undefined;
        }
        return;
      }
      callback(typeof r === 'function' ? r(tabId, message) : undefined);
    },
  };

  const chrome = {
    runtime,
    tabs,
    storage: {
      local: createStorageArea(),
      sync: Object.assign(createStorageArea(), { QUOTA_BYTES: 102400, QUOTA_BYTES_PER_ITEM: 8192 }),
      onChanged: createEvent(),
    },
    alarms: {
      onAlarm: createEvent(),
      create(name, info) {
        calls.alarmsCreate.push({ name, info });
      },
    },
    action: {
      openPopupError: null,
      async openPopup() {
        calls.openPopup++;
        if (chrome.action.openPopupError) throw chrome.action.openPopupError;
      },
    },
    commands: { onCommand: createEvent() },
    contextMenus: {
      onClicked: createEvent(),
      create(props) {
        calls.contextMenusCreate.push(props);
      },
    },
    identity: {
      getAuthToken(_opts, cb) {
        cb(undefined);
      },
      removeCachedAuthToken(_opts, cb) {
        if (cb) cb();
      },
    },
  };

  return { chrome, calls };
}

// Creates a fresh context and runs the given scripts (paths relative to the
// extension root) in order. `importScripts` inside a script loads files the
// same way, unless `importScripts: false` is passed (then it is a no-op and
// the test supplies any `self.Nota*` stubs through `globals`).
function loadScripts(files, { globals = {}, importScripts = true } = {}) {
  const { chrome, calls } = createFakeChrome();
  const warnings = [];

  const sandbox = {
    chrome,
    console: {
      log: () => {},
      info: () => {},
      warn: (...args) => warnings.push(args),
      error: (...args) => warnings.push(args),
    },
    setTimeout,
    clearTimeout,
    crypto: webcrypto, // not a global in Node 18 CommonJS
    TextEncoder,
    TextDecoder,
    Blob,
    Response,
    CompressionStream,
    DecompressionStream,
    atob,
    btoa,
    URL,
    structuredClone,
    fetch: async () => {
      throw new Error('fetch is not available in tests; stub it through globals');
    },
    ...globals,
  };
  const context = vm.createContext(sandbox);
  vm.runInContext('globalThis.self = globalThis;', context);

  const run = (file) => {
    const full = path.join(EXTENSION_ROOT, file);
    vm.runInContext(fs.readFileSync(full, 'utf8'), context, { filename: full });
  };
  context.importScripts = importScripts ? (...names) => names.forEach(run) : () => {};

  files.forEach(run);
  return { self: context, chrome, calls, warnings };
}

// Waits for pending promise callbacks (and one macrotask) to settle.
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

module.exports = { loadScripts, createFakeChrome, plain, flush, EXTENSION_ROOT };
