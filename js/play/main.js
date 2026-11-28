// Phone controller. A thin client: it renders whatever snapshot the table
// sends, keeps a private working copy of the board during your turn, and
// sends the finished board to the table for validation.

import { APP_ID, SOUNDS, SITE_ROOT, peerOptions } from '../config.js';
import { createSoundPlayer } from '../audio/player.js';
import { phoneCues, commitCue, pickupCue, editCue, ordinal } from '../audio/cues.js';
import { createHaptics } from '../ui/haptics.js';
import { transportFromUrl } from '../net/transports.js';
import { diagnose } from './diagnose.js';
import * as WB from './workboard.js';
import { setupInstallTip } from './install.js';
import { joinRoom, normalizeCode } from '../net/room.js';
import { analyzeSet, meldPointsFromRack, INITIAL_MELD_POINTS } from '../game/rules.js';
import { sortByColor, sortByNumber } from '../game/tiles.js';
import { timerLabel, resultPlacements } from '../game/engine.js';
import { tileHtml, escapeHtml, BOT_ICON } from '../ui/tile-view.js';

const params = new URLSearchParams(location.search);
const slot = params.get('slot') || ''; // lets several tabs in one browser be different players
const SESSION_KEY = `${APP_ID}:session${slot ? ':' + slot : ''}`;
const NAME_KEY = `${APP_ID}:name${slot ? ':' + slot : ''}`;
const $ = (id) => document.getElementById(id);

// Sound + haptics. Both remember their on/off setting per device.
const sfx = createSoundPlayer({ manifest: SOUNDS, baseUrl: SITE_ROOT, where: 'phone', storageKey: `${APP_ID}:sound:phone` });
const haptics = createHaptics({ storageKey: `${APP_ID}:haptics` });
/** Play a cue from js/audio/cues.js: sound, haptic pattern, and the full-screen "your turn" flash. */
function cue(c) {
  if (!c) return;
  sfx.play(c.sound, { delay: c.delay ?? 0 });
  if (c.haptic) haptics.fire(c.haptic);
  if (c.flash) flashYourTurn(c.flashText);
}
// Browsers keep audio locked until a tap. The Join button counts; so does the
// first touch anywhere (for phones that rejoin automatically after a refresh).
const unlockAudio = () => sfx.unlock();
window.addEventListener('pointerdown', unlockAudio, { once: true, capture: true });

let conn = null;
let S = null; // latest snapshot from the table
let stateAt = 0; // when it arrived (for the countdown)
let remainingAtReceipt = null;
let work = null; // working board during my turn (see workboard.js)
let selected = null; // tile id
let errors = []; // [{message, setIndex}] from the last rejected commit
let pending = false; // waiting for the table to validate a commit
let flash = ''; // short one-off notice
let flashTimer = null;
let drawArmed = false;
let drawArmTimer = null;
let prevRack = [];

// ------------------------------------------------------------------ storage

const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

// ------------------------------------------------------------------ screens

function show(id) {
  for (const s of document.querySelectorAll('.screen')) s.hidden = s.id !== id;
}

// ------------------------------------------------------------------ join

function initJoin() {
  const session = store.get(SESSION_KEY);
  const roomParam = normalizeCode(params.get('room'));
  const nameParam = params.get('name');
  $('codeInput').value = roomParam || session?.room || '';
  $('nameInput').value = nameParam || store.get(NAME_KEY) || '';

  $('joinForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const code = normalizeCode($('codeInput').value);
    const name = $('nameInput').value.trim();
    if (code.length !== 4) return ($('joinError').textContent = 'Room codes are 4 letters.');
    if (!name) return ($('joinError').textContent = 'Enter your name.');
    unlockAudio();
    start(code, name);
  });
  $('codeInput').addEventListener('input', (e) => (e.target.value = normalizeCode(e.target.value)));
  $('cancelJoin').addEventListener('click', () => {
    conn?.close();
    conn = null;
    store.del(SESSION_KEY);
    showDiag({ tone: 'wait', text: '' });
    setJoining(false);
  });

  show('join');
  // Coming back to a room we were in (refresh, reopened tab): rejoin straight away.
  if (session?.room && (!roomParam || roomParam === session.room)) return start(session.room, session.name);
  if (roomParam && nameParam && params.has('autojoin')) return start(roomParam, nameParam);
  if (roomParam) $('nameInput').focus();
}

/** Lock the form while a join is in flight; the diagnostics line says what's happening. */
function setJoining(on) {
  $('codeInput').disabled = on;
  $('nameInput').disabled = on;
  $('joinBtn').disabled = on;
  $('joinBtn').textContent = on ? 'Connecting…' : 'Join table';
  $('cancelJoin').hidden = !on;
  if (!on) $('diag').hidden = !$('diag').classList.contains('bad'); // keep a failure reason visible
}

