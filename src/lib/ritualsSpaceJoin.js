/**
 * Rituals fork, train 27 (2026-11-30): tell the Rituals host when this device
 * holds a Space's text group, and join Spaces in the background.
 *
 * A device can only read what was sent after it joined a conversation's MLS
 * group. Rituals has every device join each friend conversation before anyone
 * writes, and needs to know when that happened. Two paths report it:
 *
 * - Normal open (SpacePage -> chat): SpacePage calls expectSpaceJoined before
 *   it shows the chat; the chat's own group step (useMLS ensureChannelGroup,
 *   unchanged) then reports through reportSpaceChannelGroup. Once per open the
 *   host hears `{type:"joined", device}` on success. A failure sends nothing:
 *   the chat stays and joins lazily on the first message, as before, and the
 *   page's `error` message stays reserved for terminal screens.
 * - Quiet join page (SpacePage with a `quiet:true` ticket): createQuietJoiner
 *   claims each ticket and joins its text group with joinSpaceTextGroup, one at
 *   a time, answering `{type:"joined", device, n}` or
 *   `{type:"join-failed", reason}`.
 *
 * Nothing here makes, changes or checks keys, groups, commits or messages: the
 * group step calls the same mlsGroup functions the chat calls. `device` is the
 * first 16 hex characters of SHA-256 of "<hush user id>:<device id>": it
 * changes when this device's Space identity is wiped and says nothing else.
 * No ticket, key or message text is logged.
 */
import { postToRitualsHost } from './ritualsSpace';
import * as mlsGroupLib from './mlsGroup';
import * as mlsStoreLib from './mlsStore';
import * as hushCryptoLib from './hushCrypto';
import * as apiLib from './api';
import { withChannelMLSMutex, textChannelKey } from './channelMLSMutex';

/**
 * @param {string} userId - this device's Space (hush) user id
 * @param {string} deviceId - this device's id (useAuth getDeviceId)
 * @returns {Promise<string>} 16 lower-case hex characters
 */
