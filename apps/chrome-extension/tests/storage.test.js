'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadScripts, plain } = require('./helpers/harness');

let ctx;
let S;

beforeEach(() => {
  ctx = loadScripts(['lib/storage.js']);
  S = ctx.self.NotaStorage;
});

const stored = () => ctx.chrome.storage.local.data[S.STORAGE_KEY] || [];
const changedMessages = () => ctx.calls.sendMessage.filter((m) => m.type === 'NOTA_NOTES_CHANGED');

describe('settings', () => {
  it('returns the defaults when nothing is saved', async () => {
    assert.deepEqual(plain(await S.getSettings()), {
      targetLang: 'en',
      assumedSourceLang: 'sv',
      syncBackend: 'off',
      swedishGrammarEnabled: false,
      translationEnabled: true,
      debugEnabled: false,
    });
  });

  it('merges saved values over the defaults', async () => {
    await ctx.chrome.storage.local.set({ [S.SETTINGS_KEY]: { targetLang: 'de' } });
    const s = await S.getSettings();
    assert.equal(s.targetLang, 'de');
    assert.equal(s.assumedSourceLang, 'sv');
    assert.equal(s.translationEnabled, true);
  });

  it('fills in a default added after the settings were saved', async () => {
    // Saved by an older version that did not know about debugEnabled.
    await ctx.chrome.storage.local.set({ [S.SETTINGS_KEY]: { targetLang: 'en', syncBackend: 'drive' } });
    assert.equal((await S.getSettings()).debugEnabled, false);
  });

  it('saveSettings keeps unrelated settings and returns the result', async () => {
    await S.saveSettings({ targetLang: 'fr' });
    const next = await S.saveSettings({ debugEnabled: true });
    assert.equal(next.targetLang, 'fr');
    assert.equal(next.debugEnabled, true);
    assert.deepEqual(plain(await S.getSettings()), plain(next));
  });

  it('saveSettings does not trigger a sync', async () => {
    await S.saveSettings({ targetLang: 'fr' });
    assert.equal(changedMessages().length, 0);
  });
});

describe('notes', () => {
  it('addNote trims fields, fills defaults and puts the note first', async () => {
    await S.addNote({ text: 'first' });
    const n = await S.addNote({ text: '  hej  ', note: '  hello ', pageUrl: 'https://example.com' });
    assert.equal(n.text, 'hej');
    assert.equal(n.note, 'hello');
    assert.equal(n.pageTitle, '');
    assert.equal(n.pageUrl, 'https://example.com');
    assert.equal(n.grammar, null);
    assert.equal(n.deletedAt, null);
    assert.equal(n.createdAt, n.updatedAt);
    assert.ok(n.id);
    assert.equal(stored()[0].id, n.id);
    assert.equal(stored().length, 2);
  });

  it('addNote gives each note a unique id', async () => {
    const a = await S.addNote({ text: 'a' });
    const b = await S.addNote({ text: 'b' });
    assert.notEqual(a.id, b.id);
  });

  it('user-facing writes send NOTA_NOTES_CHANGED', async () => {
    const n = await S.addNote({ text: 'a' });
    await S.updateNote(n.id, { note: 'x' });
    await S.deleteNote(n.id);
    assert.equal(changedMessages().length, 3);
  });

  it('saveAllNotes with { silent: true } does not send NOTA_NOTES_CHANGED', async () => {
    await S.saveAllNotes([], { silent: true });
    assert.equal(changedMessages().length, 0);
    await S.saveAllNotes([]);
    assert.equal(changedMessages().length, 1);
  });

  it('updateNote changes fields and bumps updatedAt', async () => {
    const n = await S.addNote({ text: 'a' });
    stored()[0].updatedAt = '2000-01-01T00:00:00.000Z';
    const updated = await S.updateNote(n.id, { note: 'new note' });
    assert.equal(updated.note, 'new note');
    assert.equal(updated.text, 'a');
    assert.notEqual(updated.updatedAt, '2000-01-01T00:00:00.000Z');
    assert.equal(stored()[0].note, 'new note');
  });

  it('updateNote returns null for an unknown id and writes nothing', async () => {
    assert.equal(await S.updateNote('nope', { note: 'x' }), null);
    assert.equal(changedMessages().length, 0);
  });

  it('deleteNote leaves a tombstone instead of removing the note', async () => {
    const n = await S.addNote({ text: 'a' });
    stored()[0].updatedAt = '2000-01-01T00:00:00.000Z';
    await S.deleteNote(n.id);
    const raw = await S.getAllNotesRaw();
    assert.equal(raw.length, 1);
    assert.ok(raw[0].deletedAt);
    assert.equal(raw[0].updatedAt, raw[0].deletedAt);
  });

  it('getAllNotes hides tombstones; getAllNotesRaw keeps them', async () => {
    const a = await S.addNote({ text: 'a' });
    await S.addNote({ text: 'b' });
    await S.deleteNote(a.id);
    assert.deepEqual(plain(await S.getAllNotes()).map((n) => n.text), ['b']);
    assert.equal((await S.getAllNotesRaw()).length, 2);
  });

  it('later writes keep existing tombstones', async () => {
    const a = await S.addNote({ text: 'a' });
    await S.deleteNote(a.id);
    const b = await S.addNote({ text: 'b' });
    await S.updateNote(b.id, { note: 'x' });
    const tomb = stored().find((n) => n.id === a.id);
    assert.ok(tomb && tomb.deletedAt, 'tombstone should survive later writes');
  });

  it('deleteNote ignores an unknown id', async () => {
    await S.deleteNote('nope');
    assert.equal(changedMessages().length, 0);
  });

  it('works when sendMessage throws (extension context invalidated)', async () => {
    ctx.chrome.runtime.sendMessage = () => {
      throw new Error('Extension context invalidated.');
    };
    const n = await S.addNote({ text: 'a' });
    assert.equal(stored()[0].id, n.id);
  });
});

describe('normalizeText and findByText', () => {
  it('normalizeText trims, lowercases and collapses whitespace', () => {
    assert.equal(S.normalizeText('  Hej\t  DÅ\n där '), 'hej då där');
    assert.equal(S.normalizeText(null), '');
    assert.equal(S.normalizeText(undefined), '');
  });

  it('findByText matches ignoring case and spacing', async () => {
    const n = await S.addNote({ text: 'God morgon' });
    const found = await S.findByText('  god   MORGON ');
    assert.equal(found.id, n.id);
  });

  it('findByText returns null when there is no match', async () => {
    await S.addNote({ text: 'a' });
    assert.equal(await S.findByText('b'), null);
  });

  it('findByText ignores deleted notes', async () => {
    const n = await S.addNote({ text: 'gone' });
    await S.deleteNote(n.id);
    assert.equal(await S.findByText('gone'), null);
  });
});
