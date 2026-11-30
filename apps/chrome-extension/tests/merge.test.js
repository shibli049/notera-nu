'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadScripts, plain } = require('./helpers/harness');

const { self } = loadScripts(['lib/sync/merge.js']);
const { mergeNotes, TOMBSTONE_GRACE_MS } = self.NotaMerge;

const NOW = Date.parse('2026-06-15T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const DAY = 24 * 60 * 60 * 1000;

function note(id, updatedAt, extra = {}) {
  return { id, text: `text ${id}`, deletedAt: null, createdAt: iso(NOW - 100 * DAY), updatedAt: iso(updatedAt), ...extra };
}

function merge(local, remote, now = NOW) {
  const { merged, purgedIds } = mergeNotes(local, remote, { now });
  const byId = Object.fromEntries(plain(merged).map((n) => [n.id, n]));
  return { merged: plain(merged), byId, purgedIds: plain(purgedIds) };
}

describe('mergeNotes', () => {
  it('grace period is 30 days', () => {
    assert.equal(TOMBSTONE_GRACE_MS, 30 * DAY);
  });

  it('keeps notes that exist on only one side', () => {
    const { byId } = merge([note('a', NOW - DAY)], [note('b', NOW - DAY)]);
    assert.deepEqual(Object.keys(byId).sort(), ['a', 'b']);
  });

  it('returns an empty result for two empty lists', () => {
    assert.deepEqual(merge([], []), { merged: [], byId: {}, purgedIds: [] });
  });

  it('remote edit wins when it is newer', () => {
    const local = note('a', NOW - 2 * DAY, { text: 'old' });
    const remote = note('a', NOW - DAY, { text: 'new' });
    assert.equal(merge([local], [remote]).byId.a.text, 'new');
  });

  it('local edit wins when it is newer', () => {
    const local = note('a', NOW - DAY, { text: 'local' });
    const remote = note('a', NOW - 2 * DAY, { text: 'remote' });
    assert.equal(merge([local], [remote]).byId.a.text, 'local');
  });

  it('newer copy wins regardless of which argument it is passed as', () => {
    const older = note('a', NOW - 2 * DAY, { text: 'older' });
    const newer = note('a', NOW - DAY, { text: 'newer' });
    assert.equal(merge([older], [newer]).byId.a.text, 'newer');
    assert.equal(merge([newer], [older]).byId.a.text, 'newer');
  });

  it('a newer remote delete wins over a local edit', () => {
    const local = note('a', NOW - 2 * DAY, { text: 'edited' });
    const remote = note('a', NOW - DAY, { deletedAt: iso(NOW - DAY) });
    const { byId } = merge([local], [remote]);
    assert.equal(byId.a.deletedAt, iso(NOW - DAY));
  });

  it('a newer local edit wins over an older remote delete (undelete)', () => {
    const local = note('a', NOW - DAY, { text: 'edited after delete' });
    const remote = note('a', NOW - 2 * DAY, { deletedAt: iso(NOW - 2 * DAY) });
    const { byId } = merge([local], [remote]);
    assert.equal(byId.a.deletedAt, null);
    assert.equal(byId.a.text, 'edited after delete');
  });

  it('keeps a recent tombstone so it can reach other devices', () => {
    const tomb = note('a', NOW - DAY, { deletedAt: iso(NOW - DAY) });
    const { byId, purgedIds } = merge([tomb], []);
    assert.ok(byId.a, 'recent tombstone should be kept');
    assert.deepEqual(purgedIds, []);
  });

  it('purges tombstones older than the grace period', () => {
    const deletedAt = NOW - TOMBSTONE_GRACE_MS - 1;
    const tomb = note('a', deletedAt, { deletedAt: iso(deletedAt) });
    const { byId, purgedIds } = merge([tomb], [tomb]);
    assert.equal(byId.a, undefined);
    assert.deepEqual(purgedIds, ['a']);
  });

  it('keeps a tombstone exactly at the grace boundary', () => {
    const deletedAt = NOW - TOMBSTONE_GRACE_MS;
    const tomb = note('a', deletedAt, { deletedAt: iso(deletedAt) });
    assert.ok(merge([tomb], []).byId.a);
  });

  it('never purges live notes, however old', () => {
    const old = note('a', NOW - 365 * DAY);
    const { byId, purgedIds } = merge([old], []);
    assert.ok(byId.a);
    assert.deepEqual(purgedIds, []);
  });

  it('purges an old remote-only tombstone too', () => {
    const deletedAt = NOW - 40 * DAY;
    const { byId, purgedIds } = merge([], [note('x', deletedAt, { deletedAt: iso(deletedAt) })]);
    assert.equal(byId.x, undefined);
    assert.deepEqual(purgedIds, ['x']);
  });

  it(
    'breaks exact updatedAt ties the same way on both devices',
    {
      todo:
        'merge.js tiebreaks on rn.id < ln.id, but both copies share an id, so each device keeps its own copy and they never converge (#6)',
    },
    () => {
      // Same note, same updatedAt, different content (two devices, same millisecond).
      const t = NOW - DAY;
      const deviceA = note('same', t, { text: 'from A' });
      const deviceB = note('same', t, { text: 'from B' });
      const onA = merge([deviceA], [deviceB]).byId.same.text;
      const onB = merge([deviceB], [deviceA]).byId.same.text;
      assert.equal(onA, onB);
    }
  );

  it('is idempotent: merging the result again changes nothing', () => {
    const local = [note('a', NOW - DAY), note('b', NOW - 3 * DAY, { deletedAt: iso(NOW - 3 * DAY) })];
    const remote = [note('a', NOW - 2 * DAY, { text: 'stale' }), note('c', NOW - DAY)];
    const once = mergeNotes(local, remote, { now: NOW }).merged;
    const twice = mergeNotes(once, remote, { now: NOW }).merged;
    assert.deepEqual(plain(twice), plain(once));
  });

  it('does not mutate its inputs', () => {
    const local = [note('a', NOW - 2 * DAY)];
    const remote = [note('a', NOW - DAY, { text: 'new' })];
    const before = JSON.stringify([local, remote]);
    mergeNotes(local, remote, { now: NOW });
    assert.equal(JSON.stringify([local, remote]), before);
  });
});
