/**
 * Train 27 (2026-11-30): the quiet join page with a fake host. Synthetic
 * tickets only; the group step (joinSpaceTextGroup) is a stub, so nothing
 * here makes or checks keys or groups.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const { authState, bootState, mockProvision, ticketState, ticketListener, mockJoin, mockRefreshGuilds } = vi.hoisted(() => ({
  authState: { current: null },
  bootState: { current: 'booted' },
  mockProvision: vi.fn(),
  ticketState: { current: null },
  ticketListener: { current: null },
  mockJoin: vi.fn(),
  mockRefreshGuilds: vi.fn(async () => {}),
}));

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => authState.current }));
vi.mock('../hooks/useAuth', () => ({ getDeviceId: () => 'synthetic-device' }));
vi.mock('../hooks/useBootController.jsx', () => ({ useBootController: () => ({ bootState: bootState.current }) }));
vi.mock('../contexts/InstanceContext', () => ({
  useInstanceContext: () => ({ mergedGuilds: [], refreshGuilds: mockRefreshGuilds }),
}));
vi.mock('@/components/auth/pin-unlock-panel', () => ({ PinUnlockPanel: () => <div>pin unlock</div> }));
vi.mock('@/components/auth/pin-setup-panel', () => ({ PinSetupPanel: () => <div>pin setup</div> }));
vi.mock('../lib/ritualsSpace', async (importOriginal) => ({
  ...(await importOriginal()),
  readSpaceTicket: () => ticketState.current,
  subscribeSpaceTicket: (listener) => {
    ticketListener.current = listener;
    return () => { ticketListener.current = null; };
  },
}));
vi.mock('../lib/ritualsSpaceJoin', async (importOriginal) => ({
  ...(await importOriginal()),
  joinSpaceTextGroup: (...args) => mockJoin(...args),
}));

import SpacePage from './SpacePage.jsx';
import { RITUALS_PARENT_ORIGIN, handleRitualsParentMessage } from '../lib/ritualsSpace';
import { spaceDeviceTag } from '../lib/ritualsSpaceJoin';
import { readDirectSpace } from '../lib/ritualsSpaceDirect';

const ACCT = 'c'.repeat(64);

function b64url(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function ticketFor(extra) {
  const payload = { sp: 'sp', sub: 'sub', exp: 4102444800, dn: 'Jules', acct: ACCT, ...extra };
  return `rt1.${b64url(JSON.stringify(payload))}.${'S'.repeat(43)}`;
}

const QUIET_1 = ticketFor({ sp: 'sp-1', kind: 'friend', peer: 'Maya', quiet: true });
const QUIET_2 = ticketFor({ sp: 'sp-2', kind: 'friend', peer: 'Ana', quiet: true });
const QUIET_3 = ticketFor({ sp: 'sp-3', kind: 'friend', peer: 'Lu', quiet: true });
const OPEN = ticketFor({ sp: 'sp-1', kind: 'friend', peer: 'Maya' });

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/space']}>
      <Routes>
        <Route path="/space" element={<SpacePage />} />
        <Route path="*" element={<div>navigated away</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('SpacePage quiet join page', () => {
  let posted;
  let fetchSpy;
  let claims;

  beforeEach(() => {
    posted = [];
    claims = 0;
    window.localStorage.clear();
    window.localStorage.setItem('rituals_space_account', ACCT);
    window.webkit = { messageHandlers: { ritualsSpace: { postMessage: (m) => posted.push(m) } } };
    ticketState.current = QUIET_1;
    bootState.current = 'booted';
    mockJoin.mockReset();
    mockJoin.mockResolvedValue('joined');
    mockProvision.mockReset();
    mockRefreshGuilds.mockClear();
    authState.current = {
      user: { id: 'synthetic-user' },
      token: 'synthetic-jwt',
      hasVault: true,
      provisionRitualsSpaceIdentity: mockProvision,
      reauthenticateNow: vi.fn(async () => false),
    };
    fetchSpy = vi.fn(async (url) => {
      if (String(url).endsWith('/api/rituals/spaces/claim')) {
        claims += 1;
        return { ok: true, status: 200, json: async () => ({ serverId: `srv-${claims}`, channelId: `ch-${claims}` }) };
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    delete window.webkit;
    window.localStorage.clear();
  });

  it('claims, joins the text group, answers joined, shows nothing and stays on /space', async () => {
    const { container } = renderPage();
    const device = await spaceDeviceTag('synthetic-user', 'synthetic-device');
    await waitFor(() => expect(posted).toContainEqual({ type: 'joined', device, n: 1 }));
    expect(mockJoin).toHaveBeenCalledTimes(1);
    expect(mockJoin.mock.calls[0][0]).toMatchObject({ userId: 'synthetic-user', deviceId: 'synthetic-device', token: 'synthetic-jwt', channelId: 'ch-1' });
    // Nothing to see, nothing else fetched (no messages, no seen marks), no navigation.
    expect(container.querySelector('[data-rituals-quiet-join]')).not.toBeNull();
    expect(container.textContent).toBe('');
    expect(screen.queryByText('navigated away')).toBeNull();
    expect(fetchSpy.mock.calls.map(([url]) => String(url)).every((u) => u.endsWith('/api/rituals/spaces/claim'))).toBe(true);
    expect(mockRefreshGuilds).not.toHaveBeenCalled();
    expect(posted.some((m) => m.type === 'ready' || m.type === 'error')).toBe(false);
    // The conversation is remembered for when the person opens it.
    expect(readDirectSpace('srv-1')).toEqual({ kind: 'friend', peer: 'Maya' });
  });

  it('takes more tickets from the parent one at a time and counts them', async () => {
    renderPage();
    const device = await spaceDeviceTag('synthetic-user', 'synthetic-device');
    await waitFor(() => expect(posted).toContainEqual({ type: 'joined', device, n: 1 }));

    const slow = deferred();
    mockJoin.mockImplementationOnce(() => slow.promise);
    const join = (ticket) => handleRitualsParentMessage({ source: window.parent, origin: RITUALS_PARENT_ORIGIN, data: { type: 'join', ticket } });
    await act(async () => { expect(join(QUIET_2)).toBe(true); });
    await act(async () => { expect(join(QUIET_3)).toBe(true); });
    await waitFor(() => expect(posted).toContainEqual({ type: 'join-failed', reason: 'busy' }));
    await act(async () => { slow.resolve('joined'); });
    await waitFor(() => expect(posted).toContainEqual({ type: 'joined', device, n: 2 }));
    await act(async () => { join(QUIET_3); });
    await waitFor(() => expect(posted).toContainEqual({ type: 'joined', device, n: 3 }));
    expect(readDirectSpace('srv-3')).toEqual({ kind: 'friend', peer: 'Lu' });
    expect(screen.queryByText('navigated away')).toBeNull();
  });

  it('a newer quiet ticket from the native host (fragment) is one more join', async () => {
    renderPage();
    const device = await spaceDeviceTag('synthetic-user', 'synthetic-device');
    await waitFor(() => expect(posted).toContainEqual({ type: 'joined', device, n: 1 }));
    await act(async () => { ticketListener.current(QUIET_2); });
    await waitFor(() => expect(posted).toContainEqual({ type: 'joined', device, n: 2 }));
  });

  it('a ticket a person opened leaves quiet mode and opens the Space as today', async () => {
    renderPage();
    const device = await spaceDeviceTag('synthetic-user', 'synthetic-device');
    await waitFor(() => expect(posted).toContainEqual({ type: 'joined', device, n: 1 }));
    await act(async () => { ticketListener.current(OPEN); });
    await waitFor(() => expect(screen.getByText('Opening the space')).toBeTruthy());
  });

  it('a failed group step answers join-failed and never joined', async () => {
    mockJoin.mockRejectedValueOnce(Object.assign(new Error('not_joined'), { code: 'not_joined' }));
    renderPage();
    await waitFor(() => expect(posted).toContainEqual({ type: 'join-failed', reason: 'not_joined' }));
    expect(posted.some((m) => m.type === 'joined' || m.type === 'error')).toBe(false);
  });

  it('a refused claim answers with its short code', async () => {
    fetchSpy.mockImplementation(async () => ({ ok: false, status: 403, json: async () => ({ error: 'ticket_revoked' }) }));
    renderPage();
    await waitFor(() => expect(posted).toContainEqual({ type: 'join-failed', reason: 'revoked' }));
    expect(mockJoin).not.toHaveBeenCalled();
  });

  it('first run: sets this device up silently, then joins', async () => {
    bootState.current = 'needs_login';
    authState.current = { ...authState.current, user: null, token: null, hasVault: false };
    const provisioned = deferred();
    mockProvision.mockReturnValue(provisioned.promise);
    const view = renderPage();
    await waitFor(() => expect(mockProvision).toHaveBeenCalledTimes(1));
    expect(mockProvision.mock.calls[0][0]).toMatchObject({ ticket: QUIET_1 });
    // A join while this device is being set up is busy.
    await act(async () => {
      handleRitualsParentMessage({ source: window.parent, origin: RITUALS_PARENT_ORIGIN, data: { type: 'join', ticket: QUIET_2 } });
    });
    expect(posted).toContainEqual({ type: 'join-failed', reason: 'busy' });
    // Provisioning signs in.
    bootState.current = 'ready';
    authState.current = { ...authState.current, user: { id: 'synthetic-user' }, token: 'synthetic-jwt', hasVault: true };
    await act(async () => { provisioned.resolve(); });
    view.rerender(
      <MemoryRouter initialEntries={['/space']}>
        <Routes>
          <Route path="/space" element={<SpacePage />} />
          <Route path="*" element={<div>navigated away</div>} />
        </Routes>
      </MemoryRouter>,
    );
    const device = await spaceDeviceTag('synthetic-user', 'synthetic-device');
    await waitFor(() => expect(posted).toContainEqual({ type: 'joined', device, n: 1 }));
    expect(screen.queryByText('pin unlock')).toBeNull();
  });

  it('a locked identity is answered (locked), never shown', async () => {
    vi.useFakeTimers();
    bootState.current = 'needs_pin';
    authState.current = { ...authState.current, user: null, token: null };
    const { container } = renderPage();
    expect(screen.queryByText('pin unlock')).toBeNull();
    await act(async () => { vi.advanceTimersByTime(4100); });
    expect(posted).toContainEqual({ type: 'join-failed', reason: 'locked' });
    expect(container.textContent).toBe('');
  });

  it('a quiet ticket after a ticket a person opened starts the quiet page afresh', async () => {
    renderPage();
    const device = await spaceDeviceTag('synthetic-user', 'synthetic-device');
    await waitFor(() => expect(posted).toContainEqual({ type: 'joined', device, n: 1 }));
    await act(async () => { ticketListener.current(OPEN); });
    await act(async () => { ticketListener.current(QUIET_2); });
    await waitFor(() => expect(posted).toContainEqual({ type: 'joined', device, n: 2 }));
    expect(mockJoin).toHaveBeenCalledTimes(2);
  });

  it('a session that drops while a run is in flight gets that ticket one answer only', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const slow = deferred();
    mockJoin.mockImplementationOnce(() => slow.promise);
    // A new element each time, so a rerender reads the changed auth state.
    const tree = () => (
      <MemoryRouter initialEntries={['/space']}>
        <Routes>
          <Route path="/space" element={<SpacePage />} />
          <Route path="*" element={<div>navigated away</div>} />
        </Routes>
      </MemoryRouter>
    );
    const view = render(tree());
    for (let i = 0; i < 50 && mockJoin.mock.calls.length === 0; i++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    }
    expect(mockJoin).toHaveBeenCalledTimes(1);
    const answers = () => posted.filter((m) => m.type === 'joined' || m.type === 'join-failed');
    // The identity locks mid-run: the page's 4 s lock answer must not fire.
    bootState.current = 'needs_pin';
    authState.current = { ...authState.current, user: null, token: null };
    view.rerender(tree());
    await act(async () => { vi.advanceTimersByTime(5_000); });
    expect(answers()).toEqual([]);
    // Signed in again without a session yet: the set-up watchdog must not fire
    // either. Only the run's own time limit answers, once.
    bootState.current = 'ready';
    view.rerender(tree());
    await act(async () => { vi.advanceTimersByTime(26_000); });
    expect(answers()).toEqual([{ type: 'join-failed', reason: 'timeout' }]);
    // The late result is not answered.
    await act(async () => { slow.resolve('joined'); });
    await act(async () => { await Promise.resolve(); });
    expect(answers()).toEqual([{ type: 'join-failed', reason: 'timeout' }]);
  });

  it('the parent join message is refused once the quiet page is gone', async () => {
    const view = renderPage();
    const device = await spaceDeviceTag('synthetic-user', 'synthetic-device');
    await waitFor(() => expect(posted).toContainEqual({ type: 'joined', device, n: 1 }));
    view.unmount();
    handleRitualsParentMessage({ source: window.parent, origin: RITUALS_PARENT_ORIGIN, data: { type: 'join', ticket: QUIET_2 } });
    expect(posted).toContainEqual({ type: 'join-failed', reason: 'not_quiet' });
  });
});
