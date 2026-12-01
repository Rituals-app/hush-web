// @ts-check
/**
 * MLS group lifecycle manager.
 *
 * This module wraps the StorageProvider-backed WASM calls (hushCrypto.js) with:
 *   - preload: load IDB StorageProvider state into sync cache before WASM calls
 *   - flush: persist updated sync cache back to IDB after WASM calls
 *   - server round-trips: POST commits, GET GroupInfo, etc. via api.js
 *
 * All functions are stateless - all state lives in IndexedDB (via mlsStore/StorageProvider).
 * Dependencies are injected via a `deps` object for testability.
 *
 * deps shape:
 *   { db: IDBDatabase, credential: { signingPrivateKey, signingPublicKey, credentialBytes },
 *     token: string, mlsStore, hushCrypto, api, wsClient? }
 */

import { forgetTranscriptEntries } from './transcriptVault';

/**
 * @typedef {object} MlsCredential
 * @property {Uint8Array} signingPrivateKey
 * @property {Uint8Array} signingPublicKey
 * @property {Uint8Array} credentialBytes
 */

/**
 * The subset of the instance API surface that MLS group operations call.
 * Narrow on purpose (interface segregation): naming any method here that does
 * not exist on the bound api object is a compile-time error at the call site.
 * Signatures are intentionally loose for this first typing pass; tightening
 * arity is tracked under the instanceApi typedef work.
 *
 * @typedef {object} MlsInstanceApi
 * @property {(...args: any[]) => Promise<any>} getMLSGroupInfo
 * @property {(...args: any[]) => Promise<any>} putMLSGroupInfo
 * @property {(...args: any[]) => Promise<any>} postMLSCommit
 * @property {(...args: any[]) => Promise<any>} getMLSCommitsSinceEpoch
 * @property {(...args: any[]) => Promise<any>} getGuildMetadataGroupInfo
 * @property {(...args: any[]) => Promise<any>} putGuildMetadataGroupInfo
 * @property {(...args: any[]) => Promise<any>} getMLSVoiceGroupInfo
 * @property {(...args: any[]) => Promise<any>} putMLSVoiceGroupInfo
 * @property {(...args: any[]) => Promise<any>} postMLSVoiceCommit
 */

/**
 * Injected dependencies for MLS group operations. Each facade is the real
 * module/object passed at the call sites in useMLS.js / useRoom.js, so a typo in
 * a binding name (e.g. exportGroupInfo vs exportGroupInfoBytes) surfaces as a
 * compile-time error instead of a runtime crash. See HUSHHQ-97 / HUSHHQ-102.
 *
 * @typedef {object} MlsDeps
 * @property {IDBDatabase} db
 * @property {string} token
 * @property {typeof import('./mlsStore')} mlsStore
 * @property {typeof import('./hushCrypto')} hushCrypto
 * @property {MlsInstanceApi} api
 * @property {MlsCredential | null} [credential]
 * @property {string} [baseUrl]
 * @property {{ send: (type: string, payload: any) => void }} [wsClient]
 * @property {(ms: number) => Promise<void>} [sleep] - test seam for retry backoff
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Encodes a channel UUID to the UTF-8 bytes used as the MLS group ID.
 * @param {string} channelId
 * @returns {Uint8Array}
 */
function channelIdToBytes(channelId) {
  return new TextEncoder().encode(channelId);
}

/**
 * Encodes a channel UUID to the UTF-8 bytes used as the voice MLS group ID.
 * The "voice:" prefix namespaces voice groups away from text channel groups
 * in StorageProvider/IndexedDB to prevent key collisions.
 *
 * @param {string} channelId
 * @returns {Uint8Array}
 */
export function voiceChannelIdToBytes(channelId) {
  return new TextEncoder().encode(`voice:${channelId}`);
}

/**
 * Converts a Uint8Array to a base64 string.
 * @param {Uint8Array} u8
 * @returns {string}
 */
function toBase64(u8) {
  let bin = '';
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin);
}

/**
 * Converts a base64 string to a Uint8Array.
 * @param {string} b64
 * @returns {Uint8Array}
 */
function fromBase64(b64) {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}

/**
 * Encodes member identity strings (`userId:deviceId`) as the base64 byte
 * strings hushCrypto.removeMembers expects. The WASM binding base64-decodes
 * each entry and matches it against the leaf credential identity, which is the
 * UTF-8 bytes of the identity (hush-crypto credential.rs / wasm.rs). Passing the
 * raw string makes the decode fail on the first `-` of a UUID (HUSHHQ-105).
 * @param {string[]} identities
 * @returns {string} JSON array of base64-encoded identity byte strings
 */
function encodeMemberIdentitiesJson(identities) {
  const enc = new TextEncoder();
  return JSON.stringify(identities.map((id) => toBase64(enc.encode(id))));
}

/**
 * Extracts a string message from an unknown thrown value without assuming Error.
 * @param {unknown} err
 * @returns {string}
 */
function errorText(err) {
  return String(/** @type {any} */ (err)?.message ?? err);
}

/**
 * Extracts credential fields from a deps object.
 * Throws if no credential is available.
 * @param {MlsDeps} deps
 * @returns {{ sigPriv: Uint8Array, sigPub: Uint8Array, credBytes: Uint8Array }}
 */
function getCredFields(deps) {
  const cred = deps.credential;
  if (!cred) throw new Error('[mlsGroup] No credential available - run uploadKeyPackagesAfterAuth first');
  return {
    sigPriv: cred.signingPrivateKey,
    sigPub: cred.signingPublicKey,
    credBytes: cred.credentialBytes,
  };
}

/**
 * Finalise an External Commit locally so the joining device has usable group
 * state at the committed epoch.
 *
 * @param {MlsDeps} deps
 * @param {Uint8Array} groupIdBytes
 * @param {Uint8Array} sigPriv
 * @param {Uint8Array} sigPub
 * @param {Uint8Array} credBytes
 * @returns {Promise<{ groupInfoBytes: Uint8Array, epoch: number }>}
 */
async function mergeExternalCommit(deps, groupIdBytes, sigPriv, sigPub, credBytes) {
  const { db, mlsStore, hushCrypto } = deps;

  await mlsStore.preloadGroupState(db);
  const mergeResult = await hushCrypto.mergePendingCommit(groupIdBytes, sigPriv, sigPub, credBytes);
  await mlsStore.flushStorageCache(db);

  return mergeResult;
}

// ---------------------------------------------------------------------------
// Rituals fork (2026-11-05): compare-and-set commit wire (LANE-EF-WIRE D10–D13,
// D19, D20). A commit is posted with the epoch it creates (`builtOn + 1`) and
// `parentEpoch = builtOn`; live servers ignore `parentEpoch`/`removes`.
// ---------------------------------------------------------------------------