function start(code, name) {
  store.set(NAME_KEY, name);
  store.set(SESSION_KEY, { room: code, name });
  const u = new URL(location.href);
  u.searchParams.set('room', code);
  u.searchParams.delete('autojoin');
  history.replaceState(null, '', u);
  $('codeInput').value = code;
  $('nameInput').value = name;
  $('joinError').textContent = '';
  show('join');
  setJoining(true);
  conn = joinRoom({ appId: APP_ID, code, hello: { name }, slot, transport: transportFromUrl(location.search, peerOptions()) });
  conn.on('status', onStatus);
  conn.on('message', onMessage);
  showDiag(diagnose('connecting', null, { code }));
}

function leave() {
  store.del(SESSION_KEY);
  conn?.send({ type: 'leave' });
  setTimeout(() => conn?.close(), 150);
  const u = new URL(location.href);
  u.searchParams.delete('room');
  setTimeout(() => location.replace(u.href), 200);
}
$('leaveBtn').addEventListener('click', leave);

function showDiag(d) {
  for (const id of ['diag', 'waitDiag']) {
    const el = $(id);
    el.className = `diag ${d.tone}`;
    el.querySelector('.dot').className = `dot ${d.tone === 'ok' ? 'on' : d.tone === 'bad' ? 'off' : 'wait'}`;
    el.lastElementChild.textContent = d.text;
  }
  $('diag').hidden = !d.text;
  // Once in the lobby, only show the line when something is wrong.
  $('waitDiag').hidden = !d.text || d.tone === 'ok';
  $('offline').textContent = d.tone === 'bad' ? d.text : 'Reconnecting… your rack is safe.';
}

function onStatus(status, detail) {
  if (!conn) return;
  const online = status === 'connected';
  showDiag(diagnose(status, detail, { code: conn.code, lastError: conn.lastError, attempt: conn.attempt }));
  $('connDot').className = `dot ${online ? 'on' : status === 'rejected' ? 'off' : 'wait'}`;
  $('offline').hidden = online || !S;
  if (status === 'rejected') {
    store.del(SESSION_KEY);
    S = null;
    conn = null;
    show('join');
    setJoining(false);
    return;
  }
  if (online) conn.send({ type: 'sync' });
  render();
}

function onMessage(msg) {
  if (msg.type === 'state') {
    const prev = S;
    S = msg.state;
    stateAt = Date.now();
    remainingAtReceipt = msg.turnRemainingMs;
    syncWork(prev);
    render();
    for (const c of phoneCues(prev, S)) cue(c);
    const fe = S.lastEvent;
    if (prev && fe?.type === 'commit' && fe.out && fe.seq !== prev.lastEvent?.seq && fe.playerId !== S.you && S.phase === 'playing') {
      notice(`${nameOf(fe.playerId)} finished ${ordinal(fe.place)}!`);
    }
    const ev = S.lastEvent;
    if (prev && ev?.type === 'timerChange' && ev.seq !== prev.lastEvent?.seq && S.phase === 'playing') {
      notice(ev.when === 'nextTurn'
        ? `The table set the timer to ${timerLabel(ev.timer)}. It starts next turn.`
        : ev.timer ? `The table set the timer to ${timerLabel(ev.timer)}.` : 'The table turned the timer off.');
    }
  } else if (msg.type === 'commitResult') {
    pending = false;
    cue(commitCue(msg.ok));
    if (!msg.ok) {
      errors = msg.errors || [];
    } else {
      errors = [];
    }
    render();
    if (!msg.ok) document.querySelectorAll('.set.invalid').forEach((el) => el.classList.add('flagged'));
  } else if (msg.type === 'error') {
    pending = false;
    notice(msg.message);
  }
}

// ------------------------------------------------------------------ turn state

const isMyTurn = () => S?.phase === 'playing' && S.currentPlayerId === S.you;
const nameOf = (pid) => S?.players.find((p) => p.id === pid)?.name ?? '';

function syncWork(prev) {
  if (isMyTurn()) {
    if (!work || work.turnNumber !== S.turnNumber) {
      work = freshWork();
      errors = [];
      selected = null;
      pending = false;
      if (prev) {
        const g = $('game');
        g.classList.remove('turn-start');
        void g.offsetWidth;
        g.classList.add('turn-start');
      }
    } else {
      // Same turn, e.g. the table echoed a rack reorder; keep the working copy
      // but follow the rack order for tiles still in hand.
      const inHand = new Set(work.rack);
      work.rack = S.rack.filter((id) => inHand.has(id));
    }
  } else {
    work = null;
    if (selected && !S.rack.includes(selected)) selected = null;
    pending = false;
  }
}

function freshWork() {
  return WB.createWork({ board: S.board, rack: S.rack, turnNumber: S.turnNumber });
}

