import { afterEach, describe, expect, it, vi } from 'vitest';

// Rituals fork (2026-11-06): boot in src/main.jsx. The boot-time update step
// (src/lib/quietUpdate.ts) runs before the ticket is read, the account is
// checked or the app is loaded, and boot stops when it is reloading the page.
// When the app module fails to load (after a release, this page's old build
// asks for files the host no longer has), boot loads the newer build, asks
// first while other Space pages are open, or offers a retry.

const calls = vi.hoisted(() => []);
const state = vi.hoisted(() => ({
  outcomes: [], controllerChanged: false, framed: false, appError: null, quiet: false, storageUsable: true, accountBlocked: false,
}));

vi.mock('./lib/ritualsSpaceBoot.js', () => ({}));
vi.mock('./lib/ritualsSpace', () => ({
  ensureSpaceAccount: vi.fn(async () => {
    calls.push('account');
    if (state.accountBlocked) throw new Error('space_account_switch_blocked');
  }),
  isFramed: vi.fn(() => state.framed),
  isQuietSpaceTicket: vi.fn(() => state.quiet),
  postToRitualsHost: vi.fn((message) => { calls.push(`host:${message.type}:${message.reason}`); }),
  postToRitualsParent: vi.fn((message) => { calls.push(`parent:${message.type}`); }),
  readSpaceTicket: vi.fn(() => { calls.push('ticket'); return null; }),
}));
vi.mock('./lib/ritualsSpaceProbe', () => ({
  checkFrameStorage: vi.fn(async () => {
    calls.push('storage');
    return state.storageUsable ? { usable: true } : { usable: false, reason: 'indexeddb_unavailable' };
  }),
}));
vi.mock('./lib/ritualsSpaceInstance', () => ({
  isFrameHostTopLevel: vi.fn(() => { calls.push('frame-host'); return false; }),
  pageInstanceOrigin: vi.fn(() => 'https://space.example.test'),
}));
vi.mock('./lib/quietUpdate', () => ({
  applyWaitingBuildAtStart: vi.fn(async (options) => {
    calls.push(options?.awaitInstall ? 'quiet-await' : 'quiet');
    return state.outcomes.shift() ?? 'none-waiting';
  }),
  controllerChangedSinceBoot: vi.fn(() => state.controllerChanged),
  activateWaitingBuild: vi.fn(async () => { calls.push('activate'); }),
}));
vi.mock('./lib/chunkErrors', async (importOriginal) => {
  const actual = await importOriginal();
  // An error thrown by a vi.doMock factory reaches the importer wrapped by
  // vitest, with the thrown error as its cause.
  return { ...actual, isChunkLoadError: (error) => actual.isChunkLoadError(error?.cause ?? error) };
});

const LOADING = 'Loading the latest version of this Space…';
// What Update does differs by outcome, and the notice says so.
const ASK_OTHER_PAGES = 'A newer version of this Space is ready. Updating also reloads other open Space tabs and interrupts a call or an unsent message there.';
const ASK_MAYBE_OTHER_PAGES = 'A newer version of this Space is ready. Updating also reloads any other open Space tabs and interrupts a call or an unsent message there.';
const ASK_NO_STORAGE = 'A newer version of this Space is ready.';
// A newer build is ready, but this tab already reloaded into one within the
// retry window: asking is honest, a connection error would not be.
const ASK_RECENT = 'A newer version of this Space is ready.';
const RETRY = 'This Space could not load. Check your connection, then try again.';
const BROKEN = 'This Space could not load. Try again.';

function chunkError() {
  return new TypeError('Failed to fetch dynamically imported module: https://space.example.test/assets/appMain-old.js');
}

function notice() {
  return document.querySelector('#root main p')?.textContent ?? null;
}

function noticeButton() {
  return document.querySelector('#root main button');
}

/** Boots src/main.jsx and waits until `settled` passes, then one more tick. */
async function boot(setup, settled) {
  calls.length = 0;
  Object.assign(state, {
    outcomes: [], controllerChanged: false, framed: false, appError: null, quiet: false, storageUsable: true, accountBlocked: false,
  }, setup);
  state.outcomes = [...state.outcomes];
  document.body.innerHTML = '<div id="root"></div>';
  vi.resetModules();
  // Registered per boot: a vi.mock factory runs only once per file.
  vi.doMock('./appMain.jsx', () => {
    calls.push('app');
    if (state.appError) throw state.appError;
    return {};
  });
  await import('./main.jsx');
  await vi.waitFor(settled);
  // Let any step that should not run have its chance to run.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return [...calls];
}

const lastCall = (name) => () => expect(calls.at(-1)).toBe(name);
const showsNotice = (text) => () => expect(notice()).toBe(text);

