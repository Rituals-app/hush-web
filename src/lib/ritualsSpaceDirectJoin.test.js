/**
 * Train 27 (2026-11-30): ticket hints for friend conversations and quiet joins,
 * the `join` message from the parent, the direct Space store and words, the
 * device tag, the `joined` report of a normal open and the quiet joiner.
 * Synthetic tickets only (unsigned; the client never verifies them).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RITUALS_PARENT_ORIGIN,
  SPACE_PEER_MAX,
  SPACE_TICKET_STORAGE_KEY,
  captureSpaceTicketFromLocation,
  clearSpaceTicket,
  handleRitualsParentMessage,
  hasPendingQuietJoin,
  hasPendingSpaceEntry,
  isOtherSpaceAccount,
  isQuietSpaceTicket,
  readSpaceTicket,
  readSpaceTicketHints,
  sanitizeSpacePeer,
  setQuietJoinHandler,
} from './ritualsSpace.js';
import {
  DIRECT_RECOVERY_PLACEHOLDER,
  DIRECT_SPACES_KEY,
  directComposerPlaceholder,
  readDirectSpace,
  rememberDirectSpace,
  subscribeDirectSpaces,
} from './ritualsSpaceDirect.js';
import {
  createQuietJoiner,
  expectSpaceJoined,
  joinSpaceTextGroup,
  quietJoinReason,
  reportSpaceChannelGroup,
  resetSpaceJoinedExpectation,
  spaceDeviceTag,
} from './ritualsSpaceJoin.js';
import { classifySpaceError } from './ritualsSpace.js';

const ACCT = 'a'.repeat(64);
const OTHER_ACCT = 'b'.repeat(64);

function b64url(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function ticketFor(payload) {
  return `rt1.${b64url(JSON.stringify(payload))}.${'S'.repeat(43)}`;
}

const BASE = { sp: 'space-1', sub: 'sub-1', exp: 4102444800, dn: 'Jules', acct: ACCT };

describe('readSpaceTicketHints (train 27 hints)', () => {
  it('reads kind, peer and quiet from a friend conversation ticket', () => {
    const hints = readSpaceTicketHints(ticketFor({ ...BASE, kind: 'friend', peer: 'Maya', quiet: true }));
    expect(hints).toMatchObject({ kind: 'friend', peer: 'Maya', quiet: true, dn: 'Jules', acct: ACCT });
  });

  it('leaves a ticket without them exactly as before', () => {
    const hints = readSpaceTicketHints(ticketFor({ ...BASE, name: 'Synthetic task' }));
    expect(hints.kind).toBeUndefined();
    expect(hints.peer).toBeUndefined();
    expect(hints.quiet).toBeUndefined();
    expect(hints.name).toBe('Synthetic task');
  });

  it('keeps only known values: kind "friend", quiet exactly true, peer only with kind', () => {
    expect(readSpaceTicketHints(ticketFor({ ...BASE, kind: 'task', peer: 'Maya' }))).toMatchObject({ kind: undefined, peer: undefined });
    expect(readSpaceTicketHints(ticketFor({ ...BASE, quiet: 'true' })).quiet).toBeUndefined();
    expect(readSpaceTicketHints(ticketFor({ ...BASE, quiet: 1 })).quiet).toBeUndefined();
    expect(readSpaceTicketHints(ticketFor({ ...BASE, kind: 'friend', peer: 42 })).peer).toBeUndefined();
  });

  it('treats peer as text: control and format characters dropped, capped at 40 code points', () => {
    expect(sanitizeSpacePeer('Ma\u0000ya‮')).toBe('Maya');
    expect(sanitizeSpacePeer('  Ana \n Lu ')).toBe('Ana Lu');
    expect(sanitizeSpacePeer('<b>Maya</b>')).toBe('<b>Maya</b>');
    const long = '\u{1F600}'.repeat(60);
    expect(Array.from(sanitizeSpacePeer(long))).toHaveLength(SPACE_PEER_MAX);
    expect(sanitizeSpacePeer('\u0007​')).toBeUndefined();
    expect(readSpaceTicketHints(ticketFor({ ...BASE, kind: 'friend', peer: 'x'.repeat(90) })).peer).toHaveLength(40);
  });

  it('isQuietSpaceTicket and isOtherSpaceAccount', () => {
    expect(isQuietSpaceTicket(ticketFor({ ...BASE, quiet: true }))).toBe(true);
    expect(isQuietSpaceTicket(ticketFor(BASE))).toBe(false);
    expect(isQuietSpaceTicket('not a ticket')).toBe(false);
    window.localStorage.setItem('rituals_space_account', ACCT);
    expect(isOtherSpaceAccount(ticketFor(BASE))).toBe(false);
    expect(isOtherSpaceAccount(ticketFor({ ...BASE, acct: OTHER_ACCT }))).toBe(true);
    window.localStorage.clear();
  });
});

describe('a quiet ticket never takes the session over', () => {
  afterEach(() => {
    clearSpaceTicket();
    delete window.webkit;
    window.history.replaceState(null, '', '/');
  });

  function inRitualsHost() {
    window.webkit = { messageHandlers: { ritualsSpace: { postMessage: () => {} } } };
  }

  it('hasPendingSpaceEntry is false and hasPendingQuietJoin true for a quiet ticket on /space', () => {
    inRitualsHost();
    window.history.replaceState(null, '', '/space');
    sessionStorage.setItem(SPACE_TICKET_STORAGE_KEY, ticketFor({ ...BASE, quiet: true }));
    expect(hasPendingSpaceEntry()).toBe(false);
    expect(hasPendingQuietJoin()).toBe(true);
  });

  it('outside the Rituals host a quiet ticket is never a quiet join', () => {
    window.history.replaceState(null, '', '/space');
    sessionStorage.setItem(SPACE_TICKET_STORAGE_KEY, ticketFor({ ...BASE, quiet: true }));
    expect(hasPendingQuietJoin()).toBe(false);
  });

  it('a quiet ticket in the address bar of a plain tab is dropped, never kept', () => {
    const quiet = ticketFor({ ...BASE, quiet: true });
    window.history.replaceState(null, '', `/space#t=${encodeURIComponent(quiet)}`);
    expect(captureSpaceTicketFromLocation()).toBeNull();
    expect(window.location.hash).toBe('');
    expect(readSpaceTicket()).toBeNull();
    expect(sessionStorage.getItem(SPACE_TICKET_STORAGE_KEY)).toBeNull();
  });

  it('inside the Rituals host the same quiet ticket is kept', () => {
    inRitualsHost();
    const quiet = ticketFor({ ...BASE, quiet: true });
    window.history.replaceState(null, '', `/space#t=${encodeURIComponent(quiet)}`);
    expect(captureSpaceTicketFromLocation()).toBe(quiet);
    expect(readSpaceTicket()).toBe(quiet);
  });

  it('a ticket a person opened still takes it over', () => {
    window.history.replaceState(null, '', '/space');
    sessionStorage.setItem(SPACE_TICKET_STORAGE_KEY, ticketFor({ ...BASE, kind: 'friend', peer: 'Maya' }));
    expect(hasPendingSpaceEntry()).toBe(true);
    expect(hasPendingQuietJoin()).toBe(false);
  });
});

describe('handleRitualsParentMessage {type:"join"}', () => {
  const TICKET = ticketFor({ ...BASE, quiet: true });
  let posted;

  beforeEach(() => {
    posted = [];
    window.webkit = { messageHandlers: { ritualsSpace: { postMessage: (m) => posted.push(m) } } };
  });
  afterEach(() => {
    setQuietJoinHandler(null);
    delete window.webkit;
  });

  it('hands the ticket to the quiet join page', () => {
    const handler = vi.fn();
    setQuietJoinHandler(handler);
    expect(handleRitualsParentMessage({ source: window.parent, origin: RITUALS_PARENT_ORIGIN, data: { type: 'join', ticket: TICKET } })).toBe(true);
    expect(handler).toHaveBeenCalledWith(TICKET);
    expect(posted).toEqual([]);
  });

  it('answers not_quiet when this page is not the quiet join page', () => {
    expect(handleRitualsParentMessage({ source: window.parent, origin: RITUALS_PARENT_ORIGIN, data: { type: 'join', ticket: TICKET } })).toBe(true);
    expect(posted).toEqual([{ type: 'join-failed', reason: 'not_quiet' }]);
  });

  it('uses the same origin and source checks as the other parent messages', () => {
    const handler = vi.fn();
    setQuietJoinHandler(handler);
    expect(handleRitualsParentMessage({ source: window.parent, origin: 'https://evil.example', data: { type: 'join', ticket: TICKET } })).toBe(false);
    expect(handleRitualsParentMessage({ source: {}, origin: RITUALS_PARENT_ORIGIN, data: { type: 'join', ticket: TICKET } })).toBe(false);
    expect(handler).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });

  it('answers invalid for a malformed ticket from the parent, and runs nothing', () => {
    const handler = vi.fn();
    setQuietJoinHandler(handler);
    expect(handleRitualsParentMessage({ source: window.parent, origin: RITUALS_PARENT_ORIGIN, data: { type: 'join', ticket: 'nope' } })).toBe(true);
    expect(handleRitualsParentMessage({ source: window.parent, origin: RITUALS_PARENT_ORIGIN, data: { type: 'join' } })).toBe(true);
    expect(handler).not.toHaveBeenCalled();
    expect(posted).toEqual([
      { type: 'join-failed', reason: 'invalid' },
      { type: 'join-failed', reason: 'invalid' },
    ]);
  });
});

describe('direct Space store and words', () => {
  afterEach(() => window.localStorage.clear());

  it('remembers a friend conversation per Space and forgets it on a task ticket', () => {
    const seen = [];
    const off = subscribeDirectSpaces((id) => seen.push(id));
    rememberDirectSpace('srv-1', { kind: 'friend', peer: 'Maya' }, 1000);
    expect(readDirectSpace('srv-1')).toEqual({ kind: 'friend', peer: 'Maya' });
    rememberDirectSpace('srv-1', { kind: 'friend', peer: 'Maya B' }, 2000);
    expect(readDirectSpace('srv-1')).toEqual({ kind: 'friend', peer: 'Maya B' });
    rememberDirectSpace('srv-1', { name: 'A task' }, 3000);
    expect(readDirectSpace('srv-1')).toBeNull();
    expect(readDirectSpace('srv-2')).toBeNull();
    off();
    expect(seen).toEqual(['srv-1', 'srv-1', 'srv-1']);
  });

  it('a task ticket for a Space it never saw writes nothing', () => {
    rememberDirectSpace('srv-9', { name: 'A task' });
    expect(window.localStorage.getItem(DIRECT_SPACES_KEY)).toBeNull();
  });

  it('survives a garbled store and keeps at most 200 entries, newest first', () => {
    window.localStorage.setItem(DIRECT_SPACES_KEY, '{not json');
    expect(readDirectSpace('srv-1')).toBeNull();
    for (let i = 0; i < 205; i++) rememberDirectSpace(`srv-${i}`, { kind: 'friend', peer: 'P' }, i);
    const stored = JSON.parse(window.localStorage.getItem(DIRECT_SPACES_KEY));
    expect(Object.keys(stored)).toHaveLength(200);
    expect(readDirectSpace('srv-0')).toBeNull();
    expect(readDirectSpace('srv-204')).toEqual({ kind: 'friend', peer: 'P' });
  });

  it('composer placeholder and decrypt-failure words', () => {
    expect(directComposerPlaceholder('Maya')).toBe('Message Maya');
    expect(directComposerPlaceholder(undefined)).toBe('Write a message');
    expect(directComposerPlaceholder('Maya')).not.toMatch(/commands|#/);
    expect(DIRECT_RECOVERY_PLACEHOLDER).toBe(
      "This was sent before this device joined the conversation, so it can't be shown here.",
    );
    expect(DIRECT_RECOVERY_PLACEHOLDER).not.toMatch(/—/);
  });
});

describe('device tag', () => {
  it('is the first 16 hex characters of SHA-256 of "<user>:<device>"', async () => {
    const tag = await spaceDeviceTag('user-1', 'device-1');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('user-1:device-1')));
    const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
    expect(tag).toBe(hex);
    expect(tag).toMatch(/^[0-9a-f]{16}$/);
    expect(await spaceDeviceTag('user-1', 'device-2')).not.toBe(tag);
    await expect(spaceDeviceTag('', 'device-1')).rejects.toMatchObject({ code: 'no_identity' });
  });
});

describe('normal open: joined once, and nothing on failure', () => {
  afterEach(() => resetSpaceJoinedExpectation());

  it('reports joined with the device tag once for the expected Space', async () => {
    const post = vi.fn();
    expectSpaceJoined({ serverId: 'srv-1', userId: 'user-1', deviceId: 'device-1' });
    expect(await reportSpaceChannelGroup({ serverId: 'srv-2', channelId: 'ch-9', ok: true, post })).toBe('ignored');
    expect(await reportSpaceChannelGroup({ serverId: 'srv-1', channelId: 'ch-1', ok: true, post })).toBe('joined');
    expect(await reportSpaceChannelGroup({ serverId: 'srv-1', channelId: 'ch-1', ok: true, post })).toBe('ignored');
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith({ type: 'joined', device: await spaceDeviceTag('user-1', 'device-1') });
  });

  it('a failed group step sends nothing (no terminal error over a working chat) and never joined', async () => {
    const post = vi.fn();
    expectSpaceJoined({ serverId: 'srv-1', userId: 'user-1', deviceId: 'device-1' });
    expect(await reportSpaceChannelGroup({ serverId: 'srv-1', channelId: 'ch-1', ok: false, post })).toBe('failed');
    expect(await reportSpaceChannelGroup({ serverId: 'srv-1', channelId: 'ch-1', ok: true, post })).toBe('ignored');
    expect(post).not.toHaveBeenCalled();
  });

  it('says nothing when no open expects it (switching channels inside the app)', async () => {
    const post = vi.fn();
    expect(await reportSpaceChannelGroup({ serverId: 'srv-1', channelId: 'ch-1', ok: true, post })).toBe('ignored');
    expect(post).not.toHaveBeenCalled();
  });
});

describe('quiet joiner', () => {
  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  it('answers joined with a running count, one at a time, busy while one runs', async () => {
    const post = vi.fn();
    const first = deferred();
    const run = vi.fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(async () => ({ device: 'abcdabcdabcdabcd' }));
    const joiner = createQuietJoiner({ run, post, classify: classifySpaceError });
    const a = joiner.submit('t1');
    expect(await joiner.submit('t2')).toBe('busy');
    expect(post).toHaveBeenLastCalledWith({ type: 'join-failed', reason: 'busy' });
    first.resolve({ device: 'abcdabcdabcdabcd' });
    expect(await a).toBe('joined');
    expect(post).toHaveBeenLastCalledWith({ type: 'joined', device: 'abcdabcdabcdabcd', n: 1 });
    expect(await joiner.submit('t3')).toBe('joined');
    expect(post).toHaveBeenLastCalledWith({ type: 'joined', device: 'abcdabcdabcdabcd', n: 2 });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('is busy while the page holds it (device set-up) and answers set-up failures', async () => {
    const post = vi.fn();
    const run = vi.fn(async () => ({ device: 'x'.repeat(16) }));
    const joiner = createQuietJoiner({ run, post });
    joiner.hold();
    expect(await joiner.submit('t1')).toBe('busy');
    joiner.release();
    joiner.fail('locked');
    expect(post.mock.calls).toEqual([
      [{ type: 'join-failed', reason: 'busy' }],
      [{ type: 'join-failed', reason: 'locked' }],
    ]);
    expect(run).not.toHaveBeenCalled();
  });

  it('maps failures to short codes and never sends joined for them', async () => {
    const post = vi.fn();
    const errors = [
      Object.assign(new Error('ticket_expired'), { status: 403 }),
      Object.assign(new Error('no_channel'), { code: 'no_channel' }),
      Object.assign(new Error('not_joined'), { code: 'not_joined' }),
      new Error('Failed to fetch'),
    ];
    const run = vi.fn(async () => { throw errors.shift(); });
    const joiner = createQuietJoiner({ run, post, classify: classifySpaceError });
    for (let i = 0; i < 4; i++) expect(await joiner.submit(`t${i}`)).toBe('failed');
    expect(post.mock.calls.map(([m]) => m)).toEqual([
      { type: 'join-failed', reason: 'expired' },
      { type: 'join-failed', reason: 'no_channel' },
      { type: 'join-failed', reason: 'not_joined' },
      { type: 'join-failed', reason: 'network' },
    ]);
    expect(joiner.count).toBe(0);
  });

  it('a run that reloads the page answers nothing and stays busy', async () => {
    const post = vi.fn();
    const run = vi.fn(async () => { throw Object.assign(new Error('reloading'), { code: 'reloading' }); });
    const joiner = createQuietJoiner({ run, post });
    expect(await joiner.submit('t1')).toBe('reloading');
    expect(post).not.toHaveBeenCalled();
    expect(joiner.busy).toBe(true);
  });

  it('a run that hangs is answered timeout once; the late result is not answered', async () => {
    const post = vi.fn();
    const hung = deferred();
    const run = vi.fn()
      .mockImplementationOnce(() => hung.promise)
      .mockImplementationOnce(async () => ({ device: 'abcdabcdabcdabcd' }));
    const joiner = createQuietJoiner({ run, post, timeoutMs: 20 });
    expect(await joiner.submit('t1')).toBe('failed');
    expect(post.mock.calls).toEqual([[{ type: 'join-failed', reason: 'timeout' }]]);
    // Still running: a second ticket never overlaps it.
    expect(joiner.busy).toBe(true);
    expect(await joiner.submit('t2')).toBe('busy');
    hung.resolve({ device: 'abcdabcdabcdabcd' });
    await hung.promise;
    await Promise.resolve();
    expect(joiner.busy).toBe(false);
    expect(post.mock.calls.map(([m]) => m)).toEqual([
      { type: 'join-failed', reason: 'timeout' },
      { type: 'join-failed', reason: 'busy' },
    ]);
    expect(await joiner.submit('t3')).toBe('joined');
    expect(post).toHaveBeenLastCalledWith({ type: 'joined', device: 'abcdabcdabcdabcd', n: 1 });
  });

  it('quietJoinReason falls back to network for anything unknown', () => {
    expect(quietJoinReason(new Error('weird'), () => 'something-else')).toBe('network');
    expect(quietJoinReason({ code: 'busy' })).toBe('busy');
  });
});

describe('joinSpaceTextGroup', () => {
  function fakeDeps({ epochBefore = null, epochAfter = 7, credential = { id: 'cred' }, join, repaired = false, catchup } = {}) {
    let epoch = epochBefore;
    const mlsStore = {
      openStore: vi.fn(async () => ({ db: true })),
      getCredential: vi.fn(async () => credential),
      getGroupEpoch: vi.fn(async () => epoch),
    };
    const mlsGroup = {
      joinOrCreateChannelGroup: vi.fn(join ?? (async () => { epoch = epochAfter; })),
      catchupCommits: vi.fn(catchup ?? (async () => {})),
      repairSplitChannelGroup: vi.fn(async () => {
        if (repaired) epoch = 1;
        return repaired;
      }),
    };
    return { mlsStore, mlsGroup, hushCrypto: {}, api: {} };
  }
  const input = { userId: 'user-1', deviceId: 'device-1', token: 'jwt', baseUrl: 'http://127.0.0.1', channelId: 'ch-1' };

  it('joins or creates the group with the same call the chat uses, and nothing else', async () => {
    const deps = fakeDeps();
    expect(await joinSpaceTextGroup({ ...input, _deps: deps })).toBe('joined');
    expect(deps.mlsGroup.joinOrCreateChannelGroup).toHaveBeenCalledTimes(1);
    expect(deps.mlsGroup.joinOrCreateChannelGroup.mock.calls[0][1]).toBe('ch-1');
    expect(deps.mlsGroup.joinOrCreateChannelGroup.mock.calls[0][0]).toMatchObject({ token: 'jwt', baseUrl: 'http://127.0.0.1' });
    expect(deps.mlsGroup.catchupCommits).not.toHaveBeenCalled();
  });

  it('a group this device already holds: catch-up, then the split check; already when nothing was repaired', async () => {
    const deps = fakeDeps({ epochBefore: 3 });
    expect(await joinSpaceTextGroup({ ...input, _deps: deps })).toBe('already');
    expect(deps.mlsGroup.joinOrCreateChannelGroup).not.toHaveBeenCalled();
    expect(deps.mlsGroup.catchupCommits).toHaveBeenCalledTimes(1);
    expect(deps.mlsGroup.repairSplitChannelGroup).toHaveBeenCalledTimes(1);
    expect(deps.mlsGroup.repairSplitChannelGroup.mock.calls[0][1]).toBe('ch-1');
    expect(deps.mlsGroup.repairSplitChannelGroup.mock.calls[0][0]).toMatchObject({ token: 'jwt', baseUrl: 'http://127.0.0.1' });
    expect(deps.mlsGroup.catchupCommits.mock.invocationCallOrder[0])
      .toBeLessThan(deps.mlsGroup.repairSplitChannelGroup.mock.invocationCallOrder[0]);
  });

  it('train 29: answers joined when the split check repaired a held group', async () => {
    const deps = fakeDeps({ epochBefore: 0, repaired: true });
    expect(await joinSpaceTextGroup({ ...input, _deps: deps })).toBe('joined');
    expect(deps.mlsGroup.joinOrCreateChannelGroup).not.toHaveBeenCalled();
  });

  it('train 29: a failed catch-up on a held group skips the split check and still answers already', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const deps = fakeDeps({ epochBefore: 0, catchup: async () => { throw new Error('offline'); } });
      expect(await joinSpaceTextGroup({ ...input, _deps: deps })).toBe('already');
      expect(deps.mlsGroup.repairSplitChannelGroup).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('train 29: a fresh join never runs the split check', async () => {
    const deps = fakeDeps();
    expect(await joinSpaceTextGroup({ ...input, _deps: deps })).toBe('joined');
    expect(deps.mlsGroup.repairSplitChannelGroup).not.toHaveBeenCalled();
  });

  it('rejects without a credential, and when no epoch is stored afterwards', async () => {
    await expect(joinSpaceTextGroup({ ...input, _deps: fakeDeps({ credential: null }) })).rejects.toMatchObject({ code: 'no_credential' });
    await expect(joinSpaceTextGroup({ ...input, _deps: fakeDeps({ join: async () => {} }) })).rejects.toMatchObject({ code: 'not_joined' });
    await expect(joinSpaceTextGroup({ ...input, _deps: fakeDeps({ join: async () => { throw new Error('epoch_conflict'); } }) })).rejects.toThrow('epoch_conflict');
  });
});