const boardSets = () => (work ? work.sets : S.board.map((s) => s.tiles));
const rackTiles = () => (work ? work.rack : S.rack);
const changed = () => work && WB.playedFromRack(work);
const madeEdits = () => work && (WB.boardChanged(work) || WB.playedFromRack(work));
let sentIndex = []; // commitSets().index from the last commit, to place the table's errors

function locate(id) {
  if (work) return WB.locate(work, id);
  const sets = boardSets();
  for (let i = 0; i < sets.length; i++) {
    const j = sets[i].indexOf(id);
    if (j >= 0) return { zone: 'set', set: i, index: j };
  }
  const r = rackTiles().indexOf(id);
  return r >= 0 ? { zone: 'rack', index: r } : null;
}

function canDrag(id) {
  const loc = locate(id);
  if (!loc || pending) return false;
  if (work) return true;
  return loc.zone === 'rack';
}

/**
 * Move a tile. dest: {zone:'set', set, index} | {zone:'new'} | {zone:'rack', index}
 * During your turn anything goes except returning table tiles to the rack.
 * Outside your turn only rack reordering is possible.
 */
function moveTile(id, dest) {
  const from = locate(id);
  if (!from || !dest) return false;
  if (!work) {
    if (from.zone !== 'rack' || dest.zone !== 'rack') return false;
    const rack = S.rack.slice();
    let at = dest.index ?? rack.length; // resolve "end" before removing the tile
    rack.splice(from.index, 1);
    if (at > from.index) at--;
    if (at === from.index) return false;
    rack.splice(Math.max(0, Math.min(at, rack.length)), 0, id);
    S.rack = rack;
    sendRackOrder(rack);
    return true;
  }
  const r = WB.moveTile(work, id, dest);
  if (!r.ok) {
    if (/can't go back/.test(r.reason)) notice(r.reason);
    return false;
  }
  errors = [];
  drawArmed = false;
  if (dest.zone === 'rack' && from.zone === 'rack') sendRackOrder(work.rack);
  return true;
}

/** moveTile plus the matching drop / snap / set-became-invalid cue. */
function moveWithCue(id, dest) {
  const before = boardSets().map((x) => x.slice());
  const moved = moveTile(id, dest);
  if (moved) cue(editCue(before, boardSets()));
  return moved;
}

function splitAt(id) {
  if (work && WB.splitAt(work, id)) errors = [];
}

let rackOrderTimer = null;
function sendRackOrder(order) {
  clearTimeout(rackOrderTimer);
  const full = work ? [...order, ...[...work.origRack].filter((id) => !order.includes(id))] : order;
  rackOrderTimer = setTimeout(() => conn?.send({ type: 'rackOrder', order: full }), 250);
}

function notice(text) {
  flash = text;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    flash = '';
    render();
  }, 2600);
  render();
}

// ------------------------------------------------------------------ actions

$('sortColor').addEventListener('click', () => sortRack(sortByColor));
$('sortNumber').addEventListener('click', () => sortRack(sortByNumber));
function sortRack(fn) {
  if (!S) return;
  if (work) {
    work.rack = fn(work.rack);
    sendRackOrder(work.rack);
  } else {
    S.rack = fn(S.rack);
    sendRackOrder(S.rack);
  }
  render();
}

$('resetBtn').addEventListener('click', () => {
  if (!isMyTurn() || pending) return;
  work = freshWork();
  errors = [];
  selected = null;
  render();
});

$('undoBtn').addEventListener('click', () => {
  if (!isMyTurn() || pending || !work) return;
  if (WB.undo(work)) {
    errors = [];
    selected = null;
    cue({ sound: 'drop', haptic: 'tick' });
  }
  render();
});

$('commitBtn').addEventListener('click', () => {
  if (!isMyTurn() || pending || !changed()) return;
  const out = WB.commitSets(work);
  sentIndex = out.index;
  if (!conn.send({ type: 'commit', turnNumber: work.turnNumber, sets: out.sets })) {
    return notice('Not connected to the table. Hang on…');
  }
  pending = true;
  selected = null;
  render();
});

$('drawBtn').addEventListener('click', () => {
  if (!isMyTurn() || pending) return;
  if (madeEdits() && !drawArmed) {
    drawArmed = true;
    clearTimeout(drawArmTimer);
    drawArmTimer = setTimeout(() => {
      drawArmed = false;
      render();
    }, 3000);
    return render();
  }
  drawArmed = false;
  if (!conn.send({ type: 'draw', turnNumber: S.turnNumber })) return notice('Not connected to the table. Hang on…');
  pending = true;
  render();
});

// ------------------------------------------------------------------ drag & tap

const game = $('game');
let drag = null;

