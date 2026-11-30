'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadScripts } = require('./helpers/harness');

let ctx;
let syncRuns;

beforeEach(() => {
  // Loads background.js and, through importScripts, every lib file it lists,
  // so a missing or broken file in that list fails here.
  ctx = loadScripts(['background.js']);
  syncRuns = [];
  ctx.self.NotaSyncEngine = {
    runSync: async (opts) => {
      syncRuns.push(opts);
      return { ok: true };
    },
    getSyncState: async () => ({}),
  };
});

// Calls every onCommand listener and waits for the async ones.
function fireCommand(command, tab) {
  return Promise.all(ctx.chrome.commands.onCommand.listeners.map((fn) => fn(command, tab)));
}

// Sends a message to every onMessage listener, like chrome.runtime does.
function fireMessage(message) {
  const responses = [];
  const returns = ctx.chrome.runtime.onMessage.listeners.map((fn) =>
    fn(message, {}, (r) => responses.push(r))
  );
  return { returns, responses };
}

describe('importScripts', () => {
  it('loads every lib API the service worker uses', () => {
    const fresh = loadScripts(['background.js']);
    for (const name of [
      'NotaStorage',
      'NotaCompression',
      'NotaHash',
      'NotaMerge',
      'NotaChromeSyncBackend',
      'NotaDriveBackend',
      'NotaSyncEngine',
    ]) {
      assert.ok(fresh.self[name], `self.${name} should be defined`);
    }
  });
});

describe('open-note-editor shortcut', () => {
  it('does not open the popup when the page opened the editor', async () => {
    ctx.chrome.tabs.responder = () => ({ opened: true });
    await fireCommand('open-note-editor', { id: 7 });
    assert.deepEqual(
      ctx.calls.tabsSendMessage.map((c) => [c.tabId, c.message.type]),
      [[7, 'NOTA_OPEN_EDITOR_FROM_SELECTION']]
    );
    assert.equal(ctx.calls.openPopup, 0);
  });

  it('opens the popup when the page replies { opened: false }', async () => {
    ctx.chrome.tabs.responder = () => ({ opened: false });
    await fireCommand('open-note-editor', { id: 7 });
    assert.equal(ctx.calls.openPopup, 1);
  });

  it('opens the popup when the page sends no reply', async () => {
    ctx.chrome.tabs.responder = () => undefined;
    await fireCommand('open-note-editor', { id: 7 });
    assert.equal(ctx.calls.openPopup, 1);
  });

  it('opens the popup without throwing when the tab has no content script', async () => {
    ctx.chrome.tabs.responder = { lastError: 'Could not establish connection. Receiving end does not exist.' };
    await assert.doesNotReject(fireCommand('open-note-editor', { id: 7 }));
    assert.equal(ctx.calls.openPopup, 1);
  });

  it('opens the popup when there is no tab', async () => {
    await fireCommand('open-note-editor', undefined);
    assert.equal(ctx.calls.tabsSendMessage.length, 0);
    assert.equal(ctx.calls.openPopup, 1);
  });

  it('does not throw when openPopup fails, and logs a warning', async () => {
    ctx.chrome.tabs.responder = () => ({ opened: false });
    ctx.chrome.action.openPopupError = new Error('no active window');
    await assert.doesNotReject(fireCommand('open-note-editor', { id: 7 }));
    assert.equal(ctx.warnings.length, 1);
  });

  it('ignores other commands', async () => {
    await fireCommand('something-else', { id: 7 });
    assert.equal(ctx.calls.tabsSendMessage.length, 0);
    assert.equal(ctx.calls.openPopup, 0);
  });
});

describe('NOTA_NOTES_CHANGED', () => {
  it('creates the debounced sync alarm and starts a sync', () => {
    const { returns } = fireMessage({ type: 'NOTA_NOTES_CHANGED' });
    assert.deepEqual(
      ctx.calls.alarmsCreate.map((a) => ({ name: a.name, info: { ...a.info } })),
      [{ name: 'nota-debounced-sync', info: { delayInMinutes: 1 } }]
    );
    assert.deepEqual(syncRuns.map((o) => o.trigger), ['debounced-immediate']);
    // No listener keeps the channel open for this fire-and-forget message.
    assert.ok(!returns.includes(true));
  });

  it('re-creates the same alarm on each change (that is the debounce)', () => {
    fireMessage({ type: 'NOTA_NOTES_CHANGED' });
    fireMessage({ type: 'NOTA_NOTES_CHANGED' });
    const names = ctx.calls.alarmsCreate.map((a) => a.name);
    assert.deepEqual(names, ['nota-debounced-sync', 'nota-debounced-sync']);
  });

  it('the debounced alarm runs a sync when it fires', () => {
    for (const fn of ctx.chrome.alarms.onAlarm.listeners) fn({ name: 'nota-debounced-sync' });
    assert.deepEqual(syncRuns.map((o) => o.trigger), ['debounced']);
  });
});

describe('other sync messages', () => {
  it('NOTA_SYNC_NOW runs a manual sync and replies asynchronously', async () => {
    const { returns, responses } = fireMessage({ type: 'NOTA_SYNC_NOW' });
    assert.ok(returns.includes(true));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(syncRuns.map((o) => o.trigger), ['manual']);
    assert.equal(responses.length, 1);
    assert.equal(responses[0].ok, true);
  });

  it('listeners ignore messages they do not handle', () => {
    const { returns } = fireMessage({ type: 'NOTA_UNKNOWN' });
    assert.ok(!returns.includes(true));
    assert.equal(syncRuns.length, 0);
  });
});
