'use strict';

// content/content.js in a jsdom page: the floating button, the note card, and
// the two ways the background opens it (right-click menu and the keyboard
// shortcut). See tests/helpers/dom.js for what jsdom fakes.

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadContentScript, settle } = require('./helpers/dom');
const { plain } = require('./helpers/harness');

const SELECTION_RECT = { top: 100, left: 50, right: 150, bottom: 120, width: 100, height: 20, x: 50, y: 100 };

let page;
afterEach(() => {
  if (page) {
    assert.deepEqual(page.jsdomErrors.map(String), [], 'jsdom reported errors');
    page.close();
  }
  page = null;
});

async function load(options) {
  page = await loadContentScript(options);
  return page;
}

function existingNote(text, note, id = 'existing-1') {
  const t = '2026-01-01T00:00:00.000Z';
  return { id, text, note, pageTitle: '', pageUrl: '', grammar: null, deletedAt: null, createdAt: t, updatedAt: t };
}

// Opens the card on `text` through the right-click menu message and waits for
// the auto-translation to finish.
async function openCard(p, text) {
  p.sendMessage({ type: 'NOTA_OPEN_EDITOR', text });
  await settle();
}

function keydown(target, init) {
  target.dispatchEvent(new target.ownerDocument.defaultView.KeyboardEvent('keydown', { bubbles: true, ...init }));
}

describe('content script: injection', () => {
  it('adds one shadow-DOM host with a hidden button and card', async () => {
    const p = await load();
    assert.equal(p.document.querySelectorAll('#nota-host-root').length, 1);
    assert.ok(p.card && p.button && p.toast);
    assert.equal(p.visible(p.card), false);
    assert.equal(p.visible(p.button), false);
    // The card's elements are only reachable through the shadow root.
    assert.equal(p.document.querySelector('#nota-note-input'), null);
  });

  it('registers one chrome.runtime.onMessage listener', async () => {
    const p = await load();
    assert.equal(p.chrome.runtime.onMessage.listeners.length, 1);
  });
});

describe('content script: NOTA_OPEN_EDITOR_FROM_SELECTION (keyboard shortcut)', () => {
  it('opens the card on the selected text and replies { opened: true }', async () => {
    const p = await load();
    p.select('Hej världen', { rect: SELECTION_RECT });
    const { responses } = p.sendMessage({ type: 'NOTA_OPEN_EDITOR_FROM_SELECTION' });
    await settle();

    assert.deepEqual(plain(responses), [{ opened: true }]);
    assert.equal(p.visible(p.card), true);
    assert.equal(p.$('#nota-selected-text').textContent, 'Hej världen');
    // Placed just above the selection.
    assert.equal(p.card.style.top, '92px');
    assert.equal(p.card.style.left, '50px');
  });

  it('replies { opened: false } and keeps the card hidden when nothing is selected', async () => {
    const p = await load();
    const { responses } = p.sendMessage({ type: 'NOTA_OPEN_EDITOR_FROM_SELECTION' });
    await settle();
    assert.deepEqual(plain(responses), [{ opened: false }]);
    assert.equal(p.visible(p.card), false);
  });

  it('replies { opened: false } when the selection is only whitespace', async () => {
    const p = await load({ html: '<p id="text">a    b</p>' });
    p.select('    ', { rect: SELECTION_RECT });
    const { responses } = p.sendMessage({ type: 'NOTA_OPEN_EDITOR_FROM_SELECTION' });
    assert.deepEqual(plain(responses), [{ opened: false }]);
    assert.equal(p.visible(p.card), false);
  });

  it('replies { opened: false } when the selection is over 500 characters', async () => {
    const long = 'ord '.repeat(130).trim(); // 519 characters
    const p = await load({ html: `<p id="text">${long}</p>` });
    p.select(long, { rect: SELECTION_RECT });
    const { responses } = p.sendMessage({ type: 'NOTA_OPEN_EDITOR_FROM_SELECTION' });
    await settle();
    assert.deepEqual(plain(responses), [{ opened: false }]);
    assert.equal(p.visible(p.card), false);
  });

  it('accepts a selection of exactly 500 characters', async () => {
    const text = 'x'.repeat(500);
    const p = await load({ html: `<p id="text">${text}</p>` });
    p.select(text, { rect: SELECTION_RECT });
    const { responses } = p.sendMessage({ type: 'NOTA_OPEN_EDITOR_FROM_SELECTION' });
    await settle();
    assert.deepEqual(plain(responses), [{ opened: true }]);
  });

  it('falls back to the centre of the screen when the selection has a zero-size box', async () => {
    const p = await load();
    p.select('Hej världen'); // getBoundingClientRect returns all zeros
    const { responses } = p.sendMessage({ type: 'NOTA_OPEN_EDITOR_FROM_SELECTION' });
    await settle();

    assert.deepEqual(plain(responses), [{ opened: true }]);
    // Viewport 1024×768: rect top = 768/2 − 100 = 284 (card 8px above), left = 1024/2 − 140 = 372.
    assert.equal(p.card.style.top, '276px');
    assert.equal(p.card.style.left, '372px');
  });
});

