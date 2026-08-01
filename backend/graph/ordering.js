'use strict';

/**
 * Deterministic ordering + canonical serialization helpers.
 *
 * The whole graph layer forbids any dependence on SQLite row order. Every list
 * that leaves the model is sorted with a stable comparator, and every object we
 * hash or emit for versioning is serialized with a canonical (sorted-key) JSON
 * writer so that identical logical state always yields byte-identical output.
 */

/**
 * Natural comparison of stable IDs such as `dev-2` and `dev-10`.
 *
 * A plain lexicographic sort would order `dev-10` before `dev-2`, which is
 * stable but surprising and makes diffs harder to read. We split each ID into
 * alternating text / number chunks and compare chunk by chunk so that the
 * numeric suffixes sort numerically. The comparator is a total order (ties fall
 * back to raw string compare), which is all the callers rely on.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareIds(a, b) {
  const sa = String(a);
  const sb = String(b);
  if (sa === sb) return 0;

  const chunk = /(\d+)|(\D+)/g;
  const ca = sa.match(chunk) || [];
  const cb = sb.match(chunk) || [];
  const len = Math.min(ca.length, cb.length);

  for (let i = 0; i < len; i++) {
    const pa = ca[i];
    const pb = cb[i];
    const na = /^\d+$/.test(pa);
    const nb = /^\d+$/.test(pb);
    if (na && nb) {
      const da = Number(pa);
      const db = Number(pb);
      if (da !== db) return da < db ? -1 : 1;
      // equal numeric value but different padding (e.g. "01" vs "1")
      if (pa !== pb) return pa < pb ? -1 : 1;
    } else if (pa !== pb) {
      return pa < pb ? -1 : 1;
    }
  }

  if (ca.length !== cb.length) return ca.length < cb.length ? -1 : 1;
  // Total-order fallback so the comparator is never 0 for distinct strings.
  return sa < sb ? -1 : 1;
}

/**
 * Sort a copy of `items` by the stable ID produced by `keyFn` (defaults to the
 * item's own `id`). Never mutates the input.
 *
 * @template T
 * @param {T[]} items
 * @param {(item: T) => string} [keyFn]
 * @returns {T[]}
 */
function sortById(items, keyFn = (item) => item.id) {
  return [...items].sort((a, b) => compareIds(keyFn(a), keyFn(b)));
}

/**
 * Sort a copy of an array of plain strings with the natural ID comparator.
 *
 * @param {string[]} ids
 * @returns {string[]}
 */
function sortIds(ids) {
  return [...ids].sort(compareIds);
}

/**
 * Canonical JSON serializer: object keys are emitted in sorted order at every
 * depth so that two logically equal values always serialize to the same string.
 * Arrays keep their given order (callers are responsible for sorting arrays
 * whose order is not semantically meaningful). `undefined` is dropped from
 * objects, matching JSON.stringify semantics.
 *
 * @param {*} value
 * @returns {string}
 */
function canonicalJSONStringify(value) {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    if (v === undefined) continue;
    out[key] = canonicalize(v);
  }
  return out;
}

module.exports = {
  compareIds,
  sortById,
  sortIds,
  canonicalize,
  canonicalJSONStringify
};