// How a touch becomes a drag:
//   Rack tiles:  move your finger ~10px and the tile follows (the rack rarely scrolls).
//   Board tiles: press and hold for a moment (HOLD_MS) until the tile lifts, then drag.
//                A quick swipe that starts on a tile just scrolls the board, so a
//                crowded table can be scrolled without knocking tiles around.
//   Mouse:       drag straight away (there's no swipe-to-scroll to protect).
const HOLD_MS = 220;
const RACK_SLOP = 10; // px a rack tile must move before it follows the finger
const SCROLL_SLOP = 8; // px a board touch may wander during the hold before it counts as a scroll

game.addEventListener('pointerdown', (e) => {
  if (e.button > 0 || drag) return;
  const el = e.target.closest('.tile[data-id]');
  if (!el) return;
  const onBoard = !!el.closest('#boardArea');
  const needsHold = onBoard && e.pointerType !== 'mouse';
  drag = { id: el.dataset.id, el, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, pointerId: e.pointerId, active: false, ready: !needsHold, needsHold };
  if (needsHold) {
    const d = drag;
    d.holdTimer = setTimeout(() => {
      if (drag !== d || d.active || !canDrag(d.id)) return;
      d.ready = true;
      d.el.classList.add('lifted');
      haptics.fire('tick');
      highlightOrigin(d.id, true);
    }, HOLD_MS);
  }
});

// Once a board tile has lifted, stop the browser from scrolling under the finger.
document.addEventListener('touchmove', (e) => {
  if (drag && (drag.active || (drag.ready && drag.needsHold))) e.preventDefault();
}, { passive: false });

window.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.pointerId) return;
  drag.x = e.clientX;
  drag.y = e.clientY;
  if (!drag.active) {
    const dist = Math.hypot(drag.x - drag.x0, drag.y - drag.y0);
    if (!drag.ready) {
      // Moved before the hold finished: it's a scroll, not a drag.
      if (dist > SCROLL_SLOP) cancelPress();
      return;
    }
    if (dist < (drag.needsHold ? 3 : RACK_SLOP)) return;
    if (!canDrag(drag.id)) return cancelPress();
    beginDrag();
  }
  e.preventDefault();
  moveGhost();
});

function cancelPress() {
  if (!drag) return;
  clearTimeout(drag.holdTimer);
  drag.el.classList.remove('lifted');
  highlightOrigin(null);
  drag = null;
}

window.addEventListener('pointerup', (e) => {
  if (!drag || e.pointerId !== drag.pointerId) return;
  const d = drag;
  clearTimeout(d.holdTimer);
  const target = d.active ? hitTest(d.x, d.y) : null;
  drag = null;
  d.el.classList.remove('lifted');
  highlightOrigin(null);
  // The browser follows this with a 'click'. Because render() replaces the
  // tile's element, that click would land on the set behind it and read as
  // "put the selected tile here", so swallow it.
  swallowNextClick = true;
  if (d.active) {
    endDrag(d);
    if (target && moveWithCue(d.id, target)) selected = null;
    render();
  } else {
    onTapTile(d.id);
  }
});
let swallowNextClick = false;
// A new touch always starts fresh (a drag, for instance, is never followed by a click).
window.addEventListener('pointerdown', () => (swallowNextClick = false), true);
window.addEventListener('pointercancel', () => {
  // The browser took the touch for scrolling.
  if (drag?.active) endDrag(drag);
  cancelPress();
  render();
});

function beginDrag() {
  drag.active = true;
  drag.el.classList.remove('lifted');
  const r = drag.el.getBoundingClientRect();
  const ghost = drag.el.cloneNode(true);
  ghost.classList.remove('selected', 'drag-src', 'lifted');
  ghost.classList.add('ghost');
  ghost.style.setProperty('--tw', `${r.width}px`);
  ghost.style.width = `${r.width}px`;
  ghost.style.height = `${r.height}px`;
  document.body.appendChild(ghost);
  drag.ghost = ghost;
  drag.w = r.width;
  drag.h = r.height;
  drag.el.classList.add('drag-src');
  highlightOrigin(drag.id, true);
  cue(pickupCue());
  autoScroll();
}

/** Outline the set a tile originally came from (while it's lifted, dragged or selected). */
function highlightOrigin(id, on) {
  document.querySelectorAll('.set.origin-hint').forEach((el) => el.classList.remove('origin-hint'));
  if (!on || !work || !id) return;
  const key = work.origin[id];
  if (!key) return;
  document.querySelectorAll(`.set[data-key="${key}"]`).forEach((el) => el.classList.add('origin-hint'));
}

function moveGhost() {
  // Float the tile above the finger so you can see where it's going.
  drag.ghost.style.left = `${drag.x - drag.w / 2}px`;
  drag.ghost.style.top = `${drag.y - drag.h * 1.15}px`;
  showTarget(hitTest(drag.x, drag.y));
}

