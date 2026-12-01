/**
 * Rituals fork, train 27 (2026-11-30): direct mode for a conversation between
 * two friends.
 *
 * A friend conversation's ticket carries `kind:"friend"` and `peer` (the
 * friend's first name). The ticket is cleared after the claim, so this module
 * remembers `{kind, peer}` per Space server id in this browser's own local
 * store, refreshed by every open (each open brings a fresh ticket). A ticket
 * without `kind` removes the entry, so a task Space looks exactly as before.
 * The store is local to this device, holds no message text, and goes with the
 * rest of local storage when the Space identity is wiped.
 *
 * In a direct Space the chat shows no channel header and no channel sidebar
 * trigger, the composer says "Message <peer>", and a line this device cannot
 * decrypt says so plainly.
 */
import { sanitizeSpacePeer } from './ritualsSpace';

export const DIRECT_SPACES_KEY = 'rituals_space_direct';
const DIRECT_EVENT = 'rituals:space-direct';
const MAX_ENTRIES = 200;

/** Shown in a direct Space for a line sent before this device joined. */
export const DIRECT_RECOVERY_PLACEHOLDER =
  "This was sent before this device joined the conversation, so it can't be shown here.";

/** Train 28: one line for a run of such lines in a direct Space. */
export const DIRECT_RECOVERY_RUN_PLACEHOLDER =
  "Earlier messages were sent before this device joined, so they can't be shown here.";

function readAll() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(DIRECT_SPACES_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeAll(entries) {
  try {
    const ids = Object.keys(entries);
    if (ids.length === 0) {
      window.localStorage.removeItem(DIRECT_SPACES_KEY);
    } else {
      // Newest first; the oldest entries fall off past the cap.
      const kept = ids
        .sort((a, b) => (Number(entries[b]?.at) || 0) - (Number(entries[a]?.at) || 0))
        .slice(0, MAX_ENTRIES);
      const out = {};
      for (const id of kept) out[id] = entries[id];
      window.localStorage.setItem(DIRECT_SPACES_KEY, JSON.stringify(out));
    }
  } catch {
    // Storage unavailable: the Space shows as a task Space on this load.
  }
}

/**
 * Records what a fresh ticket says about the Space it opened: a friend
 * conversation (`kind:"friend"`) is remembered with its peer name; any other
 * ticket removes the entry.
 *
 * @param {string} serverId
 * @param {{ kind?: string, peer?: string }|null|undefined} hints
 * @param {number} [now]
 */
export function rememberDirectSpace(serverId, hints, now = Date.now()) {
  if (typeof serverId !== 'string' || !serverId) return;
  const entries = readAll();
  if (hints?.kind === 'friend') {
    const peer = sanitizeSpacePeer(hints.peer);
    entries[serverId] = { kind: 'friend', ...(peer ? { peer } : {}), at: now };
  } else if (Object.prototype.hasOwnProperty.call(entries, serverId)) {
    delete entries[serverId];
  } else {
    return;
  }
  writeAll(entries);
  try {
    window.dispatchEvent(new CustomEvent(DIRECT_EVENT, { detail: { serverId } }));
  } catch {
    // No window events: readers pick it up on their next render.
  }
}

/**
 * @param {string|null|undefined} serverId
 * @returns {{ kind: 'friend', peer?: string }|null} the direct Space entry, if any
 */
export function readDirectSpace(serverId) {
  if (typeof serverId !== 'string' || !serverId) return null;
  const entry = readAll()[serverId];
  if (!entry || entry.kind !== 'friend') return null;
  const peer = sanitizeSpacePeer(entry.peer);
  return peer ? { kind: 'friend', peer } : { kind: 'friend' };
}

/**
 * @param {(serverId: string) => void} listener
 * @returns {() => void}
 */
export function subscribeDirectSpaces(listener) {
  if (typeof window === 'undefined') return () => {};
  const handler = (event) => listener(String(event?.detail?.serverId ?? ''));
  window.addEventListener(DIRECT_EVENT, handler);
  return () => window.removeEventListener(DIRECT_EVENT, handler);
}

/**
 * The composer placeholder in a direct Space: "Message <peer>", with no
 * "/ commands" hint, on every screen size.
 *
 * @param {string|undefined} peer
 * @returns {string}
 */
export function directComposerPlaceholder(peer) {
  const name = sanitizeSpacePeer(peer);
  return name ? `Message ${name}` : 'Write a message';
}