const MAX_COMMIT_ATTEMPTS = 3;
const EVICTION_REJOIN_WINDOW_MS = 60_000;
const ABSENT_MEMBER_RE = /already removed|not.*member|unknown member/i;
/** @type {Map<string, number>} channelId -> last eviction re-join (ms) */
const evictionRejoinAt = new Map();

/** @param {number} ms */
function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** @param {MlsDeps} deps @param {number} min @param {number} max */
function backoff(deps, min, max) {
  return (deps.sleep ?? defaultSleep)(min + Math.floor(Math.random() * (max - min + 1)));
}

/** @param {unknown} err */
function isEpochConflict(err) {
  const e = /** @type {{ status?: number, code?: string } | null} */ (err);
  return e?.status === 409 || e?.code === 'epoch_conflict';
}

/** @param {unknown} err */
function isEvictionError(err) {
  const message = errorText(err);
  return /UseAfterEviction|AfterEviction|after eviction|evicted/i.test(message);
}

/** Test seam: forget the per-channel eviction re-join bound. */
export function resetEvictionRejoinBound() {
  evictionRejoinAt.clear();
}

/**
 * Post a member commit (add, remove, self-update) with the post-commit epoch,
 * merge it, record the epoch and refresh the server's GroupInfo, mirroring
 * joinChannelGroup. A failed PUT is logged only: the commit already carried
 * group info.
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @param {Uint8Array} channelIdBytes
 * @param {{ commitBytes: Uint8Array, groupInfoBytes: Uint8Array, epoch: number }} result
 * @param {Array<{ userId: string, deviceId: string }>} [removes]
 */
async function postAndMergeCommit(deps, channelId, channelIdBytes, result, removes) {
  const { db, token, mlsStore, hushCrypto, api } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const builtOn = Number(result.epoch);

  await api.postMLSCommit(
    token,
    channelId,
    toBase64(result.commitBytes),
    toBase64(result.groupInfoBytes),
    builtOn + 1,
    removes?.length ? { parentEpoch: builtOn, removes } : { parentEpoch: builtOn }
  );

  await mlsStore.preloadGroupState(db);
  const mergeResult = await hushCrypto.mergePendingCommit(channelIdBytes, sigPriv, sigPub, credBytes);
  await mlsStore.flushStorageCache(db);
  if (mergeResult.epoch !== builtOn + 1) {
    console.warn('[mlsGroup] mls_epoch_mismatch', { channelId, expected: builtOn + 1, merged: mergeResult.epoch });
  }
  await mlsStore.setGroupEpoch(db, channelId, mergeResult.epoch);
  if (mergeResult.groupInfoBytes?.length) {
    try {
      await api.putMLSGroupInfo(token, channelId, toBase64(mergeResult.groupInfoBytes), mergeResult.epoch);
    } catch (err) {
      console.warn('[mlsGroup] mls_group_info_put_failed', { channelId, reason: errorText(err) });
    }
  }
  return mergeResult;
}

/**
 * Catch up; if that throws, drop the local group and re-join externally.
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 */
async function catchupOrRejoin(deps, channelId) {
  try {
    await catchupCommits(deps, channelId);
  } catch (err) {
    console.warn('[mlsGroup] catch-up failed; re-joining channel group', { channelId, reason: errorText(err) });
    await deps.mlsStore.deleteGroupEpoch(deps.db, channelId);
    await joinChannelGroup(deps, channelId);
  }
}

/**
 * Drop local group state after an eviction error and re-join, at most once
 * per channel per 60 s. The server answers GroupInfo only to current channel
 * members, so a person who was really removed gets a refusal here and the
 * original eviction error stands; only someone the server still admits (a
 * same-device re-add) re-joins.
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @returns {Promise<boolean>} true when re-joined
 */
async function rejoinAfterEviction(deps, channelId) {
  const now = Date.now();
  const last = evictionRejoinAt.get(channelId);
  if (last != null && now - last < EVICTION_REJOIN_WINDOW_MS) return false;
  evictionRejoinAt.set(channelId, now);
  try {
    await deps.mlsStore.deleteGroupEpoch(deps.db, channelId);
    // Join only, never create: an evicted leaf must not found a new group.
    await joinChannelGroup(deps, channelId);
    return (await deps.mlsStore.getGroupEpoch(deps.db, channelId)) != null;
  } catch (err) {
    console.warn('[mlsGroup] re-join after eviction refused', { channelId, reason: errorText(err) });
    return false;
  }
}

/**
 * Returns true when a send failure can be recovered by re-joining the
 * channel via the existing missing-group desync path.
 *
 * SECURITY: `UseAfterEviction` and any "evicted" / "after eviction"
 * variant must NOT be treated as recoverable. Eviction is a server-
 * authoritative authorization/state boundary — a removed MLS leaf
 * silently rejoining via send recovery would re-grant access that
 * the group has already taken away. Eviction errors must propagate
 * to the caller so the UI can surface a real failure and the user
 * must obtain a new invite to rejoin. Legitimate recovery remains
 * for "Group not found" desyncs.
 *
 * CORE-INVARIANTS - MLS, Messages, and Realtime Catch-up +
 * Authentication, Vault, and Device Identity.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
function canRecoverMessageSend(err) {
  const message = errorText(err);
  const lowerMessage = message.toLowerCase();
  // Fail closed on every eviction-shaped error. Checked BEFORE the
  // recoverable match so an upstream wrap like
  // `GroupStateError(UseAfterEviction): Group not found` cannot
  // sneak through the recovery branch.
  if (
    message.includes('UseAfterEviction')
    || lowerMessage.includes('aftereviction')
    || lowerMessage.includes('after eviction')
    || lowerMessage.includes('evicted')
  ) {
    return false;
  }
  return message.includes('Group not found');
}

/**
 * Create an MLS application message for an already-joined channel group.
 *
 * @param {MlsDeps} deps
 * @param {Uint8Array} channelIdBytes
 * @param {Uint8Array} sigPriv
 * @param {Uint8Array} sigPub
 * @param {Uint8Array} credBytes
 * @param {string} plaintext
 * @returns {Promise<{ messageBytes: Uint8Array }>}
 */
async function createChannelMessage(deps, channelIdBytes, sigPriv, sigPub, credBytes, plaintext) {
  const { db, mlsStore, hushCrypto } = deps;
  await mlsStore.preloadGroupState(db);
  const result = await hushCrypto.createMessage(
    channelIdBytes,
    sigPriv,
    sigPub,
    credBytes,
    new TextEncoder().encode(plaintext)
  );
  await mlsStore.flushStorageCache(db);
  return result;
}

// ---------------------------------------------------------------------------
// Group creation / join
// ---------------------------------------------------------------------------

/** @param {unknown} err */
function isGroupExistsError(err) {
  const msg = errorText(err);
  return msg.includes('GroupAlreadyExists') || msg.includes('already exists');
}

