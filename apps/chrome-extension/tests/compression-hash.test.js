'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { loadScripts, plain } = require('./helpers/harness');

const { self } = loadScripts(['lib/sync/compression.js', 'lib/sync/hash.js']);
const { gzipToBase64, gunzipFromBase64 } = self.NotaCompression;
const { bucket } = self.NotaHash;

describe('compression', () => {
  it('round-trips notes, including non-ASCII text', async () => {
    const notes = [
      { id: '1', text: 'smörgåsbord', note: 'sandwich table ✓', deletedAt: null },
      { id: '2', text: '日本語', note: '', grammar: { entries: [] }, deletedAt: '2026-01-01T00:00:00.000Z' },
    ];
    const encoded = await gzipToBase64(notes);
    assert.equal(typeof encoded, 'string');
    assert.match(encoded, /^[A-Za-z0-9+/]+=*$/);
    assert.deepEqual(plain(await gunzipFromBase64(encoded)), notes);
  });

  it('round-trips an empty list', async () => {
    assert.deepEqual(plain(await gunzipFromBase64(await gzipToBase64([]))), []);
  });

  it('actually compresses repetitive data', async () => {
    const notes = Array.from({ length: 200 }, (_, i) => ({ id: String(i), text: 'samma text igen', note: '' }));
    const encoded = await gzipToBase64(notes);
    assert.ok(encoded.length < JSON.stringify(notes).length / 4);
  });

  it('rejects input that is not gzip', async () => {
    await assert.rejects(gunzipFromBase64(btoa('not gzip')));
  });
});

describe('hash bucket', () => {
  it('is deterministic', () => {
    for (const id of ['a', 'note-123', '550e8400-e29b-41d4-a716-446655440000']) {
      assert.equal(bucket(id, 400), bucket(id, 400));
    }
  });

  it('matches known FNV-1a values', () => {
    // FNV-1a 32-bit: "" -> 0x811c9dc5, "a" -> 0xe40c292c.
    assert.equal(bucket('', 2 ** 32 - 1), 0x811c9dc5 % (2 ** 32 - 1));
    assert.equal(bucket('a', 2 ** 32 - 1), 0xe40c292c % (2 ** 32 - 1));
    assert.equal(bucket('a', 400), 0xe40c292c % 400);
  });

  it('always returns an integer in [0, bucketCount)', () => {
    for (let i = 0; i < 1000; i++) {
      const b = bucket(`id-${i}-${'x'.repeat(i % 50)}`, 400);
      assert.ok(Number.isInteger(b) && b >= 0 && b < 400, `bucket ${b} out of range`);
    }
  });

  it('spreads ids across many buckets', () => {
    const used = new Set();
    for (let i = 0; i < 2000; i++) used.add(bucket(randomUUID(), 400));
    assert.ok(used.size > 300, `only ${used.size} of 400 buckets used`);
  });
});
