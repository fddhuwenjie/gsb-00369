'use strict';

function compareIds(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sortById(arr) {
  return arr.slice().sort((a, b) => compareIds(a.id, b.id));
}

function sortNodes(arr) {
  return arr.slice().sort((a, b) => compareIds(a.id, b.id));
}

function sortEdges(arr) {
  return arr.slice().sort((a, b) => compareIds(a.id, b.id));
}

function sortComponents(arr) {
  return arr.slice().sort((a, b) => compareIds(a.id, b.id));
}

function sortStringArray(arr) {
  return arr.slice().sort(compareIds);
}

module.exports = { compareIds, sortById, sortNodes, sortEdges, sortComponents, sortStringArray };