/**
 * Create a new MLS group for a channel.
 * Called when the current user creates the channel (they are the initial member).
 * Stores GroupInfo on the server and records the epoch locally.
 *
 * Rituals fork, train 29 (C1): two devices that reach a new channel together
 * each create an epoch-0 group with the same id, and the server keeps one
 * GroupInfo. After the PUT the creator reads the GroupInfo back: its own bytes
 * mean it holds the group; other bytes mean another device's group is the
 * group, so it drops its own and joins that one by external commit (then
 * `groupInfoBytes` is null and `epoch` is the joined epoch). A failed read-back
 * keeps today's behaviour (repairSplitChannelGroup looks again later).
 * Refinement: when the server's other bytes are at epoch >= 1 and contain this
 * device's 32-byte signing public key, another device already joined this
 * device's group, so it keeps the group, stores epoch 0 and catches up once
 * (a failing catch-up is logged, never fatal; `epoch` is the stored epoch after
 * it). Other bytes at epoch 0, without the key, or with no numeric epoch are
 * never this device's group: drop and join as above.
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @returns {Promise<{ groupInfoBytes: Uint8Array | null, epoch: number }>}
 */
export async function createChannelGroup(deps, channelId) {
  const { db, token, mlsStore, hushCrypto, api, baseUrl = '' } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const channelIdBytes = channelIdToBytes(channelId);

  await mlsStore.preloadGroupState(db);
  let result;
  try {
    result = await hushCrypto.createGroup(channelIdBytes, sigPriv, sigPub, credBytes);
  } catch (err) {
    // Train 29: a create that died before its PUT leaves a local group and no
    // epoch row. Drop that leftover and create once more.
    if (!isGroupExistsError(err) || (await mlsStore.getGroupEpoch(db, channelId)) != null) throw err;
    console.warn('[mlsGroup] mls_create_leftover_dropped', { channelId });
    await mlsStore.deleteGroupStorage(db, channelIdBytes);
    await mlsStore.preloadGroupState(db);
    result = await hushCrypto.createGroup(channelIdBytes, sigPriv, sigPub, credBytes);
  }
  await mlsStore.flushStorageCache(db);

  if (!result.groupInfoBytes || result.groupInfoBytes.length === 0) {
    throw new Error(
      `[mlsGroup] createGroup returned empty groupInfoBytes for channel ${channelId}` +
      ` (type=${typeof result.groupInfoBytes}, epoch=${result.epoch})`
    );
  }

  const sent = toBase64(result.groupInfoBytes);
  await api.putMLSGroupInfo(token, channelId, sent, result.epoch, baseUrl);

  let kept = null;
  try {
    kept = await api.getMLSGroupInfo(token, channelId, baseUrl);
  } catch (err) {
    console.warn('[mlsGroup] mls_create_read_back_failed', { channelId, reason: errorText(err) });
  }
  if (kept?.groupInfo && kept.groupInfo !== sent) {
    const keptEpoch = kept.epoch == null ? NaN : Number(kept.epoch);
    if (
      Number.isFinite(keptEpoch) && keptEpoch >= 1
      && sigPub?.length === SIGNING_PUBLIC_KEY_BYTES
      && includesBytes(fromBase64(kept.groupInfo), sigPub)
    ) {
      // Another device joined THIS group between the PUT and the read-back.
      console.warn('[mlsGroup] mls_create_already_joined; keeping the group and catching up', { channelId, keptEpoch });
      await mlsStore.setGroupEpoch(db, channelId, result.epoch);
      try {
        await catchupCommits(deps, channelId);
      } catch (err) {
        // The join commit also arrives through the normal listener later.
        console.warn('[mlsGroup] mls_create_catchup_failed', { channelId, reason: errorText(err) });
      }
      const stored = await mlsStore.getGroupEpoch(db, channelId);
      return { groupInfoBytes: result.groupInfoBytes, epoch: stored ?? result.epoch };
    }
    console.warn('[mlsGroup] mls_create_lost_race; joining the group the server kept', { channelId });
    await mlsStore.deleteGroupStorage(db, channelIdBytes);
    await joinChannelGroup(deps, channelId);
    const joined = await mlsStore.getGroupEpoch(db, channelId);
    if (joined == null) {
      throw new Error(`[mlsGroup] channel ${channelId}: the server kept another group and the join stored no epoch`);
    }
    return { groupInfoBytes: null, epoch: joined };
  }

  await mlsStore.setGroupEpoch(db, channelId, result.epoch);

  return { groupInfoBytes: result.groupInfoBytes, epoch: result.epoch };
}

/**
 * Join an existing MLS group via External Commit (no coordinator needed).
 * Posts the commit to the server so existing members can advance their epoch.
 * Returns silently if no GroupInfo exists on the server (group not yet created).
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @returns {Promise<void>}
 */
export async function joinChannelGroup(deps, channelId) {
  // Rituals fork: on 409 epoch_conflict refetch GroupInfo and retry (max 3).
  for (let attempt = 1; ; attempt++) {
    try {
      return await joinChannelGroupOnce(deps, channelId);
    } catch (err) {
      if (!isEpochConflict(err) || attempt >= MAX_COMMIT_ATTEMPTS) throw err;
      console.warn('[mlsGroup] external join lost an epoch race; retrying', { channelId, attempt });
      await backoff(deps, 200, 800);
    }
  }
}

/**
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @returns {Promise<void>}
 */
async function joinChannelGroupOnce(deps, channelId) {
  const { db, token, mlsStore, hushCrypto, api } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const channelIdBytes = channelIdToBytes(channelId);

  const serverInfo = await api.getMLSGroupInfo(token, channelId);
  if (!serverInfo?.groupInfo) return; // No group yet - channel was just created.
  const commitEpoch = Number(serverInfo.epoch ?? 0) + 1;

  const groupInfoBytes = fromBase64(serverInfo.groupInfo);

  await mlsStore.preloadGroupState(db);
  const joinResult = await hushCrypto.joinGroupExternal(groupInfoBytes, sigPriv, sigPub, credBytes);
  await mlsStore.flushStorageCache(db);

  // Export GroupInfo for distribution before finalising the local pending
  // commit. Existing members need the commit on the server first.
  const infoResult = await hushCrypto.exportGroupInfoBytes(channelIdBytes, sigPriv, sigPub, credBytes);
  await mlsStore.flushStorageCache(db);

  await api.postMLSCommit(
    token,
    channelId,
    toBase64(joinResult.commitBytes),
    toBase64(infoResult.groupInfoBytes),
    commitEpoch,
    { parentEpoch: commitEpoch - 1 }
  );

  // Finalise the join locally so this device can decrypt subsequent traffic.
  const mergeResult = await mergeExternalCommit(deps, channelIdBytes, sigPriv, sigPub, credBytes);
  await api.putMLSGroupInfo(token, channelId, toBase64(mergeResult.groupInfoBytes), mergeResult.epoch);
  await mlsStore.setGroupEpoch(db, channelId, mergeResult.epoch);
}

