// Seat matching for people who come back on a "new" device identity.
//
// A phone normally rejoins its seat with the client id it keeps in
// localStorage. Some things give a phone a fresh id even though it's the same
// person: on iPhone, an app added to the home screen has its own storage,
// separate from Safari's; clearing website data does it too, and so does
// switching browsers. To keep those players from being locked out of a game
// in progress, someone joining with the same name as a seat whose phone is
// currently disconnected takes that seat back (racks and places intact).
// It's a living-room game, so matching by name is a reasonable trade-off.

export const normName = (n) => String(n ?? '').replace(/\s+/g, ' ').trim().slice(0, 16).toLowerCase();

/**
 * The seat a newcomer called `name` may take over, or null.
 * @param {{id: string, name: string, bot?: string}[]} players
 * @param {string} name
 * @param {(playerId: string) => boolean} isConnected
 */
export function reclaimableSeat(players, name, isConnected) {
  const want = normName(name);
  if (!want) return null;
  const p = players.find((p) => !p.bot && normName(p.name) === want && !isConnected(p.id));
  return p ? p.id : null;
}
