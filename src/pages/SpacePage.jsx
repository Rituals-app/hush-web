/**
 * /space — the Rituals Space entry (Rituals fork, 2026-11-05).
 *
 * Rituals opens `https://space.rit.al/space#t=<ticket>`. The ticket was
 * already moved into memory + sessionStorage and the address bar rewritten
 * to `/space` by src/lib/ritualsSpaceBoot.js before anything rendered.
 * This page then takes the person in with no input:
 *
 *   - no identity on this device → create one silently
 *     (useAuth.provisionRitualsSpaceIdentity: random phrase, ticket as the
 *     invite code, no PIN, `never` vault policy);
 *   - an identity with a PIN → the PIN unlock panel, then continue;
 *   - signed in → POST /api/rituals/spaces/claim {ticket}, refresh the space
 *     list, then replace the URL with the space's channel route.
 *
 * The page is mounted in both route trees (signed out and signed in), so
 * the in-flight steps live in a module-level single-flight map keyed by the
 * ticket: a remount re-attaches instead of registering or claiming twice.
 * Claims are idempotent on the server, so a repeat tap lands in the same
 * space.
 *
 * Train 27 (2026-11-30):
 *   - Once the chat of the opened Space holds its text group on this device,
 *     the host hears `{type:"joined", device}` once (src/lib/ritualsSpaceJoin.js).
 *   - A friend conversation's ticket (`kind:"friend"`, `peer`) is remembered
 *     per Space so the chat shows it as a conversation (ritualsSpaceDirect.js).
 *   - A quiet ticket (`quiet:true`) opens the quiet join page instead of the
 *     chat: set up this device if needed, claim, join the text group, answer
 *     `joined`, show nothing. It stays up and takes more tickets, one at a
 *     time, by `{type:"join", ticket}` from the parent frame or by a new
 *     `/space#t=` fragment from the native host. It never mounts the chat,
 *     fetches messages, marks anything seen, joins voice or leaves `/space`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowUpRightIcon, RefreshCwIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { RitualsMark } from '@/components/brand/HushLogo';
import { PinUnlockPanel } from '@/components/auth/pin-unlock-panel';
import { PinSetupPanel } from '@/components/auth/pin-setup-panel';
import { useAuth } from '../contexts/AuthContext';
import { getDeviceId } from '../hooks/useAuth';
import { useInstanceContext } from '../contexts/InstanceContext';
import { useBootController } from '../hooks/useBootController.jsx';
import { BODY_SCROLL_MODE, useBodyScrollMode } from '../hooks/useBodyScrollMode';
import { getActiveAuthInstanceUrlSync, normalizeInstanceUrl } from '../lib/authInstanceStore';
import { buildGuildRouteRef } from '../lib/slugify';
import { getGuildChannels } from '../lib/api';
import {
  RITUALS_HOME_URL,
  SPACE_SOURCE_LINKS,
  claimRitualsSpace,
  classifySpaceError,
  clearSpaceTicket,
  isEmbedded,
  isOtherSpaceAccount,
  isQuietSpaceTicket,
  postToRitualsHost,
  readSpaceTicket,
  readSpaceTicketHints,
  reloadForSpaceTicket,
  setQuietJoinHandler,
  spaceDisplayName,
  spaceUsernameCandidates,
  subscribeSpaceTicket,
} from '../lib/ritualsSpace';
import { rememberDirectSpace } from '../lib/ritualsSpaceDirect';
import {
  QUIET_JOIN_RELOADING,
  createQuietJoiner,
  expectSpaceJoined,
  joinSpaceTextGroup,
  spaceDeviceTag,
} from '../lib/ritualsSpaceJoin';
import {
  consumeDeviceJustLinked,
  joinLinkedDeviceChannels,
  markEarlierMessagesElsewhere,
} from '../lib/ritualsSpaceLink';

/** How long the page waits for a session or the space list before offering Retry. */
const STALL_TIMEOUT_MS = 25_000;
/** How long the quiet join page waits on a locked identity before answering `locked`. */
const QUIET_LOCKED_GRACE_MS = 4_000;

const flights = new Map();

/**
 * Runs `run` once per key while it is in flight; later callers share it.
 * A settled flight is forgotten so Retry can start a new one.
 */