/**
 * Join an existing channel group, or create it if no group exists on the server.
 * Used by joinMissingGroups so template channels (created server-side with no MLS
 * group) get their group created by the first member who enters the guild.
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @returns {Promise<void>}
 */
export async function joinOrCreateChannelGroup(deps, channelId) {
  const { db, token, mlsStore, api } = deps;

  // If we already have the group locally (epoch stored), skip entirely.
  const localEpoch = await mlsStore.getGroupEpoch(db, channelId);
  if (localEpoch != null) return;

  const serverInfo = await api.getMLSGroupInfo(token, channelId);
  if (serverInfo?.groupInfo) {
    // Group exists on server - join via External Commit.
    await joinChannelGroup(deps, channelId);
  } else {
    // No group on server - create it (we are the first member to enter).
    try {
      await createChannelGroup(deps, channelId);
    } catch (err) {
      if (isGroupExistsError(err)) {
        // Race: another code path (e.g. ChannelList) already created this group.
        // The epoch may not be stored yet - let the other path finish.
        // Train 29: createChannelGroup already dropped a leftover and created
        // once more; this is reached only when that second create failed too.
        return;
      }
      throw err;
    }
  }
}

// Rituals fork, train 29 (C2): repair a device left in a private epoch-0 group.
const SIGNING_PUBLIC_KEY_BYTES = 32; // Ed25519 (ciphersuite 77)
/** @type {Map<string, number>} channelId -> when the split check read the server (ms) */
const splitCheckAt = new Map();

/** Test seam: forget which channels the split check has read this page load. */
export function resetSplitRepairBound() {
  splitCheckAt.clear();
}

/**
 * @param {Uint8Array} haystack
 * @param {Uint8Array} needle
 * @returns {boolean}
 */