function endDrag(d) {
  d.ghost?.remove();
  d.el.classList.remove('drag-src');
  showTarget(null);
}

function autoScroll() {
  if (!drag?.active) return;
  const area = $('boardArea');
  const r = area.getBoundingClientRect();
  const edge = 48;
  if (drag.y > r.top && drag.y < r.top + edge) area.scrollTop -= 10;
  else if (drag.y < r.bottom && drag.y > r.bottom - edge) area.scrollTop += 10;
  requestAnimationFrame(autoScroll);
}

/**
 * What would a drop at (x, y) do? Uses the point the floating tile is hovering.
 * Near-misses snap to the closest set within a small margin; a drop on empty
 * space returns null, which puts the tile back where it was (it no longer
 * creates a new set, which used to scramble crowded boards).
 */
const SNAP_PX = 18;
function hitTest(x, y) {
  const py = y - (drag?.h ?? 0) * 0.6;
  const el = document.elementFromPoint(x, py) || document.elementFromPoint(x, y);
  if (el?.closest('#newSet')) return work ? { zone: 'new' } : null;
  if (el?.closest('#rackArea')) return { zone: 'rack', index: insertIndex($('rack'), x, py), el: $('rack') };
  if (!work) return null;
  let setEl = el?.closest('.set[data-set]');
  if (!setEl) {
    // Forgiving aim: the nearest set whose box (plus a margin) contains the point.
    let best = Infinity;
    for (const cand of document.querySelectorAll('#sets .set[data-set]')) {
      const r = cand.getBoundingClientRect();
      const dx = Math.max(r.left - x, 0, x - r.right);
      const dy = Math.max(r.top - py, 0, py - r.bottom);
      const d = Math.hypot(dx, dy);
      if (d <= SNAP_PX && d < best) {
        best = d;
        setEl = cand;
      }
    }
  }
  if (!setEl) return null;
  return { zone: 'set', set: Number(setEl.dataset.set), index: insertIndex(setEl, x, py), el: setEl };
}

function insertIndex(container, x, y) {
  const tiles = [...container.querySelectorAll(':scope > .tile:not(.hole)')];
  if (!tiles.length) return 0;
  let best = 0;
  let bestD = Infinity;
  tiles.forEach((t, i) => {
    const r = t.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const d = (x - cx) ** 2 + ((y - cy) * 2) ** 2;
    if (d < bestD) {
      bestD = d;
      best = x > cx ? i + 1 : i;
    }
  });
  return best;
}

function showTarget(t) {
  document.querySelectorAll('.drop-target').forEach((el) => el.classList.remove('drop-target'));
  const caret = $('caret');
  if (!t) return (caret.hidden = true);
  if (t.zone === 'new') {
    $('newSet').classList.add('drop-target');
    caret.hidden = true;
    return;
  }
  (t.zone === 'rack' ? $('rackArea') : t.el).classList.add('drop-target');
  const tiles = [...t.el.querySelectorAll(':scope > .tile:not(.hole)')];
  if (!tiles.length) return (caret.hidden = true);
  const ref = tiles[Math.min(t.index, tiles.length - 1)].getBoundingClientRect();
  const x = t.index >= tiles.length ? ref.right + 2 : ref.left - 4;
  Object.assign(caret.style, { left: `${x}px`, top: `${ref.top}px`, height: `${ref.height}px` });
  caret.hidden = false;
}

function onTapTile(id) {
  if (pending || !S) return;
  if (!selected) {
    if (canDrag(id)) {
      selected = id;
      cue(pickupCue());
    }
  } else if (selected === id) {
    selected = null;
  } else {
    const loc = locate(id);
    if (loc) moveWithCue(selected, loc.zone === 'set' ? { zone: 'set', set: loc.set, index: loc.index } : { zone: 'rack', index: loc.index });
    selected = null;
  }
  render();
}

// Taps on empty space: a set's background appends, the "new set" strip
// starts a set, the rack background returns the tile to the end of the rack.
game.addEventListener('click', (e) => {
  if (swallowNextClick) {
    swallowNextClick = false; // the tail end of a tile tap
    return;
  }
  if (!selected || e.target.closest('.tile, button')) return;
  let dest = null;
  if (e.target.closest('#newSet')) dest = { zone: 'new' };
  else if (e.target.closest('.set[data-set]')) dest = { zone: 'set', set: Number(e.target.closest('.set').dataset.set) };
  else if (e.target.closest('#rackArea')) dest = { zone: 'rack' };
  if (!dest) return;
  moveWithCue(selected, dest);
  selected = null;
  render();
});
$('info').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  if (b.dataset.act === 'split') {
    const before = boardSets().map((x) => x.slice());
    splitAt(selected);
    cue(editCue(before, boardSets()));
  }
  selected = null;
  render();
});

// ------------------------------------------------------------------ render