/** Stands in for window.location.reload; afterEach puts the real one back. */
function stubReload() {
  const reload = vi.fn();
  vi.stubGlobal('location', { ...window.location, reload });
  return reload;
}

const connectionReturns = () => window.dispatchEvent(new Event('online'));

afterEach(() => {
  // A retry notice from this test may still be listening: it listens once.
  stubReload();
  connectionReturns();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('boot order (src/main.jsx)', () => {
  it.each(['none-waiting', 'other-pages', 'recent', 'error', 'no-locks', 'uncontrolled', 'offline'])(
    'runs the update step first, then boots the app (%s)',
    async (outcome) => {
      expect(await boot({ outcomes: [outcome] }, lastCall('app'))).toEqual(['frame-host', 'quiet', 'ticket', 'account', 'app']);
    },
  );

  it.each(['applied', 'taken-over'])(
    'stops before the ticket, the account check and the app when it is reloading (%s)',
    async (outcome) => {
      expect(await boot({ outcomes: [outcome] }, lastCall('quiet'))).toEqual(['frame-host', 'quiet']);
    },
  );

  it('checks again right before the app loads when another page activated a newer build meanwhile', async () => {
    const order = await boot(
      { outcomes: ['none-waiting', 'taken-over'], controllerChanged: true },
      () => expect(calls.filter((call) => call === 'quiet')).toHaveLength(2),
    );

    expect(order).toEqual(['frame-host', 'quiet', 'ticket', 'account', 'quiet']);
  });

  it('boots the app after that second check when it does not reload', async () => {
    const order = await boot({ outcomes: ['none-waiting', 'recent'], controllerChanged: true }, lastCall('app'));

    expect(order).toEqual(['frame-host', 'quiet', 'ticket', 'account', 'quiet', 'app']);
  });

  it('does not check again when the worker did not change', async () => {
    const order = await boot({ outcomes: ['none-waiting', 'applied'] }, lastCall('app'));

    expect(order).toEqual(['frame-host', 'quiet', 'ticket', 'account', 'app']);
  });
});

describe('when the app module fails to load (src/main.jsx)', () => {
  it.each(['applied', 'taken-over'])(
    'loads the newer build, waiting for one still installing (%s)',
    async (outcome) => {
      const order = await boot({ outcomes: ['none-waiting', outcome], appError: chunkError() }, lastCall('quiet-await'));

      expect(order).toEqual(['frame-host', 'quiet', 'ticket', 'account', 'app', 'quiet-await']);
      expect(notice()).toBe(LOADING);
      expect(noticeButton()).toBeNull();
    },
  );

  it.each([
    ['other-pages', ASK_OTHER_PAGES],
    ['no-locks', ASK_MAYBE_OTHER_PAGES],
    ['lock-late', ASK_MAYBE_OTHER_PAGES],
    ['no-storage', ASK_NO_STORAGE],
    ['recent', ASK_RECENT],
  ])(
    'asks before loading the newer build, saying what Update does (%s)',
    async (outcome, copy) => {
      await boot({ outcomes: ['none-waiting', outcome], appError: chunkError() }, showsNotice(copy));

      const button = noticeButton();
      expect(button?.textContent).toBe('Update');
      expect(calls).not.toContain('activate');
      button.click();
      expect(button.disabled).toBe(true);
      expect(calls.at(-1)).toBe('activate');
      expect(calls.filter((call) => call === 'activate')).toHaveLength(1);
    },
  );

  it.each([
    ['other-pages', ASK_OTHER_PAGES],
    ['recent', ASK_RECENT],
  ])('reloads once when another page activates the newer build while it asks (%s)', async (outcome, copy) => {
    const serviceWorker = new EventTarget();
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: serviceWorker });
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    try {
      await boot({ outcomes: ['none-waiting', outcome], appError: chunkError() }, showsNotice(copy));
      expect(reload).not.toHaveBeenCalled();

      serviceWorker.dispatchEvent(new Event('controllerchange'));
      serviceWorker.dispatchEvent(new Event('controllerchange'));

      expect(reload).toHaveBeenCalledOnce();
      expect(calls).not.toContain('activate');
    } finally {
      vi.unstubAllGlobals();
      delete navigator.serviceWorker;
    }
  });

  it.each(['none-waiting', 'uncontrolled', 'no-registration', 'post-failed', 'error', 'offline'])(
    'offers a retry when no newer build can be loaded (%s)',
    async (outcome) => {
      const order = await boot({ outcomes: ['none-waiting', outcome], appError: chunkError() }, showsNotice(RETRY));

      expect(order).toEqual(['frame-host', 'quiet', 'ticket', 'account', 'app', 'quiet-await']);
      expect(noticeButton()?.textContent).toBe('Try again');
    },
  );

  it('loads again by itself, once, when the connection returns to the retry notice', async () => {
    const reload = stubReload();
    await boot({ outcomes: ['offline', 'offline'], appError: chunkError() }, showsNotice(RETRY));
    expect(reload).not.toHaveBeenCalled();

    connectionReturns();
    connectionReturns();

    expect(reload).toHaveBeenCalledOnce();
  });

  it('never reloads a page whose app is running when the connection returns', async () => {
    const reload = stubReload();
    await boot({ outcomes: ['offline'] }, lastCall('app'));

    connectionReturns();

    expect(reload).not.toHaveBeenCalled();
  });

  it.each([
    ['the app module threw', { outcomes: ['none-waiting'], appError: new Error('boom') }, BROKEN],
    ['a newer build asks first', { outcomes: ['none-waiting', 'other-pages'], appError: chunkError() }, ASK_OTHER_PAGES],
  ])('leaves it to the person when the connection returns and %s', async (_label, setup, copy) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const reload = stubReload();
    await boot(setup, showsNotice(copy));

    connectionReturns();

    expect(reload).not.toHaveBeenCalled();
    expect(notice()).toBe(copy);
  });

  it.each([
    ['Firefox', new TypeError('error loading dynamically imported module: https://space.example.test/assets/appMain-old.js')],
    ['Safari', new TypeError('Importing a module script failed.')],
    ['a stylesheet', new Error('Unable to preload CSS for /assets/appMain-old.css')],
  ])('recognises a failed load as %s words it', async (_label, error) => {
    const order = await boot({ outcomes: ['none-waiting', 'applied'], appError: error }, lastCall('quiet-await'));

    expect(order.at(-1)).toBe('quiet-await');
  });

  it('in the Rituals pane, tells the parent first and uses the pane layout', async () => {
    const order = await boot(
      { outcomes: ['none-waiting', 'none-waiting'], framed: true, appError: chunkError() },
      showsNotice(RETRY),
    );

    expect(order).toEqual(['frame-host', 'quiet', 'ticket', 'storage', 'account', 'app', 'parent:busy', 'quiet-await']);
    expect(document.querySelector('#root main')?.getAttribute('style')).toContain('max-width:22rem');
  });

  it('shows a retry and logs the error when the app module itself throws', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = new Error('boom');

    const order = await boot({ outcomes: ['none-waiting'], appError: broken }, showsNotice(BROKEN));

    expect(order).toEqual(['frame-host', 'quiet', 'ticket', 'account', 'app']);
    expect(noticeButton()?.textContent).toBe('Try again');
    expect(consoleError).toHaveBeenCalledOnce();
    const logged = consoleError.mock.calls[0][0];
    expect(logged === broken || logged?.cause === broken).toBe(true);
  });

  it('tells the Rituals parent when the app module itself throws in the pane', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const order = await boot({ outcomes: ['none-waiting'], framed: true, appError: new Error('boom') }, showsNotice(BROKEN));

    expect(order).toEqual(['frame-host', 'quiet', 'ticket', 'storage', 'account', 'app', 'parent:busy']);
  });
});

