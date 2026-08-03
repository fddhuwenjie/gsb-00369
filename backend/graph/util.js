'use strict';

function compareId(a, b) {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  return String(a) < String(b) ? -1 : 1;
}

function sortById(arr, key) {
  const copy = arr.slice();
  if (key === undefined) {
    copy.sort((a, b) => compareId(a, b));
  } else {
    copy.sort((a, b) => compareId(a[key], b[key]));
  }
  return copy;
}

function sortInPlaceById(arr, key) {
  if (key === undefined) {
    arr.sort((a, b) => compareId(a, b));
  } else {
    arr.sort((a, b) => compareId(a[key], b[key]));
  }
  return arr;
}

function stableHashString(str) {
  let h1 = 0xdeadbeef ^ 0;
  let h2 = 0x41c6ce57 ^ 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const high = (h2 >>> 0).toString(16).padStart(8, '0');
  const low = (h1 >>> 0).toString(16).padStart(8, '0');
  return high + low;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(stableStringify).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function memoizeOne(fn) {
  let cachedKey;
  let cachedValue;
  return function (arg) {
    const key = stableStringify(arg);
    if (key === cachedKey) return cachedValue;
    cachedKey = key;
    cachedValue = fn(arg);
    return cachedValue;
  };
}

module.exports = {
  compareId,
  sortById,
  sortInPlaceById,
  stableHashString,
  stableStringify,
  memoizeOne
};