describe('content script: NOTA_OPEN_EDITOR (right-click menu)', () => {
  it('opens the card with the text from the message and sends no reply', async () => {
    const p = await load();
    const { returned, responses } = p.sendMessage({ type: 'NOTA_OPEN_EDITOR', text: '  hur mår du  ' });
    await settle();

    assert.deepEqual(responses, []);
    assert.deepEqual(returned, [undefined]); // not `true`: no async sendResponse
    assert.equal(p.visible(p.card), true);
    assert.equal(p.$('#nota-selected-text').textContent, 'hur mår du');
  });

  it('positions the card at the selection when the selection matches the text', async () => {
    const p = await load();
    p.select('hur mår du', { rect: SELECTION_RECT });
    await openCard(p, 'hur mår du');
    assert.equal(p.card.style.top, '92px');
    assert.equal(p.card.style.left, '50px');
  });

  it('uses the centre of the screen when the selection is different text', async () => {
    const p = await load();
    p.select('Hej', { rect: SELECTION_RECT });
    await openCard(p, 'hur mår du');
    assert.equal(p.card.style.top, '276px');
    assert.equal(p.card.style.left, '372px');
  });

  it('keeps the card inside the viewport when the selection is near the right edge', async () => {
    const p = await load();
    p.select('Hej världen', { rect: { ...SELECTION_RECT, left: 900, right: 1000 } });
    await openCard(p, 'Hej världen');
    assert.equal(p.card.style.left, `${1024 - 296}px`);
  });

  it('ignores a message with empty text', async () => {
    const p = await load();
    await openCard(p, '   ');
    assert.equal(p.visible(p.card), false);
  });

  it('ignores unrelated and empty messages', async () => {
    const p = await load();
    const { returned, responses } = p.sendMessage({ type: 'NOTA_SOMETHING_ELSE' });
    assert.deepEqual(responses, []);
    assert.deepEqual(returned, [undefined]);
    assert.deepEqual(p.sendMessage(undefined).returned, [undefined]);
    assert.equal(p.visible(p.card), false);
  });
});

describe('content script: floating + button', () => {
  it('appears above the selection when text is selected with the mouse', async () => {
    const p = await load();
    p.select('Hej världen', { rect: SELECTION_RECT });
    p.document.getElementById('text').dispatchEvent(new p.window.MouseEvent('mouseup', { bubbles: true }));
    await settle();

    assert.equal(p.visible(p.button), true);
    assert.equal(p.button.style.left, '134px'); // right − 16
    assert.equal(p.button.style.top, '60px'); // top − 40
    assert.equal(p.visible(p.card), false);
  });

  it('does not appear when the mouseup leaves no selection', async () => {
    const p = await load();
    p.document.body.dispatchEvent(new p.window.MouseEvent('mouseup', { bubbles: true }));
    await settle();
    assert.equal(p.visible(p.button), false);
  });

  it('does not appear for a selection over 500 characters', async () => {
    const long = 'y'.repeat(501);
    const p = await load({ html: `<p id="text">${long}</p>` });
    p.select(long, { rect: SELECTION_RECT });
    p.document.body.dispatchEvent(new p.window.MouseEvent('mouseup', { bubbles: true }));
    await settle();
    assert.equal(p.visible(p.button), false);
  });

  it('hides when the mouse is pressed elsewhere on the page', async () => {
    const p = await load();
    p.select('Hej världen', { rect: SELECTION_RECT });
    p.document.body.dispatchEvent(new p.window.MouseEvent('mouseup', { bubbles: true }));
    await settle();
    assert.equal(p.visible(p.button), true);

    p.document.body.dispatchEvent(new p.window.MouseEvent('mousedown', { bubbles: true }));
    assert.equal(p.visible(p.button), false);
  });

  it('opens the card on the selected text when clicked', async () => {
    const p = await load();
    p.select('Hej världen', { rect: SELECTION_RECT });
    p.document.body.dispatchEvent(new p.window.MouseEvent('mouseup', { bubbles: true }));
    await settle();

    p.button.click();
    await settle();
    assert.equal(p.visible(p.card), true);
    assert.equal(p.visible(p.button), false);
    assert.equal(p.$('#nota-selected-text').textContent, 'Hej världen');
    assert.equal(p.card.style.top, '92px');
  });

  it('keeps the card open when the mouse is pressed inside it', async () => {
    const p = await load();
    await openCard(p, 'Hej');
    p.note().dispatchEvent(new p.window.MouseEvent('mousedown', { bubbles: true, composed: true }));
    assert.equal(p.visible(p.card), true);
  });

  it('closes the card when the mouse is pressed outside it', async () => {
    const p = await load();
    await openCard(p, 'Hej');
    p.document.body.dispatchEvent(new p.window.MouseEvent('mousedown', { bubbles: true }));
    assert.equal(p.visible(p.card), false);
  });
});