function singleFlight(key, run) {
  const existing = flights.get(key);
  if (existing) return existing;
  const promise = Promise.resolve()
    .then(run)
    .finally(() => {
      if (flights.get(key) === promise) flights.delete(key);
    });
  flights.set(key, promise);
  return promise;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function codedError(code) {
  return Object.assign(new Error(code), { code });
}

/** Waits (briefly) for the session token to change after a re-authentication. */
async function waitForNewToken(authRef, previous, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const next = authRef.current?.token;
    if (next && next !== previous) return next;
    await delay(50);
  }
  return null;
}

/** The quiet join page: nothing to see (the host keeps it hidden anyway). */
function QuietJoinScreen() {
  return <div data-rituals-quiet-join="" aria-hidden="true" className="fixed inset-0 bg-transparent" />;
}

/** The space origin: the active auth instance, which is this page's origin. */
function spaceInstanceUrl() {
  return (
    normalizeInstanceUrl(getActiveAuthInstanceUrlSync())
    || normalizeInstanceUrl(window.location.origin)
    || window.location.origin
  );
}

const ERROR_COPY = {
  no_ticket: {
    title: 'Open this Space from Rituals',
    body: 'Spaces open from a shared task in Rituals. Tap the people on the task to come back here.',
    retry: false,
  },
  expired: {
    title: 'This link has expired',
    body: 'This link has expired. Open the Space again from Rituals.',
    retry: false,
  },
  revoked: {
    title: "You're no longer in this Space",
    body: "It belongs to a shared task in Rituals, and you're no longer on that task.",
    retry: false,
  },
  full: {
    title: 'This Space is full',
    body: "There's no room for another device in this Space right now.",
    retry: false,
  },
  used: {
    title: 'This link was already used',
    body: 'Open the Space again from Rituals.',
    retry: false,
  },
  seat_conflict: {
    title: 'Already in this Space',
    body: 'This device is already in this Space as someone else.',
    retry: false,
  },
  banned: {
    title: "You can't join this Space",
    body: 'This device can no longer join this Space.',
    retry: false,
  },
  invalid: {
    title: "This link doesn't work",
    body: 'Open the Space again from Rituals.',
    retry: false,
  },
  unavailable: {
    title: "Spaces aren't available right now",
    body: 'Try again in a little while.',
    retry: true,
  },
  network: {
    title: "Couldn't reach the Space",
    body: 'Check your connection and try again.',
    retry: true,
  },
};

function SpaceScreen({ children, footer = true }) {
  useBodyScrollMode(BODY_SCROLL_MODE.SCROLL);
  const inHost = isEmbedded();
  return (
    <main className="flex min-h-svh w-full flex-col bg-sidebar px-6 py-8 text-foreground">
      <div className="my-auto flex w-full max-w-sm flex-col items-center gap-6 self-center text-center">
        <RitualsMark className="size-11 text-foreground" />
        {children}
      </div>
      {footer ? (
        <p className="mt-8 text-center text-xs text-muted-foreground">
          {inHost ? null : (
            <>
              <a
                className="underline-offset-4 hover:text-foreground hover:underline"
                href={RITUALS_HOME_URL}
              >
                Rituals
              </a>
              <span aria-hidden className="px-1.5">·</span>
            </>
          )}
          <a
            className="underline-offset-4 hover:text-foreground hover:underline"
            href={SPACE_SOURCE_LINKS.index}
            target="_blank"
            rel="noopener noreferrer"
          >
            Source
          </a>
        </p>
      ) : null}
    </main>
  );
}

function ProgressScreen({ title, detail }) {
  return (
    <SpaceScreen>
      <div className="flex flex-col items-center gap-2" role="status" aria-live="polite">
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {detail ? (
          <p className="max-w-full break-words text-sm text-muted-foreground">{detail}</p>
        ) : null}
      </div>
      <Spinner className="size-5 text-muted-foreground" />
    </SpaceScreen>
  );
}

function ErrorScreen({ kind, onRetry, retrying }) {
  const copy = ERROR_COPY[kind] ?? ERROR_COPY.network;
  const inHost = isEmbedded();
  return (
    <SpaceScreen>
      <div className="flex flex-col items-center gap-2" role="alert">
        <h1 className="text-xl font-semibold tracking-tight">{copy.title}</h1>
        <p className="text-sm text-muted-foreground">{copy.body}</p>
      </div>
      <div className="flex w-full flex-col gap-2">
        {copy.retry && onRetry ? (
          <Button size="lg" className="w-full" onClick={onRetry} disabled={retrying}>
            {retrying ? <Spinner data-icon="inline-start" /> : <RefreshCwIcon data-icon="inline-start" />}
            {retrying ? 'Trying again…' : 'Try again'}
          </Button>
        ) : null}
        {inHost ? null : (
          <Button
            asChild
            size="lg"
            variant={copy.retry ? 'ghost' : 'default'}
            className="w-full"
          >
            <a href={RITUALS_HOME_URL}>
              Open Rituals
              <ArrowUpRightIcon data-icon="inline-end" />
            </a>
          </Button>
        )}
      </div>
    </SpaceScreen>
  );
}

