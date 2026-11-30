// jsdom harness for the content script: loads lib/storage.js, lib/translate.js
// and content/content.js into a jsdom window (the same order as
// content_scripts in manifest.json), with the fake `chrome` from harness.js
// and stubs for Chrome's on-device LanguageDetector and Translator.
//
// jsdom has no layout engine, so a few things are faked:
// - Range.prototype.getBoundingClientRect returns `selectionRect` (all zeros
//   unless a test sets it, like a real zero-size selection box);
// - the viewport is 1024×768, including document.documentElement.clientWidth.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const { createFakeChrome, EXTENSION_ROOT } = require('./harness');

const CONTENT_SCRIPTS = ['lib/storage.js', 'lib/translate.js', 'content/content.js'];
const ZERO_RECT = { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };

// Fake on-device translation. `detections` is what LanguageDetector.detect()
// returns; translations come back as "[src→tgt] text" so tests can tell them
// apart from the original.
function createTranslationStubs({ detections = [{ detectedLanguage: 'sv', confidence: 0.95 }] } = {}) {
  const calls = { detectorCreate: 0, detect: [], availability: [], translatorCreate: [], translate: [] };
  const LanguageDetector = {
    async create() {
      calls.detectorCreate++;
      return {
        async detect(text) {
          calls.detect.push(text);
          return detections;
        },
      };
    },
  };
  const Translator = {
    async availability(opts) {
      calls.availability.push(opts);
      return 'available';
    },
    async create({ sourceLanguage, targetLanguage }) {
      calls.translatorCreate.push({ sourceLanguage, targetLanguage });
      return {
        async translate(text) {
          calls.translate.push(text);
          return `[${sourceLanguage}→${targetLanguage}] ${text}`;
        },
      };
    },
  };
  return { LanguageDetector, Translator, calls };
}

// Loads the content script into a fresh page. Options:
// - html: the page body;
// - settings / notes: seeded into chrome.storage.local before the scripts run;
// - translation: false to leave the Translator APIs out (unsupported browser),
//   or options for createTranslationStubs.
// Call `close()` when done, so pending timers (toasts) don't keep Node alive.
async function loadContentScript({ html = '<p id="text">Hej världen, hur mår du?</p>', settings, notes, translation = {} } = {}) {
  const jsdomErrors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (err) => jsdomErrors.push(err));

  const dom = new JSDOM(`<!DOCTYPE html><html><head><title>Test page</title></head><body>${html}</body></html>`, {
    url: 'https://example.com/article',
    runScripts: 'outside-only',
    pretendToBeVisual: true, // provides requestAnimationFrame
    virtualConsole,
  });
  const { window } = dom;
  const { document } = window;

  const { chrome, calls } = createFakeChrome();
  if (settings) chrome.storage.local.data.nota_settings = structuredClone(settings);
  if (notes) chrome.storage.local.data.nota_notes_v1 = structuredClone(notes);
  window.chrome = chrome;

  const stubs = translation === false ? null : createTranslationStubs(translation);
  if (stubs) {
    window.LanguageDetector = stubs.LanguageDetector;
    window.Translator = stubs.Translator;
  }

  const env = { selectionRect: ZERO_RECT };
  window.Range.prototype.getBoundingClientRect = () => env.selectionRect;
  Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, get: () => window.innerWidth });

  for (const file of CONTENT_SCRIPTS) {
    window.eval(fs.readFileSync(path.join(EXTENSION_ROOT, file), 'utf8'));
  }
  await settle(); // content.js loads settings asynchronously at startup

  const shadow = document.getElementById('nota-host-root').shadowRoot;
  const $ = (selector) => shadow.querySelector(selector);

  return {
    window,
    document,
    chrome,
    calls,
    translation: stubs && stubs.calls,
    jsdomErrors,
    env,
    shadow,
    $,
    card: $('.nota-card'),
    button: $('.nota-btn'),
    toast: $('.nota-toast'),

    // Selects `text` inside the element matching `selector` (the first match).
    // `rect` is what the selection's getBoundingClientRect returns.
    select(text, { selector = '#text', rect = ZERO_RECT } = {}) {
      const el = document.querySelector(selector);
      const node = el.firstChild;
      const start = node.textContent.indexOf(text);
      if (start === -1) throw new Error(`"${text}" is not in ${selector}`);
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + text.length);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      env.selectionRect = rect;
    },

    // Calls the content script's chrome.runtime.onMessage listener directly.
    // Returns what the listener returned and what it passed to sendResponse.
    sendMessage(message) {
      const responses = [];
      const returned = chrome.runtime.onMessage.listeners.map((fn) =>
        fn(message, { id: 'test-extension' }, (r) => responses.push(r))
      );
      return { returned, responses };
    },

    note: () => $('#nota-note-input'),
    visible: (el) => el.classList.contains('visible'),
    storedNotes: () => chrome.storage.local.data.nota_notes_v1 || [],

    close() {
      window.close();
    },
  };
}

// Lets pending promise chains and zero-delay timers (the mouseup handler's
// setTimeout, requestAnimationFrame) run.
function settle(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { loadContentScript, createTranslationStubs, settle };