describe('content script: saving', () => {
  it('stores a new note with its page details and shows "Saved!"', async () => {
    const p = await load();
    await openCard(p, 'Hej världen');
    p.note().value = '  hello world  ';
    p.$('#nota-save-btn').click();
    await settle();

    const notes = p.storedNotes();
    assert.equal(notes.length, 1);
    assert.equal(notes[0].text, 'Hej världen');
    assert.equal(notes[0].note, 'hello world');
    assert.equal(notes[0].pageTitle, 'Test page');
    assert.equal(notes[0].pageUrl, 'https://example.com/article');
    assert.equal(notes[0].deletedAt, null);

    assert.equal(p.visible(p.card), false);
    assert.equal(p.visible(p.toast), true);
    assert.equal(p.toast.textContent, 'Saved!');
    assert.ok(p.calls.sendMessage.some((m) => m.type === 'NOTA_NOTES_CHANGED'));
  });

  it('shows the conflict view instead of saving when a note for the text exists', async () => {
    const p = await load({ notes: [existingNote('hej  VÄRLDEN', 'old meaning')] });
    await openCard(p, 'Hej världen');
    p.note().value = 'new meaning';
    p.$('#nota-save-btn').click();
    await settle();

    assert.equal(p.visible(p.card), true);
    assert.equal(p.$('#nota-edit-view').hidden, true);
    assert.equal(p.$('#nota-conflict-view').hidden, false);
    assert.equal(p.$('#nota-conflict-text').textContent, 'hej  VÄRLDEN');
    assert.equal(p.$('#nota-conflict-existing').textContent, 'old meaning');
    assert.equal(p.storedNotes().length, 1);
    assert.equal(p.storedNotes()[0].note, 'old meaning');
  });

  it('says so in the conflict view when the existing note is empty', async () => {
    const p = await load({ notes: [existingNote('Hej', '')] });
    await openCard(p, 'Hej');
    p.$('#nota-save-btn').click();
    await settle();
    assert.equal(p.$('#nota-conflict-existing').textContent, '(no note saved)');
  });

  it('does not treat a deleted note as a duplicate', async () => {
    const tombstone = { ...existingNote('Hej', 'gone'), deletedAt: '2026-01-02T00:00:00.000Z' };
    const p = await load({ notes: [tombstone] });
    await openCard(p, 'Hej');
    p.$('#nota-save-btn').click();
    await settle();

    assert.equal(p.visible(p.card), false);
    const notes = p.storedNotes();
    assert.equal(notes.length, 2); // the new note, and the tombstone kept for sync
    assert.ok(notes.some((n) => n.id === tombstone.id && n.deletedAt));
  });

  it('"Add as a new, separate entry" keeps the existing note and adds another', async () => {
    const p = await load({ notes: [existingNote('Hej', 'old meaning')] });
    await openCard(p, 'Hej');
    p.note().value = 'new meaning';
    p.$('#nota-save-btn').click();
    await settle();
    p.$('#nota-conflict-addnew-btn').click();
    await settle();

    const notes = p.storedNotes();
    assert.equal(notes.length, 2);
    assert.deepEqual(notes.map((n) => n.note).sort(), ['new meaning', 'old meaning']);
    assert.equal(p.visible(p.card), false);
    assert.equal(p.toast.textContent, 'Saved!');
  });

  it('"Override existing note" updates the existing note in place', async () => {
    const p = await load({ notes: [existingNote('Hej', 'old meaning')] });
    await openCard(p, 'Hej');
    p.note().value = 'new meaning';
    p.$('#nota-save-btn').click();
    await settle();
    p.$('#nota-conflict-override-btn').click();
    await settle();

    const notes = p.storedNotes();
    assert.equal(notes.length, 1);
    assert.equal(notes[0].id, 'existing-1');
    assert.equal(notes[0].note, 'new meaning');
    assert.equal(notes[0].pageUrl, 'https://example.com/article');
    assert.notEqual(notes[0].updatedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(p.visible(p.card), false);
    assert.equal(p.toast.textContent, 'Updated!');
  });

  it('"Back to editing" returns to the edit view without saving', async () => {
    const p = await load({ notes: [existingNote('Hej', 'old meaning')] });
    await openCard(p, 'Hej');
    p.note().value = 'new meaning';
    p.$('#nota-save-btn').click();
    await settle();
    p.$('#nota-conflict-back-btn').click();

    assert.equal(p.$('#nota-edit-view').hidden, false);
    assert.equal(p.$('#nota-conflict-view').hidden, true);
    assert.equal(p.note().value, 'new meaning');
    assert.equal(p.storedNotes().length, 1);
    assert.equal(p.storedNotes()[0].note, 'old meaning');
  });

  it('shows an error toast when saving fails', async () => {
    const p = await load();
    await openCard(p, 'Hej');
    p.chrome.storage.local.get = async () => {
      throw new Error('Extension context invalidated.');
    };
    p.$('#nota-save-btn').click();
    await settle();

    assert.equal(p.visible(p.toast), true);
    assert.ok(p.toast.classList.contains('error'));
    assert.match(p.toast.textContent, /refresh this page/);
  });

  it('Cancel closes the card without saving', async () => {
    const p = await load();
    await openCard(p, 'Hej');
    p.$('#nota-cancel-btn').click();
    assert.equal(p.visible(p.card), false);
    assert.equal(p.storedNotes().length, 0);
  });
});

describe('content script: keyboard', () => {
  it('Escape closes the card without saving', async () => {
    const p = await load();
    await openCard(p, 'Hej');
    keydown(p.note(), { key: 'Escape' });
    assert.equal(p.visible(p.card), false);
    await settle();
    assert.equal(p.storedNotes().length, 0);
  });

  for (const [name, modifier] of [
    ['Ctrl+Enter', { ctrlKey: true }],
    ['Cmd+Enter', { metaKey: true }],
  ]) {
    it(`${name} saves the note`, async () => {
      const p = await load();
      await openCard(p, 'Hej');
      p.note().value = 'hello';
      keydown(p.note(), { key: 'Enter', ...modifier });
      await settle();

      assert.equal(p.storedNotes().length, 1);
      assert.equal(p.storedNotes()[0].note, 'hello');
      assert.equal(p.visible(p.card), false);
    });
  }

  it('Enter without a modifier does not save', async () => {
    const p = await load();
    await openCard(p, 'Hej');
    keydown(p.note(), { key: 'Enter' });
    await settle();
    assert.equal(p.storedNotes().length, 0);
    assert.equal(p.visible(p.card), true);
  });

  it('focuses the note field when the card opens', async () => {
    const p = await load();
    await openCard(p, 'Hej');
    assert.equal(p.shadow.activeElement, p.note());
  });
});

describe('content script: translation', () => {
  it('suggests a translation in the note field when the card opens', async () => {
    const p = await load();
    await openCard(p, 'Hej världen');

    assert.deepEqual(p.translation.translate, ['Hej världen']);
    assert.equal(p.note().value, '[sv→en] Hej världen');
    assert.equal(p.$('#nota-translate-status').textContent, 'Translated to English');
    assert.equal(p.$('#nota-translate-row').hidden, false);
    assert.equal(p.$('#nota-source-row').hidden, false);
    assert.equal(p.$('#nota-source-select').value, 'sv');
  });

  it('uses the target language from settings', async () => {
    const p = await load({ settings: { targetLang: 'de' } });
    await openCard(p, 'Hej');
    assert.equal(p.note().value, '[sv→de] Hej');
  });

  it('hides the translate row and requests no translation when translation is off', async () => {
    const p = await load({ settings: { translationEnabled: false } });
    await openCard(p, 'Hej världen');

    assert.equal(p.visible(p.card), true);
    assert.equal(p.$('#nota-translate-row').hidden, true);
    assert.equal(p.$('#nota-translate-warning').hidden, true);
    assert.equal(p.translation.detectorCreate, 0);
    assert.deepEqual(p.translation.detect, []);
    assert.deepEqual(p.translation.translatorCreate, []);
    assert.equal(p.note().value, '');
  });

  it('says "Translation unavailable" when the browser has no Translator API', async () => {
    const p = await load({ translation: false });
    await openCard(p, 'Hej');
    assert.equal(p.$('#nota-translate-status').textContent, 'Translation unavailable');
    assert.equal(p.$('#nota-source-row').hidden, true);
    assert.equal(p.note().value, 'Hej'); // falls back to the original text
  });

  it('does not overwrite a note the user typed before the translation arrived', async () => {
    const p = await load();
    p.sendMessage({ type: 'NOTA_OPEN_EDITOR', text: 'Hej' });
    p.note().value = 'my own note';
    await settle();
    assert.equal(p.note().value, 'my own note');
  });
});