export default function SpacePage() {
  const navigate = useNavigate();
  const { bootState } = useBootController();
  const auth = useAuth();
  const { mergedGuilds, refreshGuilds } = useInstanceContext();

  const [ticket, setTicket] = useState(() => readSpaceTicket());
  const [errorKind, setErrorKind] = useState(() => (readSpaceTicket() ? null : 'no_ticket'));
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [claim, setClaim] = useState(null);

  const authRef = useRef(auth);
  authRef.current = auth;
  const mergedGuildsRef = useRef(mergedGuilds);
  mergedGuildsRef.current = mergedGuilds;
  const reauthTriedRef = useRef(new Set());

  const hints = useMemo(() => (ticket ? readSpaceTicketHints(ticket) : null), [ticket]);
  const userId = auth.user?.id ?? null;
  const token = auth.token ?? null;
  // Quiet join page (train 27): chosen by the ticket this page entry runs on,
  // and only inside the Rituals host (its frame or the native web view).
  const quiet = hints?.quiet === true && isEmbedded();
  const quietRef = useRef(quiet);
  quietRef.current = quiet;
  const quietStartedRef = useRef(false);

  useEffect(() => {
    document.title = 'Rituals Space';
  }, []);

  // ── Quiet join: one ticket at a time, answered to the host ─────────────
  const runQuietTicket = useCallback(async (next) => {
    // A ticket for another Rituals account: wipe and re-provision at the next
    // boot, exactly as an open does (the page reloads on /space).
    if (isOtherSpaceAccount(next)) {
      reloadForSpaceTicket(next);
      throw codedError(QUIET_JOIN_RELOADING);
    }
    const instanceUrl = spaceInstanceUrl();
    let current = authRef.current;
    if (!current?.token || !current?.user?.id) throw codedError('no_identity');
    let result;
    try {
      result = await claimRitualsSpace(current.token, next, instanceUrl);
    } catch (err) {
      // A stale session: mint a fresh one once, then claim again.
      if (Number(err?.status) !== 401) throw err;
      const previous = current.token;
      if (!(await current.reauthenticateNow())) throw err;
      if (!(await waitForNewToken(authRef, previous))) throw err;
      current = authRef.current;
      result = await claimRitualsSpace(current.token, next, instanceUrl);
    }
    clearSpaceTicket(next);
    rememberDirectSpace(result.serverId, readSpaceTicketHints(next));
    const deviceId = getDeviceId();
    const uid = current.user.id;
    let channelId = result.channelId;
    if (!channelId) {
      const channels = await getGuildChannels(current.token, result.serverId, instanceUrl);
      channelId = (Array.isArray(channels) ? channels : []).find((c) => c?.type === 'text' && typeof c.id === 'string')?.id ?? null;
    }
    if (!channelId) throw codedError('no_channel');
    await joinSpaceTextGroup({ userId: uid, deviceId, token: current.token, baseUrl: instanceUrl, channelId });
    return { device: await spaceDeviceTag(uid, deviceId) };
  }, []);

  const joinerRef = useRef(null);
  if (!joinerRef.current) {
    joinerRef.current = createQuietJoiner({ run: (t) => runQuietTicket(t), classify: classifySpaceError });
    // Setting up this device comes first: until then a further ticket is busy.
    joinerRef.current.hold();
  }

  // The parent frame's `{type:"join", ticket}` reaches the joiner only while
  // this is the quiet join page.
  useEffect(() => {
    if (!quiet) return undefined;
    const joiner = joinerRef.current;
    setQuietJoinHandler((next) => { void joiner.submit(next); });
    return () => setQuietJoinHandler(null);
  }, [quiet]);

  // A newer ticket delivered to this running page restarts the entry. On the
  // quiet join page a newer quiet ticket (the native host's way to send one)
  // is one more join instead; a ticket a person opened leaves quiet mode.
  useEffect(() => subscribeSpaceTicket((next) => {
    const nextQuiet = isEmbedded() && isQuietSpaceTicket(next);
    if (quietRef.current && nextQuiet) {
      void joinerRef.current.submit(next);
      return;
    }
    if (!nextQuiet) {
      // A person opened a Space here: a quiet ticket that comes later starts
      // the quiet page afresh (set-up first, then its own first run).
      quietStartedRef.current = false;
      joinerRef.current.hold();
    }
    setTicket(next);
    setClaim(null);
    setErrorKind(null);
    setAttempt((n) => n + 1);
  }), []);

  // Terminal screens tell the native host (it may be showing a loader). The
  // quiet join page answers `join-failed` instead and shows nothing.
  useEffect(() => {
    if (!errorKind) return;
    if (quietRef.current) {
      joinerRef.current.release();
      joinerRef.current.fail(errorKind);
      return;
    }
    postToRitualsHost({ type: 'error', reason: errorKind });
  }, [errorKind]);

  const fail = useCallback((kind) => {
    setErrorKind(kind);
    setRetrying(false);
  }, []);

  // ── 1. No identity on this device: create one, no input ────────────────
  const needsIdentity = bootState === 'needs_login' && !auth.hasVault;
  // Rituals fork: no gate. Even when this Rituals account already has the
  // space on another device, this device just opens it; the server shows
  // all of a person's devices as one person.
  useEffect(() => {
    if (!ticket || errorKind || !needsIdentity) return undefined;
    let cancelled = false;
    const usernames = spaceUsernameCandidates(hints);
    const displayName = spaceDisplayName(hints, usernames[0]);
    singleFlight(`provision:${ticket}`, () =>
      authRef.current.provisionRitualsSpaceIdentity({
        ticket,
        displayName,
        usernames,
        instanceUrl: spaceInstanceUrl(),
      }),
    ).catch((err) => {
      if (cancelled) return;
      console.warn('[space] could not set up this device:', err);
      fail(classifySpaceError(err));
    });
    return () => { cancelled = true; };
  }, [ticket, errorKind, needsIdentity, hints, attempt, fail]);

  // ── 2. Signed in: claim the seat (idempotent) ──────────────────────────
  const signedIn = bootState === 'ready' || bootState === 'booted';
  useEffect(() => {
    if (quiet || !ticket || errorKind || !signedIn || !token || !userId || claim) return undefined;
    let cancelled = false;
    const instanceUrl = spaceInstanceUrl();
    singleFlight(`claim:${ticket}:${userId}`, () => claimRitualsSpace(token, ticket, instanceUrl))
      .then((result) => {
        if (!cancelled) setClaim(result);
      })
      .catch(async (err) => {
        if (cancelled) return;
        // A stale session: mint a fresh one once, then claim again.
        if (Number(err?.status) === 401 && !reauthTriedRef.current.has(ticket)) {
          reauthTriedRef.current.add(ticket);
          const ok = await authRef.current.reauthenticateNow();
          if (cancelled) return;
          if (ok) {
            setAttempt((n) => n + 1);
            return;
          }
        }
        console.warn('[space] claim failed:', err);
        fail(classifySpaceError(err));
      });
    return () => { cancelled = true; };
  }, [quiet, ticket, errorKind, signedIn, token, userId, claim, attempt, fail]);

  // ── 2q. Quiet join page: signed in → the joiner takes the first ticket ──
  useEffect(() => {
    if (!quiet || !ticket || errorKind || !signedIn || !token || !userId) return;
    if (quietStartedRef.current) return;
    quietStartedRef.current = true;
    const joiner = joinerRef.current;
    joiner.release();
    void joiner.submit(ticket);
  }, [quiet, ticket, errorKind, signedIn, token, userId]);

  // The quiet page cannot ask for a PIN: an identity that stays locked is
  // answered, not shown (after a short grace, so a passing boot state is not
  // taken for a lock).
  const locked = bootState === 'needs_pin' || bootState === 'pin_setup'
    || (bootState === 'needs_login' && auth.hasVault);
  useEffect(() => {
    // Once the joiner has started it answers for itself: a later lock (or a
    // dropped session) must not answer a ticket that is still running.
    if (!quiet || !ticket || errorKind || !locked || quietStartedRef.current) return undefined;
    const timer = setTimeout(() => fail('locked'), QUIET_LOCKED_GRACE_MS);
    return () => clearTimeout(timer);
  }, [quiet, ticket, errorKind, locked, fail]);

  // ── 3. Open the space once it is in the list ───────────────────────────
  useEffect(() => {
    if (quiet || !claim || errorKind || bootState !== 'booted') return undefined;
    let cancelled = false;
    (async () => {
      const instanceUrl = spaceInstanceUrl();
      const known = () => mergedGuildsRef.current.some((g) => g.id === claim.serverId);
      for (let i = 0; i < 5 && !known(); i++) {
        try {
          await refreshGuilds(instanceUrl);
        } catch {
          // Retried below; the WS member_joined event also refreshes.
        }
        if (cancelled) return;
        if (known()) break;
        await delay(300 * (i + 1));
        if (cancelled) return;
      }
      if (!known()) {
        fail('network');
        return;
      }
      // Rituals fork: right after a device link, join the MLS group of every
      // channel in the spaces this identity is seated in (background, per
      // channel mutex; channels already joined are skipped).
      const linkedAt = consumeDeviceJustLinked();
      if (linkedAt != null) {
        if (claim.othersSeated === true) {
          markEarlierMessagesElsewhere(claim.serverId, linkedAt);
        }
        const current = authRef.current;
        const serverIds = mergedGuildsRef.current
          .filter((g) => !g.instanceUrl || normalizeInstanceUrl(g.instanceUrl) === normalizeInstanceUrl(instanceUrl))
          .map((g) => g.id);
        joinLinkedDeviceChannels({
          userId: current.user?.id,
          deviceId: getDeviceId(),
          token: current.token,
          baseUrl: instanceUrl,
          serverIds,
        }).catch((err) => console.warn('[space] joining channels after link failed:', err));
      }
      clearSpaceTicket(ticket);
      // Train 27: a friend conversation is shown as one; the chat's group
      // step tells the host once this device holds the group.
      rememberDirectSpace(claim.serverId, hints);
      expectSpaceJoined({
        serverId: claim.serverId,
        userId: authRef.current.user?.id ?? null,
        deviceId: getDeviceId(),
      });
      const host = new URL(instanceUrl).host;
      const ref = buildGuildRouteRef('space', claim.serverId);
      navigate(
        claim.channelId ? `/${host}/${ref}/${claim.channelId}` : `/${host}/${ref}`,
        { replace: true },
      );
    })();
    return () => { cancelled = true; };
  }, [quiet, claim, errorKind, bootState, refreshGuilds, navigate, ticket, hints, fail]);

  // ── Watchdog: never spin forever (offline unlock, slow boot) ────────────
  // The quiet page watches only its setup: once the joiner runs it answers,
  // also when the session drops for a moment during a run.
  const quietRunning = quiet && signedIn && Boolean(token) && Boolean(userId);
  useEffect(() => {
    if (!ticket || errorKind || quietRunning || (quiet && quietStartedRef.current)) return undefined;
    if (bootState === 'needs_pin' || bootState === 'pin_setup') return undefined;
    if (bootState === 'needs_login' && auth.hasVault) return undefined;
    const timer = setTimeout(() => fail(quiet ? 'timeout' : 'network'), STALL_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [ticket, errorKind, quiet, quietRunning, bootState, auth.hasVault, attempt, fail]);

  const retry = useCallback(async () => {
    setRetrying(true);
    // Unlocked locally but no server session yet: mint one now.
    const current = authRef.current;
    if (current.vaultState === 'unlocked' && !current.token) {
      await current.reauthenticateNow();
    }
    setClaim(null);
    setErrorKind(null);
    setRetrying(false);
    setAttempt((n) => n + 1);
  }, []);

  // ── Render ──────────────────────────────────────────────────────────────
  if (quiet) return <QuietJoinScreen />;
  if (errorKind) {
    return <ErrorScreen kind={errorKind} onRetry={retry} retrying={retrying} />;
  }

  // An identity with a PIN: unlock first, then the steps above continue.
  if (bootState === 'needs_pin' || (bootState === 'needs_login' && auth.hasVault)) {
    return <PinUnlockPanel />;
  }
  if (bootState === 'pin_setup') {
    return <PinSetupPanel />;
  }

  const spaceName = hints?.name?.trim() || null;
  if (needsIdentity) {
    return <ProgressScreen title="Opening the space" detail={spaceName ?? 'Setting up this device…'} />;
  }
  return <ProgressScreen title="Opening the space" detail={spaceName} />;
}
