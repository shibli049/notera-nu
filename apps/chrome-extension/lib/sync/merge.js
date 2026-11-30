// Pure, idempotent merge of two note arrays (local raw vs remote raw,
// tombstones included). Safe to call redundantly from concurrent trigger
// sources (debounce, periodic alarm, manual button) since it never depends
// on which side is "mine" vs "theirs" beyond updatedAt comparison.

const NOTA_TOMBSTONE_GRACE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// JSON.stringify with object keys sorted at every level, so two copies with
// the same content serialize the same way whatever their key order.
function notaStableStringify(value) {
  if (Array.isArray(value)) return '[' + value.map(notaStableStringify).join(',') + ']';
  if (value && typeof value === 'object') {
    return (
      '{' +
      Object.keys(value)
        .filter((k) => value[k] !== undefined)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + notaStableStringify(value[k]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value) ?? 'null';
}

function notaMergeNotes(localRaw, remoteRaw, { now = Date.now() } = {}) {
  const byId = new Map();
  for (const n of localRaw) byId.set(n.id, n);

  for (const rn of remoteRaw) {
    const ln = byId.get(rn.id);
    if (!ln) {
      byId.set(rn.id, rn); // remote-only note (created on another device): adopt
      continue;
    }
    const lt = new Date(ln.updatedAt).getTime();
    const rt = new Date(rn.updatedAt).getTime();
    if (rt > lt) {
      // Remote strictly newer wins. One rule covers edit-vs-edit,
      // edit-vs-delete, and delete-vs-delete, because a delete is just an
      // update that sets deletedAt and bumps updatedAt.
      byId.set(rn.id, rn);
    } else if (rt === lt && notaStableStringify(rn) < notaStableStringify(ln)) {
      // Exact tie (same millisecond on two devices): both copies share an id,
      // so break it on content instead. The lower serialization wins, which
      // every device computes the same way, so they all converge.
      byId.set(rn.id, rn);
    }
    // else: local already newer, or wins the tie — keep ln (already in map).
  }

  const merged = [];
  const purgedIds = [];
  for (const n of byId.values()) {
    if (n.deletedAt && now - new Date(n.deletedAt).getTime() > NOTA_TOMBSTONE_GRACE_MS) {
      purgedIds.push(n.id);
      continue;
    }
    merged.push(n);
  }
  return { merged, purgedIds };
}

self.NotaMerge = { mergeNotes: notaMergeNotes, TOMBSTONE_GRACE_MS: NOTA_TOMBSTONE_GRACE_MS };
