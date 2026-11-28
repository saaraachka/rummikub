import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reclaimableSeat, normName } from '../js/table/seats.js';

const players = [
  { id: 'p1', name: 'Elizabeth Holmes' },
  { id: 'p2', name: 'Rank' },
  { id: 'b1', name: 'Robo Ada', bot: 'easy' },
];

test('same name (ignoring case and spacing) takes back a disconnected seat', () => {
  const onlyP1Connected = (id) => id === 'p1';
  assert.equal(reclaimableSeat(players, '  elizabeth   HOLMES ', () => false), 'p1');
  assert.equal(reclaimableSeat(players, 'rank', onlyP1Connected), 'p2');
});
test('a seat whose phone is still connected cannot be taken', () => {
  assert.equal(reclaimableSeat(players, 'Rank', () => true), null);
});
test('bots and unknown names never match', () => {
  assert.equal(reclaimableSeat(players, 'Robo Ada', () => false), null);
  assert.equal(reclaimableSeat(players, 'Someone New', () => false), null);
  assert.equal(reclaimableSeat(players, '   ', () => false), null);
});
test('names are compared the way the game trims them (16 characters)', () => {
  assert.equal(normName('Nathanhorny4buttXYZ'), normName('Nathanhorny4butt'));
});