function render() {
  if (!S || drag?.active) return; // never rebuild the DOM under a finger; endDrag re-renders
  if (S.phase === 'lobby') return renderLobby();
  if (S.phase === 'roundOver') return renderOver();
  show('game');
  const mine = isMyTurn();
  const myPlace = placeOfMe();
  game.classList.toggle('my-turn', mine);
  game.classList.toggle('finished', myPlace != null);
  $('offline').hidden = conn.status === 'connected';

  const cur = S.currentPlayerId;
  const curBot = S.players.find((p) => p.id === cur)?.bot;
  const whose = curBot ? `${nameOf(cur)} (bot) is thinking…` : `${nameOf(cur)}'s turn`;
  $('turnText').textContent = myPlace != null ? `You finished ${ordinal(myPlace)}!` : mine ? 'Your turn' : whose;
  $('subText').textContent = myPlace != null
    ? `Watching · ${whose}`
    : mine
      ? (pending ? 'Checking with the table…' : S.hasMelded ? 'Play tiles, then commit' : `First meld: ${INITIAL_MELD_POINTS}+ points from your rack`)
      : `You're ${nameOf(S.you)} · ${S.hasMelded ? 'melded' : 'no meld yet'}`;
  renderFinishedStrip();
  const pend = S.settings.pendingTimer;
  if (pend != null) $('subText').textContent += ` · timer ${timerLabel(pend)} from next turn`;
  $('poolCount').textContent = S.poolCount;
  renderBoard();
  renderRack();
  renderInfo();

  $('commitBtn').disabled = !mine || pending || !changed();
  $('resetBtn').disabled = !mine || pending || !madeEdits();
  $('undoBtn').disabled = !mine || pending || !work || !WB.canUndo(work);
  $('drawBtn').disabled = !mine || pending;
  $('drawBtn').textContent = drawArmed ? 'Discard & draw?' : S.poolCount ? 'Draw' : 'Pass';
  $('drawBtn').classList.toggle('confirm', drawArmed);
  $('commitBtn').textContent = pending ? 'Checking…' : 'Commit';
  renderTimer();
}

function renderBoard() {
  const sets = boardSets();
  const flagged = new Set(errors.map((e) => (e.setIndex == null ? null : sentIndex[e.setIndex] ?? e.setIndex)).filter((i) => i != null));
  const vw = Math.min(window.innerWidth, 600);
  $('boardArea').style.setProperty('--tw', `${Math.max(28, Math.min(40, Math.floor((vw - 40) / 10.5)))}px`);
  if (!sets.length) {
    $('sets').innerHTML = `<div class="board-empty">${work ? 'The table is empty. Drag tiles from your rack to the strip below to start a set.' : 'The table is empty.'}</div>`;
    return;
  }
  const originOf = work && selected ? work.origin[selected] : null;
  const lastPlayed = new Set(S.lastPlay?.played ?? []);
  $('sets').innerHTML = sets.map((ids, i) => {
    if (!work) {
      const last = new Set(S.lastPlay?.played ?? []);
      return `<div class="set" data-set="${i}">${ids.map((id) => tileHtml(id, last.has(id) ? 'last' : '')).join('')}</div>`;
    }
    const key = work.keys[i];
    const a = ids.length ? analyzeSet(ids) : { valid: true };
    const bad = ids.length > 0 && (!a.valid || flagged.has(i));
    const tiles = ids.map((id) => {
      const from = WB.movedFrom(work, id);
      const cls = [work.origRack.has(id) ? 'mine' : '', selected === id ? 'selected' : '', from ? 'moved' : '', lastPlayed.has(id) ? 'last' : ''].join(' ');
      const html = tileHtml(id, cls);
      return from ? html.replace(/<\/div>$/, `<i class="from-tag" aria-label="from set ${from}">${from}</i></div>`) : html;
    }).join('');
    // Faint holes where tiles left this set, so you can see what was taken (and the set keeps its size).
    const holes = WB.holesFor(work, i).map((id) => tileHtml(id, 'hole').replace('data-id=', 'data-hole=')).join('');
    const tag = key === 'new' ? '' : `<span class="set-tag">${key}</span>`; // new sets sit at the end, untagged
    const badge = bad ? `<span class="bad-badge" title="${escapeHtml(a.reason || 'Rejected by the table')}">!</span>` : '';
    const cls = ['set', bad ? 'invalid' : '', ids.length ? '' : 'empty-slot', originOf && key === originOf ? 'origin-hint' : ''].join(' ');
    return `<div class="${cls}" data-set="${i}" data-key="${key}">${tag}${badge}${tiles}${holes}</div>`;
  }).join('');
}

function shortReason(r) {
  return r.replace(/^.*?: a set needs/, 'Needs').replace(/^.*?: groups need.*$/, 'Not a group or run');
}

