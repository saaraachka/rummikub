// The phone's private working copy of the board during your turn. Pure (no
// DOM), so the editing rules are unit-tested.
//
// What it adds over a plain list of sets:
//   - Stable layout: a set you empty stays as an empty slot until you commit
//     or reset, so nothing after it jumps around.
//   - Provenance: every set that was on the table gets a letter (A, B, C…).
//     Tiles moved out of a set carry that letter, and the set keeps a faint
//     "hole" for each tile that left, so you can always see where a tile came
//     from and put it back.
//   - Undo: every move and split can be undone, one step at a time.

export function setLabel(i) {
  let s = '';
  let n = i;
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

/**
 * @param {object} o
 * @param {{id: string, tiles: string[]}[]} o.board  table sets at the start of the turn
 * @param {string[]} o.rack
 * @param {number} o.turnNumber
 */
export function createWork({ board, rack, turnNumber }) {
  const keys = board.map((_, i) => setLabel(i));
  const origin = {};
  const originalSets = {};
  board.forEach((s, i) => {
    originalSets[keys[i]] = s.tiles.slice();
    for (const id of s.tiles) origin[id] = keys[i];
  });
  return {
    turnNumber,
    sets: board.map((s) => s.tiles.slice()),
    keys, // one per set: the original set's letter, or 'new' for sets made this turn
    rack: rack.slice(),
    origRack: new Set(rack),
    origin, // table tile -> letter of the set it started in
    originalSets,
    history: [],
  };
}

const snapshot = (w) => ({ sets: w.sets.map((s) => s.slice()), keys: w.keys.slice(), rack: w.rack.slice() });

export function locate(w, id) {
  for (let i = 0; i < w.sets.length; i++) {
    const j = w.sets[i].indexOf(id);
    if (j >= 0) return { zone: 'set', set: i, index: j };
  }
  const r = w.rack.indexOf(id);
  return r >= 0 ? { zone: 'rack', index: r } : null;
}

/**
 * Move a tile. dest: {zone:'set', set, index?} | {zone:'new'} | {zone:'rack', index?}
 * Returns {ok, reason?}. Nothing changes when ok is false. Emptied sets stay
 * in place as empty slots so the layout doesn't shift.
 */
export function moveTile(w, id, dest) {
  const from = locate(w, id);
  if (!from || !dest) return { ok: false, reason: 'nothing to move' };
  if (dest.zone === 'rack' && !w.origRack.has(id)) {
    return { ok: false, reason: "Tiles from the table can't go back to your rack." };
  }
  if (dest.zone === 'set' && !w.sets[dest.set]) return { ok: false, reason: 'no such set' };
  // Dropping a tile back where it already is: nothing to do, nothing to undo.
  if (dest.zone === from.zone && (dest.zone === 'rack' || dest.set === from.set)) {
    const len = dest.zone === 'rack' ? w.rack.length : w.sets[from.set].length;
    const at = dest.index ?? len;
    if (at === from.index || at === from.index + 1) return { ok: false, reason: 'same place' };
  }
  w.history.push(snapshot(w));
  // Resolve "append" before removing the tile, so moving a tile to the end of
  // its own set or rack really lands at the end.
  const target = dest.zone === 'set' ? w.sets[dest.set] : dest.zone === 'rack' ? w.rack : null;
  let at = target ? dest.index ?? target.length : 0;
  const src = from.zone === 'set' ? w.sets[from.set] : w.rack;
  src.splice(from.index, 1);
  if (target === src && at > from.index) at--;
  if (dest.zone === 'new') {
    w.sets.push([id]);
    w.keys.push('new');
  } else {
    target.splice(at, 0, id);
  }
  return { ok: true };
}

/** Split the set holding `id` so `id` starts a new set right after it (same letter). */
export function splitAt(w, id) {
  const loc = locate(w, id);
  if (loc?.zone !== 'set' || loc.index === 0) return false;
  w.history.push(snapshot(w));
  const tail = w.sets[loc.set].splice(loc.index);
  w.sets.splice(loc.set + 1, 0, tail);
  w.keys.splice(loc.set + 1, 0, w.keys[loc.set]);
  return true;
}

/** Undo the last move or split. Returns false when there's nothing to undo. */
export function undo(w) {
  const last = w.history.pop();
  if (!last) return false;
  Object.assign(w, last);
  return true;
}

export const canUndo = (w) => w.history.length > 0;

/**
 * Letter of the set a table tile came from, if it now sits somewhere else
 * (a different set, or a set made this turn). Null for rack tiles and for
 * tiles that haven't left their set.
 */
export function movedFrom(w, id) {
  const from = w.origin[id];
  if (!from) return null;
  const loc = locate(w, id);
  return loc && w.keys[loc.set] === from ? null : from;
}

/**
 * Tiles that started in this set's letter but are no longer in any set with
 * that letter, shown as holes. Only the first set carrying a letter shows
 * them (a split leaves two sets with the same letter).
 */
export function holesFor(w, setIndex) {
  const key = w.keys[setIndex];
  if (key === 'new' || w.keys.indexOf(key) !== setIndex) return [];
  const here = new Set(w.sets.filter((_, i) => w.keys[i] === key).flat());
  return (w.originalSets[key] || []).filter((id) => !here.has(id));
}

/** Where tile `id` is now, as a label for messages ("set C", "a new set", "your rack"). */
export function whereIs(w, id) {
  const loc = locate(w, id);
  if (!loc) return null;
  if (loc.zone === 'rack') return 'your rack';
  return w.keys[loc.set] === 'new' ? 'a new set' : `set ${w.keys[loc.set]}`;
}

/**
 * The board to send to the table: empty slots dropped. `index[i]` maps a
 * position in `sets` back to the set index on screen, so the table's error
 * messages ("set 3 is invalid") can be shown on the right set.
 */
export function commitSets(w) {
  const index = [];
  const sets = [];
  w.sets.forEach((s, i) => {
    if (s.length) {
      sets.push(s.slice());
      index.push(i);
    }
  });
  return { sets, index };
}

/** True if the board differs from how the turn started (ignoring empty slots). */
export function boardChanged(w) {
  const now = commitSets(w).sets.map((s) => s.join(',')).join('|');
  const was = Object.values(w.originalSets).map((s) => s.join(',')).join('|');
  return now !== was;
}

/** True if any rack tile has been played onto the board. */
export const playedFromRack = (w) => w.rack.length !== w.origRack.size;