// Train 27: the hidden quiet join page answers a failure before the app runs
// to its host (join-failed), and shows the pane nothing that asks to be seen.
describe('the quiet join page at boot (src/main.jsx)', () => {
  it('answers other_tab when another Space tab blocks the account switch', async () => {
    const order = await boot({ quiet: true, accountBlocked: true }, lastCall('host:join-failed:other_tab'));
    expect(order).toEqual(['frame-host', 'quiet', 'ticket', 'account', 'host:join-failed:other_tab']);
    expect(notice()).toBeNull();
  });

  it('answers unavailable when the frame cannot keep data, and never boots', async () => {
    const order = await boot({ quiet: true, framed: true, storageUsable: false }, lastCall('host:join-failed:unavailable'));
    expect(order).toEqual(['frame-host', 'quiet', 'ticket', 'storage', 'host:join-failed:unavailable']);
    expect(notice()).toBeNull();
  });

  it('answers unavailable when the app does not load, without asking to be shown', async () => {
    const order = await boot({ quiet: true, framed: true, appError: chunkError() }, lastCall('host:join-failed:unavailable'));
    expect(order).toEqual(['frame-host', 'quiet', 'ticket', 'storage', 'account', 'app', 'host:join-failed:unavailable']);
    expect(order).not.toContain('parent:busy');
  });

  it('a ticket a person opened keeps the visible notices', async () => {
    const order = await boot({ accountBlocked: true }, showsNotice('Another Space tab is still open on this device. Close it, then open the Space again from Rituals.'));
    expect(order.some((call) => call.startsWith('host:'))).toBe(false);
  });
});
