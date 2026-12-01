/**
 * Train 29: the epoch-0 split and its repair, on the REAL hush-crypto 0.2.2
 * wasm (openmls 0.8.1) and the real mlsStore over fake-indexeddb.
 *
 * Two devices create an epoch-0 group for the same channel id, as two devices
 * that reach a new conversation together do. The server kept device A's
 * GroupInfo. Device B (the loser) runs repairSplitChannelGroup: it must find
 * its own key absent from A's bytes, drop its group so the external join starts
 * clean, join A's group, and then A must read what B sends.
 *
 * C1 refinement: B joins A's group between A's PUT and A's read-back, so the
 * read-back is B's epoch-1 GroupInfo, which holds A's key. A keeps its group,
 * processes B's commit, and both read each other.
 *
 * mlsStore keeps one module-level cache and binds one global storage bridge, so
 * each device gets its own mlsStore module instance (vi.resetModules) and
 * openStore() rebinds the bridge to the device that acts next.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as wasmPkg from '@gethush/hush-crypto';
import * as hushCrypto from './hushCrypto';
import { createChannelGroup, joinChannelGroup, repairSplitChannelGroup, resetSplitRepairBound } from './mlsGroup';

const WASM = path.resolve(__dirname, '../../node_modules/@gethush/hush-crypto/hush_crypto_bg.wasm');
const CHANNEL = '7e0f4a52-9a51-4c1e-8d3b-2f1c6b0e9a11';
const GROUP_ID = new TextEncoder().encode(CHANNEL);
const GROUP_STORES = [
  'mls_group_context', 'mls_tree_sync', 'mls_epoch_secrets', 'mls_message_secrets', 'mls_own_leaf_index',
  'mls_own_leaf_nodes', 'mls_group_state', 'mls_join_config', 'mls_confirmation_tag',
  'mls_interim_transcript_hash', 'mls_epoch_key_pairs', 'mls_proposals', 'mls_queued_proposals',
];

function includes(haystack, needle) {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

const toB64 = (u8) => Buffer.from(u8).toString('base64');

async function device(user, dev) {
  vi.resetModules();
  const store = await import('./mlsStore');
  const db = await store.openStore(user, dev);
  const cred = await hushCrypto.generateCredential(`${user}:${dev}`);
  await store.setCredential(db, cred);
  return { store, db, cred, use: () => store.openStore(user, dev) };
}

async function groupRows(db) {
  const counts = {};
  for (const name of GROUP_STORES) {
    const rows = await new Promise((resolve, reject) => {
      const req = db.transaction(name, 'readonly').objectStore(name).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (rows.length) counts[name] = rows.length;
  }
  return counts;
}

async function create(d) {
  await d.use();
  await d.store.preloadGroupState(d.db);
  const out = await hushCrypto.createGroup(GROUP_ID, d.cred.signingPrivateKey, d.cred.signingPublicKey, d.cred.credentialBytes);
  await d.store.flushStorageCache(d.db);
  await d.store.setGroupEpoch(d.db, CHANNEL, out.epoch);
  return out;
}

describe('epoch-0 split on the real wasm (train 29)', () => {
  it('the loser\'s key is absent from the kept GroupInfo; after deleteGroupStorage it joins it cleanly and is read', async () => {
    wasmPkg.initSync({ module: readFileSync(WASM) });
    await hushCrypto.init();
    resetSplitRepairBound();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const a = await device('user-a', 'device-a');
    const b = await device('user-b', 'device-b');
    expect(a.cred.signingPublicKey).toHaveLength(32);

    // Both create epoch 0 for the same channel id; the server kept A's bytes.
    const infoA = await create(a);
    const infoB = await create(b);
    expect(infoA.epoch).toBe(0);
    expect(infoB.epoch).toBe(0);
    expect(includes(infoA.groupInfoBytes, a.cred.signingPublicKey)).toBe(true);
    expect(includes(infoA.groupInfoBytes, b.cred.signingPublicKey)).toBe(false);
    expect(includes(infoB.groupInfoBytes, b.cred.signingPublicKey)).toBe(true);

    // B runs the split check against a server that holds A's GroupInfo.
    let rowsAfterDrop = null;
    const posted = [];
    const api = {
      getMLSGroupInfo: vi.fn(async () => ({ groupInfo: toB64(infoA.groupInfoBytes), epoch: 0 })),
      postMLSCommit: vi.fn(async (_t, _ch, commit, _info, epoch) => { posted.push({ commit, epoch }); }),
      putMLSGroupInfo: vi.fn(async () => {}),
    };
    const mlsStoreB = {
      ...b.store,
      deleteGroupStorage: async (db, id) => {
        const n = await b.store.deleteGroupStorage(db, id);
        rowsAfterDrop = await groupRows(db);
        return n;
      },
    };
    await b.use();
    const repaired = await repairSplitChannelGroup(
      { db: b.db, token: 'jwt', credential: b.cred, mlsStore: mlsStoreB, hushCrypto, api },
      CHANNEL,
    );
    expect(repaired).toBe(true);
    expect(rowsAfterDrop).toEqual({}); // nothing of the dropped group is left before the join
    expect(posted).toHaveLength(1);
    expect(posted[0].epoch).toBe(1);
    expect(await b.store.getGroupEpoch(b.db, CHANNEL)).toBe(1);
    // One row per group-scoped store again: the join did not stack on leftovers.
    expect(Object.values(await groupRows(b.db)).every((n) => n === 1)).toBe(true);

    // B writes; A takes B's external commit and reads B's line.
    await b.store.preloadGroupState(b.db);
    const line = await hushCrypto.createMessage(
      GROUP_ID, b.cred.signingPrivateKey, b.cred.signingPublicKey, b.cred.credentialBytes, new TextEncoder().encode('after the repair'),
    );
    await b.store.flushStorageCache(b.db);

    await a.use();
    await a.store.preloadGroupState(a.db);
    const commit = await hushCrypto.processMessage(
      GROUP_ID, a.cred.signingPrivateKey, a.cred.signingPublicKey, a.cred.credentialBytes, new Uint8Array(Buffer.from(posted[0].commit, 'base64')),
    );
    expect(commit.epoch).toBe(1);
    const read = await hushCrypto.processMessage(
      GROUP_ID, a.cred.signingPrivateKey, a.cred.signingPublicKey, a.cred.credentialBytes, line.messageBytes,
    );
    await a.store.flushStorageCache(a.db);
    expect(read.type).toBe('application');
    expect(new TextDecoder().decode(read.plaintext)).toBe('after the repair');
    warn.mockRestore();
  }, 60_000);

  it('C1 refinement: B joins A\'s group between A\'s PUT and read-back; A keeps its group and processes B\'s commit', async () => {
    wasmPkg.initSync({ module: readFileSync(WASM) });
    await hushCrypto.init();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const a = await device('user-a2', 'device-a2');
    const b = await device('user-b2', 'device-b2');

    // One fake server shared by both devices.
    const server = { info: null, epoch: null, commits: [] };
    let bJoinsOnReadBack = true;
    const api = {
      putMLSGroupInfo: vi.fn(async (_t, _ch, info, epoch) => { server.info = info; server.epoch = epoch; }),
      postMLSCommit: vi.fn(async (_t, _ch, commitBytes, _info, epoch) => { server.commits.push({ commitBytes, epoch }); }),
      getMLSCommitsSinceEpoch: vi.fn(async (_t, _ch, since) => ({ commits: server.commits.filter((c) => c.epoch > since) })),
      getMLSGroupInfo: vi.fn(async (token) => {
        if (token === 'jwt-a' && bJoinsOnReadBack) {
          // B reaches the channel after A's PUT and before A's read-back.
          bJoinsOnReadBack = false;
          await b.use();
          await joinChannelGroup({ db: b.db, token: 'jwt-b', credential: b.cred, mlsStore: b.store, hushCrypto, api }, CHANNEL);
          await a.use();
        }
        return server.info ? { groupInfo: server.info, epoch: server.epoch } : null;
      }),
    };

    await a.use();
    const created = await createChannelGroup(
      { db: a.db, token: 'jwt-a', credential: a.cred, mlsStore: a.store, hushCrypto, api },
      CHANNEL,
    );

    // B's post-merge GroupInfo is at epoch 1, differs from A's bytes, and holds A's key.
    expect(server.epoch).toBe(1);
    expect(server.commits.map((c) => c.epoch)).toEqual([1]);
    expect(await b.store.getGroupEpoch(b.db, CHANNEL)).toBe(1);
    const kept = new Uint8Array(Buffer.from(server.info, 'base64'));
    expect(toB64(created.groupInfoBytes)).not.toBe(server.info);
    expect(includes(kept, a.cred.signingPublicKey)).toBe(true);

    // A kept its group (no join, no commit of its own) and processed B's commit.
    expect(api.postMLSCommit).toHaveBeenCalledTimes(1);
    expect(created.epoch).toBe(1);
    expect(created.groupInfoBytes).not.toBeNull();
    expect(await a.store.getGroupEpoch(a.db, CHANNEL)).toBe(1);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('mls_create_already_joined'))).toBe(true);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('mls_create_lost_race'))).toBe(false);

    // Both ways readable: B writes, A reads; A writes, B reads.
    await b.use();
    await b.store.preloadGroupState(b.db);
    const fromB = await hushCrypto.createMessage(
      GROUP_ID, b.cred.signingPrivateKey, b.cred.signingPublicKey, b.cred.credentialBytes, new TextEncoder().encode('hi from b'),
    );
    await b.store.flushStorageCache(b.db);

    await a.use();
    await a.store.preloadGroupState(a.db);
    const readA = await hushCrypto.processMessage(
      GROUP_ID, a.cred.signingPrivateKey, a.cred.signingPublicKey, a.cred.credentialBytes, fromB.messageBytes,
    );
    expect(new TextDecoder().decode(readA.plaintext)).toBe('hi from b');
    const fromA = await hushCrypto.createMessage(
      GROUP_ID, a.cred.signingPrivateKey, a.cred.signingPublicKey, a.cred.credentialBytes, new TextEncoder().encode('hi from a'),
    );
    await a.store.flushStorageCache(a.db);

    await b.use();
    await b.store.preloadGroupState(b.db);
    const readB = await hushCrypto.processMessage(
      GROUP_ID, b.cred.signingPrivateKey, b.cred.signingPublicKey, b.cred.credentialBytes, fromA.messageBytes,
    );
    await b.store.flushStorageCache(b.db);
    expect(new TextDecoder().decode(readB.plaintext)).toBe('hi from a');
    warn.mockRestore();
  }, 60_000);
});