function renderRack() {
  const rack = rackTiles();
  const vw = Math.min(window.innerWidth, 600);
  const perRow = rack.length > 21 ? 9 : rack.length > 14 ? 8 : 7; // shrink a little as the rack grows
  $('rackArea').style.setProperty('--tw', `${Math.max(32, Math.min(54, Math.floor((vw - 24 - 6 * (perRow - 1)) / perRow)))}px`);
  const fresh = new Set(prevRack.length ? rack.filter((id) => !prevRack.includes(id)) : []);
  if (work && prevRack.length) fresh.clear();
  $('rack').innerHTML = rack.length
    ? rack.map((id) => tileHtml(id, [selected === id ? 'selected' : '', fresh.has(id) ? 'fresh' : ''].join(' '))).join('')
    : placeOfMe() != null
      ? `<div class="rack-empty">You finished ${ordinal(placeOfMe())}! You can keep watching the table here.</div>`
      : '<div class="rack-empty">All your tiles are on the table. Commit to finish!</div>';
  $('rackCount').textContent = `${rack.length} tile${rack.length === 1 ? '' : 's'}`;
  if (!work) prevRack = rack.slice();
}

/** "Set B: needs at least 3 tiles (+1 more)" for sets that are currently invalid. */
function invalidSummary() {
  const bad = work.sets.map((ids, i) => ({ ids, i })).filter(({ ids }) => ids.length && !analyzeSet(ids).valid);
  if (!bad.length) return '';
  const first = bad[0];
  const key = work.keys[first.i];
  const label = key === 'new' ? 'A new set' : `Set ${key}`;
  return `${label}: ${shortReason(analyzeSet(first.ids).reason)}${bad.length > 1 ? ` (+${bad.length - 1} more)` : ''}`;
}

function renderInfo() {
  const parts = [];
  if (errors.length) {
    parts.push(`<ul class="errors">${errors.map((e) => `<li>${escapeHtml(e.message)}</li>`).join('')}</ul>`);
  } else if (flash) {
    parts.push(`<div class="note">${escapeHtml(flash)}</div>`);
  } else if (selected) {
    const loc = locate(selected);
    const canSplit = work && loc?.zone === 'set' && loc.index > 0;
    const from = work?.origin[selected];
    const where = !work ? 'Tap a rack spot to move it'
      : from ? (WB.movedFrom(work, selected) ? `From set ${from} · tap a spot to move it` : `In set ${from} · tap a spot to move it`)
      : 'From your rack · tap a spot to move it';
    parts.push(`<div class="toolbar">
      <span class="note">${where}</span>
      ${canSplit ? '<button class="chip" data-act="split">✂ Split here</button>' : ''}
      <button class="chip" data-act="cancel">Cancel</button></div>`);
  } else if (S.phase === 'playing' && S.lastPlay && (!work || S.hasMelded)) {
    const n = S.lastPlay.played.length;
    parts.push(`<div class="note">Last play: <b>${escapeHtml(S.lastPlay.playerId === S.you ? 'you' : nameOf(S.lastPlay.playerId))}</b> added ${n} tile${n === 1 ? '' : 's'} (ringed in yellow)</div>`);
  } else if (work && invalidSummary()) {
    parts.push(`<div class="note bad-note">${escapeHtml(invalidSummary())}</div>`);
  } else if (work && !S.hasMelded) {
    const pts = meldPointsFromRack(work.sets, [...work.origRack]);
    const pct = Math.min(100, (pts / INITIAL_MELD_POINTS) * 100);
    parts.push(`<div class="meld"><span>First meld <b>${pts}</b> / ${INITIAL_MELD_POINTS}</span><span class="meter ${pts >= INITIAL_MELD_POINTS ? 'ok' : ''}"><i style="width:${pct}%"></i></span></div>`);
  }
  $('info').innerHTML = parts.join('');
}

function renderTimer() {
  const el = $('timer');
  if (!S || S.phase !== 'playing' || remainingAtReceipt == null) return (el.hidden = true);
  const left = Math.max(0, remainingAtReceipt - (Date.now() - stateAt));
  const s = Math.ceil(left / 1000);
  el.hidden = false;
  el.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  el.classList.toggle('low', s <= 10 && isMyTurn());
}
setInterval(renderTimer, 250);

function playersList(extra) {
  return S.players.map((p) => `<li class="${p.id === S.you ? 'me' : ''}">${p.bot ? BOT_ICON : `<span class="dot ${S.online?.[p.id] ? 'on' : 'off'}"></span>`}${escapeHtml(p.name)}${p.bot ? ` <small class="muted">${p.bot === 'easy' ? 'easy bot' : 'bot'}</small>` : ''}<span class="right">${extra(p)}</span></li>`).join('');
}

