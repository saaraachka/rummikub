import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  createWork, moveTile, splitAt, undo, canUndo, movedFrom, holesFor, commitSets, boardChanged,
  playedFromRack, locate, setLabel, whereIs,
} from '../js/play/workboard.js';

const board = [
  { id: 's1', tiles: ['r4a', 'r5a', 'r6a', 'r7a'] }, // A
  { id: 's2', tiles: ['k9a', 'b9a', 'o9a'] }, // B
  { id: 's3', tiles: ['b1a', 'b2a', 'b3a'] }, // C
];
const fresh = () => createWork({ board, rack: ['r8a', 'k1a', 'r9a'], turnNumber: 7 });

describe('working board', () => {
  test('sets get stable letters', () => {
    assert.deepEqual(fresh().keys, ['A', 'B', 'C']);
    assert.deepEqual([0, 25, 26, 27, 51, 52].map(setLabel), ['A', 'Z', 'AA', 'AB', 'AZ', 'BA']);
  });

  test('an emptied set stays as an empty slot, so later sets keep their positions', () => {
    const w = fresh();
    for (const id of ['k9a', 'b9a', 'o9a']) assert.ok(moveTile(w, id, { zone: 'new' }).ok);
    assert.deepEqual(w.sets[1], [], 'set B is now an empty slot');
    assert.deepEqual(w.sets[2], ['b1a', 'b2a', 'b3a'], 'set C did not move');
    assert.equal(w.keys[2], 'C');
    assert.deepEqual(w.keys.slice(3), ['new', 'new', 'new'], 'new sets go at the end');
  });

  test('commit drops empty slots and maps table errors back to the right set on screen', () => {
    const w = fresh();
    moveTile(w, 'r8a', { zone: 'set', set: 0 });
    for (const id of ['k9a', 'b9a', 'o9a']) moveTile(w, id, { zone: 'set', set: 0 });
    const { sets, index } = commitSets(w);
    assert.equal(sets.length, 2);
    assert.deepEqual(index, [0, 2], 'set #1 sent to the table is set C (index 2) on screen');
  });

  test('table tiles cannot go back to the rack; rack tiles can', () => {
    const w = fresh();
    const r = moveTile(w, 'r4a', { zone: 'rack' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /can't go back to your rack/);
    assert.equal(canUndo(w), false, 'a refused move leaves nothing to undo');
    moveTile(w, 'r8a', { zone: 'set', set: 0 });
    assert.equal(playedFromRack(w), true);
    assert.ok(moveTile(w, 'r8a', { zone: 'rack' }).ok);
    assert.equal(playedFromRack(w), false);
  });

  test('dropping a tile back where it was is a no-op (nothing to undo)', () => {
    const w = fresh();
    assert.equal(moveTile(w, 'r7a', { zone: 'set', set: 0 }).ok, false);
    assert.equal(moveTile(w, 'r5a', { zone: 'set', set: 0, index: 1 }).ok, false);
    assert.equal(moveTile(w, 'r5a', { zone: 'set', set: 0, index: 2 }).ok, false);
    assert.equal(canUndo(w), false);
    assert.equal(boardChanged(w), false);
  });

  test('reordering inside a set still works', () => {
    const w = fresh();
    assert.ok(moveTile(w, 'r4a', { zone: 'set', set: 0 }).ok);
    assert.deepEqual(w.sets[0], ['r5a', 'r6a', 'r7a', 'r4a']);
  });
});

describe('where did this tile come from?', () => {
  test('a tile moved to another set remembers its original set, and leaves a hole', () => {
    const w = fresh();
    moveTile(w, 'r7a', { zone: 'new' });
    assert.equal(movedFrom(w, 'r7a'), 'A');
    assert.deepEqual(holesFor(w, 0), ['r7a']);
    assert.equal(whereIs(w, 'r7a'), 'a new set');
    moveTile(w, 'o9a', { zone: 'set', set: 3 });
    assert.equal(movedFrom(w, 'o9a'), 'B');
    assert.deepEqual(holesFor(w, 1), ['o9a']);
    assert.equal(holesFor(w, 3).length, 0, 'new sets never show holes');
  });

  test('putting a tile back into its own set clears the mark and the hole', () => {
    const w = fresh();
    moveTile(w, 'r7a', { zone: 'new' });
    moveTile(w, 'r7a', { zone: 'set', set: 0 });
    assert.equal(movedFrom(w, 'r7a'), null);
    assert.deepEqual(holesFor(w, 0), []);
  });

  test('rack tiles and untouched tiles have no origin mark', () => {
    const w = fresh();
    moveTile(w, 'r8a', { zone: 'set', set: 0 });
    assert.equal(movedFrom(w, 'r8a'), null);
    assert.equal(movedFrom(w, 'r4a'), null);
  });

  test('splitting a set keeps both halves labelled with the same letter (no false "moved" marks)', () => {
    const w = fresh();
    assert.ok(splitAt(w, 'r6a'));
    assert.deepEqual(w.sets.slice(0, 2), [['r4a', 'r5a'], ['r6a', 'r7a']]);
    assert.deepEqual(w.keys.slice(0, 2), ['A', 'A']);
    assert.equal(movedFrom(w, 'r7a'), null);
    assert.deepEqual(holesFor(w, 0), []);
    assert.equal(w.keys[2], 'B', 'later sets keep their letters');
    assert.equal(splitAt(w, 'r4a'), false, 'cannot split before the first tile');
  });
});

describe('undo', () => {
  test('undoes moves and splits one step at a time, back to the start', () => {
    const w = fresh();
    moveTile(w, 'r8a', { zone: 'set', set: 0 });
    moveTile(w, 'k9a', { zone: 'new' });
    splitAt(w, 'r6a');
    assert.equal(w.history.length, 3);
    assert.ok(undo(w));
    assert.deepEqual(w.keys, ['A', 'B', 'C', 'new']);
    assert.ok(undo(w));
    assert.deepEqual(w.sets[1], ['k9a', 'b9a', 'o9a']);
    assert.equal(w.sets.length, 3);
    assert.ok(undo(w));
    assert.deepEqual(w.rack, ['r8a', 'k1a', 'r9a']);
    assert.deepEqual(w.sets[0], ['r4a', 'r5a', 'r6a', 'r7a']);
    assert.equal(undo(w), false);
    assert.equal(boardChanged(w), false);
  });

  test('locate finds tiles on the board and in the rack', () => {
    const w = fresh();
    assert.deepEqual(locate(w, 'b2a'), { zone: 'set', set: 2, index: 1 });
    assert.deepEqual(locate(w, 'k1a'), { zone: 'rack', index: 1 });
    assert.equal(locate(w, 'o13b'), null);
  });
});
