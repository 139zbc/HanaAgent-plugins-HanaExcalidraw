import { createHash } from 'node:crypto';

// A stamp identifies the exact file read by one window. It is not a write credential.
export function boardStamp(id, name, rev, fingerprint) {
  if (!fingerprint) return null;
  const { dev, ino, size, ctimeNs, mtimeNs } = fingerprint;
  return createHash('sha256').update(JSON.stringify([
    id, name, rev, ...[dev, ino, size, ctimeNs, mtimeNs].map(String),
  ])).digest('hex');
}

// Old clients only supply a revision. After a same-revision replacement that
// number alone is ambiguous, even after another window has refreshed.
export function rememberRevision(reads, id, name, rev, fingerprint) {
  const old = reads.get(id);
  const stamp = boardStamp(id, name, rev, fingerprint);
  if (old && old.rev === rev && old.stamp === stamp) return old;
  const next = { name, rev, fingerprint, stamp, ambiguous: old?.rev === rev };
  reads.set(id, next);
  return next;
}

export function matchesRevision(base, name, known, knownStamp, retired) {
  if (!base?.stamp || base.name !== name || !Number.isSafeInteger(base.rev) || base.rev < 0 ||
      String(base.rev) !== known) return false;
  if (knownStamp === undefined) return !retired && !base.ambiguous;
  return base.stamp === knownStamp;
}