function renderLobby() {
  work = null;
  prevRack = [];
  show('wait');
  $('waitIcon').className = 'spinner done';
  $('waitTitle').textContent = `You're in, ${nameOf(S.you)}!`;
  const t = S.settings.timer;
  $('waitText').textContent = `Waiting for the table to start the game.${t ? ` Turn timer: ${timerLabel(t)}.` : ''}` +
    (S.settings.strictJokers ? ' Strict joker rule: take a table joker only by swapping in the exact tile.' : ' Jokers on the table can be moved freely.');
  $('waitPlayers').innerHTML = playersList((p) => (p.score ? `${p.score} pts` : ''));
  $('leaveBtn').textContent = 'Leave';
}

const placeOfMe = () => {
  const i = (S?.finished || []).indexOf(S?.you);
  return i < 0 ? null : i + 1;
};
const medal = (place) => `<span class="medal m${place}">${ordinal(place)}</span>`;

/** Who has finished so far this round, and in what place. */
function renderFinishedStrip() {
  const el = $('finishedStrip');
  const done = S.phase === 'playing' ? S.finished || [] : [];
  el.hidden = !done.length;
  el.innerHTML = done.length
    ? `<span class="muted">Finished</span>${done.map((id, i) => `<span class="fin ${id === S.you ? 'me' : ''}">${medal(i + 1)}${escapeHtml(id === S.you ? 'You' : nameOf(id))}</span>`).join('')}`
    : '';
}

function renderOver() {
  work = null;
  prevRack = [];
  show('over');
  const r = S.result;
  const placements = resultPlacements(r, S.players);
  const mine = placements.find((p) => p.id === S.you);
  $('overTitle').textContent = mine?.place === 1 ? 'You won the round! 🎉' : `You finished ${ordinal(mine?.place ?? placements.length)}`;
  const d = r.deltas[S.you] ?? 0;
  $('overText').textContent = `${d > 0 ? '+' : ''}${d} points this round${mine?.place === 1 ? '' : ` · ${nameOf(r.winnerId)} took the points`}.`;
  const byId = Object.fromEntries(S.players.map((p) => [p.id, p]));
  $('overScores').innerHTML = placements.map((pl) => {
    const p = byId[pl.id];
    const dd = r.deltas[pl.id] ?? 0;
    return `<li class="${pl.id === S.you ? 'me' : ''}">${medal(pl.place)}${p.bot ? BOT_ICON : ''}${escapeHtml(p.name)}<span class="right">${dd > 0 ? '+' : ''}${dd} · ${p.score} pts</span></li>`;
  }).join('');
}

window.addEventListener('resize', () => render());

// Block pinch-zoom and double-tap zoom (iOS ignores user-scalable=no).
document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('dblclick', (e) => e.preventDefault(), { passive: false });
document.addEventListener('touchmove', (e) => {
  if (e.touches.length > 1) e.preventDefault();
}, { passive: false });

// ------------------------------------------------------------------ your-turn flash & settings

let flashTimer2 = null;
/** Full-screen flash + big banner, so "your turn" is obvious even when muted. */
function flashYourTurn(text = 'Your turn') {
  const f = $('turnFlash');
  f.querySelector('.turn-flash-banner').textContent = text;
  f.hidden = false;
  f.classList.remove('go');
  void f.offsetWidth;
  f.classList.add('go');
  clearTimeout(flashTimer2);
  flashTimer2 = setTimeout(() => (f.hidden = true), 1900);
}

function renderToggles() {
  for (const b of document.querySelectorAll('[data-toggle="sound"]')) {
    b.setAttribute('aria-pressed', String(!sfx.muted));
    b.classList.toggle('off', sfx.muted);
    b.title = sfx.muted ? 'Sound off' : 'Sound on';
    const label = b.querySelector('.lbl');
    if (label) label.textContent = sfx.muted ? 'Sound off' : 'Sound on';
  }
  for (const b of document.querySelectorAll('[data-toggle="haptics"]')) {
    b.setAttribute('aria-pressed', String(haptics.enabled));
    b.classList.toggle('off', !haptics.enabled);
    b.title = haptics.enabled ? 'Vibration on' : 'Vibration off';
    const label = b.querySelector('.lbl');
    if (label) label.textContent = haptics.enabled ? 'Vibration on' : 'Vibration off';
  }
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-toggle]');
  if (!b) return;
  if (b.dataset.toggle === 'sound') {
    sfx.setMuted(!sfx.muted);
    unlockAudio();
    if (!sfx.muted) sfx.play('drop');
  } else {
    haptics.setEnabled(!haptics.enabled);
    haptics.fire('tick');
  }
  renderToggles();
});
renderToggles();

// Test hook for the offline bench / automated tests only.
if (params.get('net') === 'local') window.__phone = { sfx, haptics, get work() { return work; } };

setupInstallTip({ storageKey: `${APP_ID}:install-tip` });
initJoin();