function includesBytes(haystack, needle) {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

/**
 * Train 29 (C2): a device that lost an epoch-0 create race before C1 existed
 * holds a private group of one that nobody else can read. Run after
 * catchupCommits, under the per-channel mutex the caller already holds.
 *
 * Acts only when the local epoch is 0, the server's GroupInfo is at epoch 0,
 * and this device's signing public key is absent from those GroupInfo bytes
 * (at epoch 0 the server's group has one leaf, its creator; a healthy creator's
 * key is in the bytes and a joiner is at epoch >= 1). Then it drops the local
 * group and joins the server's group by external commit. Anything else: no
 * action. The server is read at most once per channel per page load (a failed
 * read is not counted). Never throws.
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @returns {Promise<boolean>} true when it repaired and an epoch is stored
 */
export async function repairSplitChannelGroup(deps, channelId) {
  if (splitCheckAt.has(channelId)) return false;
  try {
    const { db, token, mlsStore, api, baseUrl = '' } = deps;
    const ownKey = deps.credential?.signingPublicKey;
    if (!ownKey || ownKey.length !== SIGNING_PUBLIC_KEY_BYTES) return false;
    if ((await mlsStore.getGroupEpoch(db, channelId)) !== 0) return false;

    const info = await api.getMLSGroupInfo(token, channelId, baseUrl);
    splitCheckAt.set(channelId, Date.now());
    if (!info?.groupInfo || info.epoch == null || Number(info.epoch) !== 0) return false;
    if (includesBytes(fromBase64(info.groupInfo), ownKey)) return false;

    console.warn('[mlsGroup] mls_split_repair: dropping a private epoch-0 group and joining the server group', { channelId });
    await mlsStore.deleteGroupStorage(db, channelIdToBytes(channelId));
    await mlsStore.deleteGroupEpoch(db, channelId);
    await joinChannelGroup(deps, channelId);
    if ((await mlsStore.getGroupEpoch(db, channelId)) == null) throw new Error('the join stored no epoch');
    return true;
  } catch (err) {
    console.warn('[mlsGroup] mls_split_check_failed', { channelId, reason: errorText(err) });
    return false;
  }
}

/**
 * Join ALL text channel groups for a guild in sequence.
 * Sequential (not parallel) to avoid KeyPackage exhaustion race conditions.
 *
 * @param {MlsDeps} deps
 * @param {string[]} channelIds
 * @returns {Promise<void>}
 */
export async function joinAllChannelGroups(deps, channelIds) {
  for (const channelId of channelIds) {
    try {
      await joinChannelGroup(deps, channelId);
    } catch (err) {
      console.warn('[mlsGroup] Failed to join channel group:', channelId, err);
    }
  }
}

// ---------------------------------------------------------------------------
// Member management
// ---------------------------------------------------------------------------

/**
 * Add a member to the channel group via Welcome (called on mls.add_request).
 * The caller posts the resulting commit to the server.
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @param {Uint8Array} keyPackageBytes - KeyPackage from the new member
 * @returns {Promise<{ welcomeBytes: Uint8Array }>}
 */
export async function addMemberToChannel(deps, channelId, keyPackageBytes) {
  const { db, mlsStore, hushCrypto } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const channelIdBytes = channelIdToBytes(channelId);
  const keyPackagesBytesJson = JSON.stringify([toBase64(keyPackageBytes)]);

  await mlsStore.preloadGroupState(db);
  const result = await hushCrypto.addMembers(channelIdBytes, sigPriv, sigPub, credBytes, keyPackagesBytesJson);
  await mlsStore.flushStorageCache(db);

  // Merge the pending commit so this member advances to the new epoch before
  // sending any further messages. The commit listener's self-skip assumes the
  // originator already advanced its own state; without this merge the originator
  // stays at the old epoch and its next message is encrypted there, so the
  // just-added member (who joined at the new epoch via the Welcome) can never
  // decrypt it. Mirrors performSelfUpdate. HUSHHQ-99.
  await postAndMergeCommit(deps, channelId, channelIdBytes, result);

  return { welcomeBytes: result.welcomeBytes };
}

/**
 * Remove a member from the channel group (called when handling mls.add_request with action "remove").
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @param {string} memberIdentity - Identity string of the member to remove
 * @param {{ removes?: Array<{ userId: string, deviceId: string }>, jitterMs?: number }} [opts] - pending-removal hint for the server; optional random wait before catch-up so concurrent removers spread out
 * @returns {Promise<{ removed: boolean }>}
 */
export async function removeMemberFromChannel(deps, channelId, memberIdentity, opts = {}) {
  const { db, mlsStore, hushCrypto } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const channelIdBytes = channelIdToBytes(channelId);
  const memberIdentitiesJson = encodeMemberIdentitiesJson([memberIdentity]);

  // Rituals fork (LANE-EF-WIRE D12/D13): catch up first so an absent member is
  // really absent; one compare-and-set winner per epoch, losers retry.
  if (opts.jitterMs) await backoff(deps, 0, opts.jitterMs);
  await catchupOrRejoin(deps, channelId);
  for (let attempt = 1; ; attempt++) {
    await mlsStore.preloadGroupState(db);
    let result;
    try {
      result = await hushCrypto.removeMembers(channelIdBytes, sigPriv, sigPub, credBytes, memberIdentitiesJson);
    } catch (err) {
      if (ABSENT_MEMBER_RE.test(errorText(err))) {
        console.info('[mlsGroup] remove: member absent after catch-up', { channelId, reason: errorText(err) });
        return { removed: false };
      }
      throw err;
    }
    await mlsStore.flushStorageCache(db);

    try {
      // Merge after the post so this member advances past the removal before
      // sending again; at the old epoch the removed member still holds keys.
      // Mirrors performSelfUpdate. HUSHHQ-99.
      await postAndMergeCommit(deps, channelId, channelIdBytes, result, opts.removes);
      return { removed: true };
    } catch (err) {
      if (!isEpochConflict(err)) throw err; // 400/5xx: no merge, no retry
      if (attempt >= MAX_COMMIT_ATTEMPTS) {
        console.warn('[mlsGroup] mls_remove_gave_up', { channelId, attempts: attempt });
        return { removed: false };
      }
      await backoff(deps, 200, 800);
      await catchupOrRejoin(deps, channelId);
    }
  }
}

// ---------------------------------------------------------------------------
// Message encryption / decryption
// ---------------------------------------------------------------------------

/**
 * Encrypt a plaintext message for a channel group.
 * Stores plaintext in local cache BEFORE encrypting so self-sent messages
 * can be recovered when the self-echo arrives.
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @param {string} plaintext
 * @returns {Promise<{ messageBytes: Uint8Array, localId: string }>}
 */
export async function encryptMessage(deps, channelId, plaintext) {
  const { db, mlsStore, hushCrypto } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const channelIdBytes = channelIdToBytes(channelId);
  const localId = crypto.randomUUID();

  // Store plaintext in local cache BEFORE encrypting.
  await mlsStore.setLocalPlaintext(db, localId, { plaintext, timestamp: Date.now(), channelId });

  // Lazy join: if the group hasn't been set up yet (user sent before
  // joinMissingGroups finished), join now before encrypting.
  const epoch = await mlsStore.getGroupEpoch(db, channelId);
  if (epoch == null) {
    await joinOrCreateChannelGroup(deps, channelId);
  } else {
    await catchupCommits(deps, channelId);
    // Train 29 (C2): never send another line into a private split group.
    await repairSplitChannelGroup(deps, channelId);
  }

  try {
    const result = await createChannelMessage(deps, channelIdBytes, sigPriv, sigPub, credBytes, plaintext);
    return { messageBytes: result.messageBytes, localId };
  } catch (err) {
    // Rituals fork (D19a): a removed leaf the server still admits (same-device
    // re-add) drops its group state, re-joins and resends once.
    if (isEvictionError(err) && (await rejoinAfterEviction(deps, channelId))) {
      const result = await createChannelMessage(deps, channelIdBytes, sigPriv, sigPub, credBytes, plaintext);
      return { messageBytes: result.messageBytes, localId };
    }
    if (!canRecoverMessageSend(err)) {
      throw err;
    }

    console.warn('[mlsGroup] createMessage failed, re-joining channel group', {
      channelId,
      reason: errorText(err),
    });
    await mlsStore.deleteGroupEpoch(db, channelId);
    await joinOrCreateChannelGroup(deps, channelId);
    const result = await createChannelMessage(deps, channelIdBytes, sigPriv, sigPub, credBytes, plaintext);
    return { messageBytes: result.messageBytes, localId };
  }
}

/**
 * Decrypt a received MLS message (application, commit, or proposal).
 * Returns decrypted plaintext for application messages.
 * Returns null plaintext for commits/proposals (state-only messages).
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @param {Uint8Array} messageBytes
 * @returns {Promise<{ plaintext: string|null, senderIdentity?: string, type: string, epoch: number }>}
 */
export async function decryptMessage(deps, channelId, messageBytes) {
  const { db, mlsStore, hushCrypto } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const channelIdBytes = channelIdToBytes(channelId);

  // Lazy join: ensure group exists before attempting decrypt.
  const epoch = await mlsStore.getGroupEpoch(db, channelId);
  if (epoch == null) {
    await joinOrCreateChannelGroup(deps, channelId);
  }

  await mlsStore.preloadGroupState(db);
  const result = await hushCrypto.processMessage(channelIdBytes, sigPriv, sigPub, credBytes, messageBytes);
  await mlsStore.flushStorageCache(db);

  if (result.type === 'application' && result.plaintext != null) {
    const text = new TextDecoder().decode(result.plaintext);
    return { plaintext: text, senderIdentity: result.senderIdentity, type: result.type, epoch: result.epoch };
  }

  // Commit or proposal - epoch may have advanced.
  if (result.type === 'commit') {
    await mlsStore.setGroupEpoch(db, channelId, result.epoch);
  }

  return { plaintext: null, type: result.type, epoch: result.epoch };
}

// ---------------------------------------------------------------------------
// Commit processing (from WS events)
// ---------------------------------------------------------------------------

/**
 * Process a received MLS Commit (from mls.commit WS event).
 * Advances the local group epoch and persists the updated state.
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @param {Uint8Array} commitBytes
 * @returns {Promise<void>}
 */
export async function processCommit(deps, channelId, commitBytes) {
  const { db, mlsStore, hushCrypto } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const channelIdBytes = channelIdToBytes(channelId);

  await mlsStore.preloadGroupState(db);
  const result = await hushCrypto.processMessage(channelIdBytes, sigPriv, sigPub, credBytes, commitBytes);
  await mlsStore.flushStorageCache(db);

  if (result.epoch != null) {
    await mlsStore.setGroupEpoch(db, channelId, result.epoch);
  }
}

/**
 * Catch up on missed Commits after a reconnect.
 * Fetches commits since the last known epoch and replays them sequentially.
 * If too many commits are missed (>= 1000), re-joins the group from scratch.
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @returns {Promise<void>}
 */
export async function catchupCommits(deps, channelId) {
  const { db, token, mlsStore, api, baseUrl = '' } = deps;

  const lastEpoch = (await mlsStore.getGroupEpoch(db, channelId)) ?? 0;
  const { commits } = await api.getMLSCommitsSinceEpoch(token, channelId, lastEpoch, 100, baseUrl);

  if (!commits?.length) return;

  // Too many missed commits - epoch gap too large to replay safely; re-join.
  if (commits.length >= 1000) {
    console.warn('[mlsGroup] Epoch gap too large, re-joining group for channel', channelId);
    await joinChannelGroup(deps, channelId);
    return;
  }

  for (const commit of commits) {
    try {
      await processCommit(deps, channelId, fromBase64(commit.commitBytes));
    } catch (err) {
      console.warn('[mlsGroup] Failed to process catchup commit at epoch', commit.epoch, err);
      // If a single commit fails, try to re-join rather than leave state inconsistent.
      await joinChannelGroup(deps, channelId);
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Leave / cleanup
// ---------------------------------------------------------------------------

/**
 * Leave a channel's MLS group (self-remove via leave proposal).
 * Sends the proposal to the server via WS so online members commit the removal.
 * Deletes local group state after sending.
 *
 * @param {MlsDeps} deps - Must include wsClient
 * @param {string} channelId
 * @returns {Promise<void>}
 */
export async function leaveChannelGroup(deps, channelId) {
  const { db, mlsStore, hushCrypto, wsClient } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const channelIdBytes = channelIdToBytes(channelId);

  try {
    await mlsStore.preloadGroupState(db);
    const result = await hushCrypto.leaveGroup(channelIdBytes, sigPriv, sigPub, credBytes);
    await mlsStore.flushStorageCache(db);

    if (wsClient) {
      wsClient.send('mls.leave_proposal', {
        channel_id: channelId,
        proposal_bytes: toBase64(result.proposalBytes),
      });
    }
  } catch (err) {
    console.warn('[mlsGroup] leaveGroup WASM failed (continuing with local cleanup):', err);
  }

  await mlsStore.deleteGroupEpoch(db, channelId);
}

/**
 * Leave ALL channel groups for a guild (used on kick/ban/leave).
 * For kicked/banned members, no proposals are needed - just clean up local state.
 *
 * @param {MlsDeps} deps
 * @param {string[]} channelIds
 * @returns {Promise<void>}
 */
export async function leaveAllChannelGroups(deps, channelIds) {
  const { db, mlsStore } = deps;
  for (const channelId of channelIds) {
    try {
      await mlsStore.deleteGroupEpoch(db, channelId);
      // Rituals fork (D19b-d): nothing readable from a left Space stays here.
      await mlsStore.deleteGroupStorage?.(db, channelIdToBytes(channelId));
    } catch (err) {
      console.warn('[mlsGroup] Failed to delete group epoch for channel', channelId, err);
    }
  }
  try {
    const deleted = await mlsStore.deleteLocalPlaintextsForChannels?.(db, channelIds);
    // The transcript vault holds plaintext that arrived with a linked device;
    // the deleted ids include tag-only rows that point at it.
    await forgetTranscriptEntries(Array.isArray(deleted) ? deleted : [], channelIds);
  } catch (err) {
    console.warn('[mlsGroup] Failed to delete cached plaintext for left channels', err);
  }
}

// ---------------------------------------------------------------------------
// Self-update (forward secrecy)
// ---------------------------------------------------------------------------

/**
 * Perform a self-update to rotate leaf node key material.
 * Should be called periodically (24h cadence) per CONTEXT.md.
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @returns {Promise<void>}
 */
export async function performSelfUpdate(deps, channelId) {
  const { db, mlsStore, hushCrypto } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const channelIdBytes = channelIdToBytes(channelId);

  await mlsStore.preloadGroupState(db);
  const result = await hushCrypto.selfUpdate(channelIdBytes, sigPriv, sigPub, credBytes);
  await mlsStore.flushStorageCache(db);

  // Post, then merge the pending commit into the group state.
  await postAndMergeCommit(deps, channelId, channelIdBytes, result);
}

// ---------------------------------------------------------------------------
// Guild metadata group lifecycle
// Guild metadata groups use the guild UUID directly as the group ID.
// They are created by the guild owner, joined by new members via External Commit,
// and used to derive the symmetric key for encrypting guild/channel names.
// ---------------------------------------------------------------------------

/**
 * Encodes a guild UUID to the UTF-8 bytes used as the guild metadata MLS group ID.
 * No prefix - guild UUID is used directly.
 *
 * @param {string} guildId
 * @returns {Uint8Array}
 */
export function guildMetadataIdToBytes(guildId) {
  return new TextEncoder().encode(guildId);
}

/**
 * Create a new MLS group for guild metadata.
 * Called by the guild creator (the initial single member).
 * Stores GroupInfo on the server for subsequent members to join.
 *
 * @param {MlsDeps} deps
 * @param {string} guildId
 * @returns {Promise<{ groupInfoBytes: Uint8Array, epoch: number }>}
 */
export async function createGuildMetadataGroup(deps, guildId) {
  const { db, token, mlsStore, hushCrypto, api } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const groupIdBytes = guildMetadataIdToBytes(guildId);

  await mlsStore.preloadGroupState(db);
  const result = await hushCrypto.createGroup(groupIdBytes, sigPriv, sigPub, credBytes);
  await mlsStore.flushStorageCache(db);

  if (!result.groupInfoBytes || result.groupInfoBytes.length === 0) {
    throw new Error(
      `[mlsGroup] createGroup returned empty groupInfoBytes for guild ${guildId}` +
      ` (type=${typeof result.groupInfoBytes}, epoch=${result.epoch})`
    );
  }

  await api.putGuildMetadataGroupInfo(token, guildId, toBase64(result.groupInfoBytes), result.epoch);
  await mlsStore.setGroupEpoch(db, `guild-meta:${guildId}`, result.epoch);

  return { groupInfoBytes: result.groupInfoBytes, epoch: result.epoch };
}

/**
 * Join an existing guild metadata MLS group via External Commit.
 * Called by new members when they join a guild.
 * Returns silently if no GroupInfo exists on the server (guild metadata group not yet created).
 *
 * @param {MlsDeps} deps
 * @param {string} guildId
 * @returns {Promise<void>}
 */
export async function joinGuildMetadataGroup(deps, guildId) {
  const { db, token, mlsStore, hushCrypto, api } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const groupIdBytes = guildMetadataIdToBytes(guildId);

  const serverInfo = await api.getGuildMetadataGroupInfo(token, guildId);
  if (!serverInfo?.groupInfo) return; // No metadata group yet - skip silently.
  const commitEpoch = Number(serverInfo.epoch ?? 0) + 1;

  const groupInfoBytes = fromBase64(serverInfo.groupInfo);

  await mlsStore.preloadGroupState(db);
  const joinResult = await hushCrypto.joinGroupExternal(groupInfoBytes, sigPriv, sigPub, credBytes);
  await mlsStore.flushStorageCache(db);

  // Export the externally-committed state for the server, then finalise the
  // join locally so this device can derive the metadata key immediately.
  const infoResult = await hushCrypto.exportGroupInfoBytes(groupIdBytes, sigPriv, sigPub, credBytes);
  await mlsStore.flushStorageCache(db);
  await api.putGuildMetadataGroupInfo(token, guildId, toBase64(infoResult.groupInfoBytes), commitEpoch);

  const mergeResult = await mergeExternalCommit(deps, groupIdBytes, sigPriv, sigPub, credBytes);
  await api.putGuildMetadataGroupInfo(token, guildId, toBase64(mergeResult.groupInfoBytes), mergeResult.epoch);
  await mlsStore.setGroupEpoch(db, `guild-meta:${guildId}`, mergeResult.epoch);
}

/**
 * Export the 32-byte AES-256-GCM metadata key from the guild MLS group.
 * Read-only - does not mutate group state.
 *
 * @param {MlsDeps} deps
 * @param {string} guildId
 * @returns {Promise<{ metadataKeyBytes: Uint8Array, epoch: number }>}
 */
export async function exportGuildMetadataKey(deps, guildId) {
  const { db, mlsStore, hushCrypto } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const groupIdBytes = guildMetadataIdToBytes(guildId);

  await mlsStore.preloadGroupState(db);
  const result = await hushCrypto.exportMetadataKey(groupIdBytes, sigPriv, sigPub, credBytes);
  // No flush - export_secret is read-only (same pattern as exportVoiceFrameKey).

  return { metadataKeyBytes: result.metadataKeyBytes, epoch: result.epoch };
}

/**
 * Remove local guild metadata MLS group state (called when leaving a guild).
 * Does NOT send a leave proposal - the server handles epoch cleanup.
 *
 * @param {MlsDeps} deps
 * @param {string} guildId
 * @returns {Promise<void>}
 */
export async function leaveGuildMetadataGroup(deps, guildId) {
  const { db, mlsStore } = deps;
  await mlsStore.deleteGroupEpoch(db, `guild-meta:${guildId}`);
}

// ---------------------------------------------------------------------------
// Voice group lifecycle
// Voice groups are independent of text channel groups. They use the same MLS
// group machinery but with "voice:{channelId}" as the group ID and voice-specific
// API endpoints (?type=voice). Local state is destroyed when leaving voice.
// ---------------------------------------------------------------------------

/**
 * Create a new MLS voice group for a channel.
 * Called by the first participant entering a voice channel.
 * Stores GroupInfo on the server for subsequent joiners.
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @returns {Promise<{ epoch: number }>}
 */
export async function createVoiceGroup(deps, channelId) {
  const { db, token, mlsStore, hushCrypto, api } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const groupIdBytes = voiceChannelIdToBytes(channelId);

  await mlsStore.preloadGroupState(db);

  let groupInfoBytes;
  let epoch;
  let mutatedState = false;
  try {
    const result = await hushCrypto.createGroup(groupIdBytes, sigPriv, sigPub, credBytes);
    mutatedState = true;
    if (!result.groupInfoBytes || result.groupInfoBytes.length === 0) {
      throw new Error(
        `[mlsGroup] createGroup returned empty groupInfoBytes for voice:${channelId}` +
        ` (type=${typeof result.groupInfoBytes}, epoch=${result.epoch})`
      );
    }
    groupInfoBytes = result.groupInfoBytes;
    epoch = result.epoch;
  } catch (createErr) {
    const msg = errorText(createErr);
    if (!(msg.includes('GroupAlreadyExists') || msg.includes('already exists'))) {
      throw createErr;
    }
    // A local voice group from a previous session still exists, but the server
    // deletes the voice GroupInfo when the room empties (the voice group is
    // ephemeral server-side). Without handling this, every rejoiner would
    // silently keep its own stale local group and never publish it, so two
    // participants end up on divergent groups with different MLS exporter
    // secrets and LiveKit reports mutual `InvalidKey`.
    //
    // Adopt the existing local group as authoritative: export its current
    // GroupInfo and republish it, so other participants converge on it via
    // external commit instead of each creating a divergent group.
    // exportGroupInfoBytes is read-only, so no storage flush is needed here.
    const exported = await hushCrypto.exportGroupInfoBytes(groupIdBytes, sigPriv, sigPub, credBytes);
    if (!exported?.groupInfoBytes || exported.groupInfoBytes.length === 0) {
      throw new Error(
        `[mlsGroup] exportGroupInfoBytes returned empty groupInfoBytes for existing voice:${channelId}`
      );
    }
    groupInfoBytes = exported.groupInfoBytes;
    // exportGroupInfoBytes does not return an epoch; the authoritative epoch is
    // embedded in the GroupInfo bytes. Use the locally tracked epoch for the
    // server's ordering column, defaulting to 0 when unknown.
    const storedEpoch = await mlsStore.getGroupEpoch(db, `voice:${channelId}`);
    epoch = Number(storedEpoch ?? 0);
  }

  if (mutatedState) {
    await mlsStore.flushStorageCache(db);
  }

  await api.putMLSVoiceGroupInfo(token, channelId, toBase64(groupInfoBytes), epoch);
  await mlsStore.setGroupEpoch(db, `voice:${channelId}`, epoch);

  return { epoch };
}

/**
 * Join an existing voice MLS group via External Commit.
 * Called by subsequent participants entering a voice channel.
 * Posts the commit to the server so existing members can advance their epoch.
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @returns {Promise<{ epoch: number }>}
 */
export async function joinVoiceGroup(deps, channelId) {
  const { db, token, mlsStore, hushCrypto, api } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const groupIdBytes = voiceChannelIdToBytes(channelId);

  const serverInfo = await api.getMLSVoiceGroupInfo(token, channelId);
  if (!serverInfo?.groupInfo) {
    // No voice group yet - become the first participant.
    return createVoiceGroup(deps, channelId);
  }
  const commitEpoch = Number(serverInfo.epoch ?? 0) + 1;

  const groupInfoBytes = fromBase64(serverInfo.groupInfo);

  await mlsStore.preloadGroupState(db);
  const joinResult = await hushCrypto.joinGroupExternal(groupInfoBytes, sigPriv, sigPub, credBytes);
  await mlsStore.flushStorageCache(db);

  // POST the External Commit so existing members advance their epoch.
  await api.postMLSVoiceCommit(
    token,
    channelId,
    toBase64(joinResult.commitBytes),
    commitEpoch,
  );

  // Merge the pending commit to obtain the updated GroupInfo.
  const mergeResult = await mergeExternalCommit(deps, groupIdBytes, sigPriv, sigPub, credBytes);

  // Update GroupInfo on server so the next joiner sees the latest state.
  await api.putMLSVoiceGroupInfo(
    token,
    channelId,
    toBase64(mergeResult.groupInfoBytes),
    mergeResult.epoch,
  );
  await mlsStore.setGroupEpoch(db, `voice:${channelId}`, mergeResult.epoch);

  return { epoch: mergeResult.epoch };
}

/**
 * Export a 32-byte voice frame key from the current epoch.
 * Read-only - does not mutate group state.
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @returns {Promise<{ frameKeyBytes: Uint8Array, epoch: number }>}
 */
export async function exportVoiceFrameKey(deps, channelId) {
  const { db, mlsStore, hushCrypto } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const groupIdBytes = voiceChannelIdToBytes(channelId);

  await mlsStore.preloadGroupState(db);
  const result = await hushCrypto.exportVoiceFrameKey(groupIdBytes, sigPriv, sigPub, credBytes);
  // No flush - export_secret is read-only (no state mutation).

  return { frameKeyBytes: result.frameKeyBytes, epoch: result.epoch };
}

/**
 * Process a received MLS commit for the voice group (from mls.commit WS event with group_type=voice).
 * Advances the local voice group epoch and persists the updated state.
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @param {Uint8Array} commitBytes
 * @returns {Promise<{ type: string, epoch: number }>}
 */
export async function processVoiceCommit(deps, channelId, commitBytes) {
  const { db, mlsStore, hushCrypto } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const groupIdBytes = voiceChannelIdToBytes(channelId);

  await mlsStore.preloadGroupState(db);
  const result = await hushCrypto.processMessage(groupIdBytes, sigPriv, sigPub, credBytes, commitBytes);
  await mlsStore.flushStorageCache(db);

  await mlsStore.setGroupEpoch(db, `voice:${channelId}`, result.epoch);

  return { type: result.type, epoch: result.epoch };
}

/**
 * Perform a self-update on the voice MLS group to rotate leaf node key material.
 * Should be called on the voice_key_rotation_hours cadence.
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @returns {Promise<{ epoch: number }>}
 */
export async function performVoiceSelfUpdate(deps, channelId) {
  const { db, token, mlsStore, hushCrypto, api } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const groupIdBytes = voiceChannelIdToBytes(channelId);

  await mlsStore.preloadGroupState(db);
  const result = await hushCrypto.selfUpdate(groupIdBytes, sigPriv, sigPub, credBytes);
  await mlsStore.flushStorageCache(db);

  await api.postMLSVoiceCommit(
    token,
    channelId,
    toBase64(result.commitBytes),
    result.epoch,
    toBase64(result.groupInfoBytes),
  );

  // Merge the pending commit into the group state.
  await mlsStore.preloadGroupState(db);
  const mergeResult = await hushCrypto.mergePendingCommit(groupIdBytes, sigPriv, sigPub, credBytes);
  await mlsStore.flushStorageCache(db);

  await api.putMLSVoiceGroupInfo(
    token,
    channelId,
    toBase64(mergeResult.groupInfoBytes),
    mergeResult.epoch,
  );
  await mlsStore.setGroupEpoch(db, `voice:${channelId}`, mergeResult.epoch);

  return { epoch: mergeResult.epoch };
}

/**
 * Remove a member from the voice MLS group and post the resulting
 * commit to the owning instance.
 *
 * Mirrors {@link removeMemberFromChannel} but uses
 * {@link voiceChannelIdToBytes} for the group id, the
 * deps-injected voice MLS API (`postMLSVoiceCommit`), and the
 * `voice:${channelId}` epoch key so it does not collide with the
 * text-channel epoch stored under the bare channel id.
 *
 * `memberIdentity` MUST be the device-scoped credential identity
 * (`userId:deviceId`) — the same shape that
 * `uploadKeyPackages.js` registers for each device. Passing a
 * bare user id either misses the leaf entirely or removes the
 * wrong device's leaf, both of which break the voice E2EE
 * guarantee. This function validates the shape before invoking
 * crypto so a malformed input fails closed, not silently.
 *
 * @param {MlsDeps} deps - Must provide `db`, `token`, `credential`,
 *   `mlsStore`, `hushCrypto`, and `api` (scoped to the owning
 *   instance — never bare `apiLib`).
 * @param {string} channelId
 * @param {string} memberIdentity - `userId:deviceId`.
 * @returns {Promise<void>}
 */
export async function removeMemberFromVoiceGroup(deps, channelId, memberIdentity) {
  if (typeof memberIdentity !== 'string' || memberIdentity.length === 0) {
    throw new Error('removeMemberFromVoiceGroup: memberIdentity required');
  }
  // Device-scoped identity sanity check: the separator must be
  // present and both halves non-empty. Bare user ids and bare
  // device ids both fail this guard, which closes the PR #40
  // bare-`participant.identity` regression at the entry point.
  const colon = memberIdentity.indexOf(':');
  if (colon <= 0 || colon === memberIdentity.length - 1) {
    throw new Error(
      `removeMemberFromVoiceGroup: memberIdentity must be \`userId:deviceId\`, got ${memberIdentity}`,
    );
  }

  const { db, token, mlsStore, hushCrypto, api } = deps;
  const { sigPriv, sigPub, credBytes } = getCredFields(deps);
  const groupIdBytes = voiceChannelIdToBytes(channelId);
  const memberIdentitiesJson = encodeMemberIdentitiesJson([memberIdentity]);

  await mlsStore.preloadGroupState(db);
  const result = await hushCrypto.removeMembers(
    groupIdBytes,
    sigPriv,
    sigPub,
    credBytes,
    memberIdentitiesJson,
  );
  await mlsStore.flushStorageCache(db);

  await api.postMLSVoiceCommit(
    token,
    channelId,
    toBase64(result.commitBytes),
    result.epoch,
    toBase64(result.groupInfoBytes),
  );

  // Merge the pending removal commit so this remover advances past the removal
  // and re-derives the frame key at the new epoch. The remover does not receive
  // its own mls.commit broadcast (handleVoiceCommit skips own commits), so
  // without this it stays at the pre-removal epoch and exportVoiceFrameKey
  // re-derives the OLD key. Mirrors removeMemberFromChannel (HUSHHQ-99/105).
  await mlsStore.preloadGroupState(db);
  const mergeResult = await hushCrypto.mergePendingCommit(groupIdBytes, sigPriv, sigPub, credBytes);
  await mlsStore.flushStorageCache(db);
  await mlsStore.setGroupEpoch(db, `voice:${channelId}`, mergeResult.epoch);
}

/**
 * Destroy local voice MLS group state when leaving a voice channel.
 * Does NOT call a server delete - the server handles cleanup via the LiveKit
 * webhook when the last participant leaves (voice_group_destroyed WS event).
 *
 * @param {MlsDeps} deps
 * @param {string} channelId
 * @returns {Promise<void>}
 */
export async function destroyVoiceGroup(deps, channelId) {
  const { db, mlsStore } = deps;
  await mlsStore.deleteGroupEpoch(db, `voice:${channelId}`);
}