export async function spaceDeviceTag(userId, deviceId) {
  if (typeof userId !== 'string' || !userId || typeof deviceId !== 'string' || !deviceId) {
    throw Object.assign(new Error('no device identity'), { code: 'no_identity' });
  }
  const bytes = new TextEncoder().encode(`${userId}:${deviceId}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (let i = 0; i < 8; i++) hex += digest[i].toString(16).padStart(2, '0');
  return hex;
}

// ── Normal open ─────────────────────────────────────────────────────────────

/** @type {{ serverId: string, userId: string, deviceId: string }|null} */
let expected = null;

/**
 * SpacePage, right before it shows the chat of a claimed Space: the next
 * group result for a text channel of `serverId` is reported to the host once.
 * A newer open replaces an older expectation that never reported.
 *
 * @param {{ serverId: string, userId: string, deviceId: string }} open
 */
export function expectSpaceJoined({ serverId, userId, deviceId }) {
  if (typeof serverId !== 'string' || !serverId) return;
  expected = { serverId, userId, deviceId };
}

/** Tests only. */
export function resetSpaceJoinedExpectation() {
  expected = null;
}

/**
 * The chat's group step finished for `channelId` of `serverId`. When an open
 * expects it, the host hears `joined` (ok) once; a failure (not ok) ends the
 * expectation and sends nothing. Anything else is ignored.
 *
 * @param {{ serverId: string, channelId: string, ok: boolean, post?: (message: object) => void }} result
 * @returns {Promise<'joined'|'failed'|'ignored'>}
 */
export async function reportSpaceChannelGroup({ serverId, channelId, ok, post = postToRitualsHost }) {
  if (!expected || !serverId || serverId !== expected.serverId || !channelId) return 'ignored';
  const open = expected;
  expected = null;
  if (ok !== true) return 'failed';
  let device;
  try {
    device = await spaceDeviceTag(open.userId, open.deviceId);
  } catch {
    return 'failed';
  }
  post({ type: 'joined', device });
  return 'joined';
}

// ── Quiet join ──────────────────────────────────────────────────────────────

function codedError(code) {
  return Object.assign(new Error(code), { code });
}

/**
 * Joins (or, as the first member, creates) the MLS group of one text channel
 * on this device: the same steps as the chat's ensureChannelGroup, under the
 * same per-channel mutex, without fetching or showing any message. A channel
 * this device already holds is caught up and given the split check
 * (mlsGroup.repairSplitChannelGroup, train 29): 'joined' when that repaired
 * it, 'already' otherwise. Rejects unless the group epoch is stored afterwards.
 *
 * @param {{ userId: string, deviceId: string, token: string, baseUrl?: string, channelId: string, _deps?: object }} input
 * @returns {Promise<'joined'|'already'>}
 */
export async function joinSpaceTextGroup({ userId, deviceId, token, baseUrl = '', channelId, _deps }) {
  const mlsGroup = _deps?.mlsGroup ?? mlsGroupLib;
  const mlsStore = _deps?.mlsStore ?? mlsStoreLib;
  const hushCrypto = _deps?.hushCrypto ?? hushCryptoLib;
  const api = _deps?.api ?? apiLib;
  if (!userId || !deviceId || !token || !channelId) throw codedError('no_identity');
  const db = await mlsStore.openStore(userId, deviceId);
  const credential = await mlsStore.getCredential(db);
  if (!credential) throw codedError('no_credential');
  const deps = { db, token, credential, mlsStore, hushCrypto, api, baseUrl };
  let outcome = 'already';
  await withChannelMLSMutex(textChannelKey(channelId), async () => {
    const epoch = await mlsStore.getGroupEpoch(db, channelId);
    if (epoch != null) {
      // Train 29 (C2): a device left in a private epoch-0 group by a creation
      // race repairs itself here. Best effort: a held group stays 'already'.
      try {
        await mlsGroup.catchupCommits(deps, channelId);
      } catch (err) {
        console.warn('[ritualsSpaceJoin] catch-up before the split check failed', {
          channelId,
          reason: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      if (await mlsGroup.repairSplitChannelGroup(deps, channelId)) outcome = 'joined';
      return;
    }
    await mlsGroup.joinOrCreateChannelGroup(deps, channelId);
    outcome = 'joined';
  });
  const after = await mlsStore.getGroupEpoch(db, channelId);
  if (after == null) throw codedError('not_joined');
  return outcome;
}

/** Short codes a failed quiet join answers with. */
export const QUIET_JOIN_REASONS = Object.freeze([
  'busy', 'locked', 'timeout', 'other_tab', 'not_quiet', 'no_identity', 'no_credential', 'no_channel', 'not_joined',
  'expired', 'revoked', 'full', 'used', 'seat_conflict', 'banned', 'invalid', 'unavailable', 'network',
]);

/**
 * @param {unknown} err
 * @param {(err: unknown) => string} classify - maps claim/registration errors (classifySpaceError)
 * @returns {string} one of QUIET_JOIN_REASONS
 */
export function quietJoinReason(err, classify) {
  const code = typeof err?.code === 'string' ? err.code : '';
  if (QUIET_JOIN_REASONS.includes(code) && code !== 'network') return code;
  const classified = typeof classify === 'function' ? classify(err) : 'network';
  return QUIET_JOIN_REASONS.includes(classified) ? classified : 'network';
}

/** Thrown by a run that reloads the page instead of answering. */
export const QUIET_JOIN_RELOADING = 'reloading';

/** How long one quiet join may take before the host hears `timeout`. */
export const QUIET_JOIN_RUN_TIMEOUT_MS = 25_000;

/**
 * One background joiner per quiet page. `run(ticket)` claims and joins and
 * resolves with this device's tag; the joiner answers the host. One at a time:
 * a ticket that arrives while one runs (or while the page is still setting up
 * this device) is answered `join-failed` with `busy`. `n` counts this page's
 * successful joins.
 *
 * A run that has not settled after `timeoutMs` is answered `timeout`. The
 * joiner stays busy until that run really settles (a group step is never cut
 * off and two runs never overlap), and the late result is not answered: one
 * ticket gets one answer.
 *
 * @param {{ run: (ticket: string) => Promise<{ device: string }>, post?: (message: object) => void,
 *   classify?: (err: unknown) => string, timeoutMs?: number }} options
 */
export function createQuietJoiner({ run, post = postToRitualsHost, classify, timeoutMs = QUIET_JOIN_RUN_TIMEOUT_MS }) {
  let running = false;
  let held = false;
  let count = 0;

  const answerFailure = (reason) => post({ type: 'join-failed', reason });

  return {
    /** The page is setting up this device (identity, unlock): further tickets are busy. */
    hold() {
      held = true;
    },
    release() {
      held = false;
    },
    get busy() {
      return running || held;
    },
    get count() {
      return count;
    },
    /** Answers a failure that happened before any run (setup, watchdog). */
    fail(reason) {
      answerFailure(QUIET_JOIN_REASONS.includes(reason) ? reason : 'network');
    },
    /**
     * @param {string} ticket
     * @returns {Promise<'joined'|'failed'|'busy'|'reloading'>}
     */
    async submit(ticket) {
      if (running || held) {
        answerFailure('busy');
        return 'busy';
      }
      running = true;
      const settled = (async () => {
        try {
          const { device } = await run(ticket);
          return { ok: true, device };
        } catch (err) {
          return { ok: false, err };
        }
      })();
      // Registered before the race below, so `running` is already false when
      // the answer goes out. A reloading run stays busy until the reload.
      void settled.then((result) => {
        if (result.ok || result.err?.code !== QUIET_JOIN_RELOADING) running = false;
      });
      let timer = null;
      const timedOut = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      });
      const first = await Promise.race([settled, timedOut]);
      clearTimeout(timer);
      if (first.timedOut) {
        answerFailure('timeout');
        return 'failed';
      }
      if (first.ok) {
        count += 1;
        post({ type: 'joined', device: first.device, n: count });
        return 'joined';
      }
      if (first.err?.code === QUIET_JOIN_RELOADING) return 'reloading';
      answerFailure(quietJoinReason(first.err, classify));
      return 'failed';
    },
  };
}
