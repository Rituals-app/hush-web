/**
 * Rituals fork (train 27): one ciphertext is processed by the MLS group at
 * most once, whoever asks for it.
 *
 * The fake group below behaves like the real one on the point that matters:
 * a message key can be used once, so a second decrypt of the same ciphertext
 * throws `SecretTreeError(SecretReuseError)`. The fake plaintext cache is a
 * real map, written by setCachedMessage and read by getCachedMessage, as the
 * MLS store's local plaintext table is.
 */
import * as React from "react"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { renderHook, act, waitFor } from "@testing-library/react"

import {
  channelDecryptsInFlight,
  mergeHistoryPage,
  useChannelMessages,
  type ChatMessage,
} from "./useChannelMessages"

const { mockGetChannelMessages, fake } = vi.hoisted(() => {
  const fake = {
    cache: new Map<string, { content: string; senderId?: string; timestamp: number }>(),
    used: new Set<string>(),
    plaintextByCt: new Map<string, string>(),
    // Ciphertexts whose decrypt always fails (sent before this device joined).
    unreadable: new Set<string>(),
    // Optional gate: decrypt waits for this before it touches the group.
    hold: null as Promise<void> | null,
  }
  return { mockGetChannelMessages: vi.fn(), fake }
})

function ctKey(bytes: Uint8Array): string {
  return Array.from(bytes).join(",")
}

const decryptFromChannel = vi.fn(async (bytes: Uint8Array) => {
  await Promise.resolve()
  if (fake.hold) await fake.hold
  const k = ctKey(bytes)
  if (fake.unreadable.has(k)) throw new Error("AeadError")
  if (fake.used.has(k)) throw new Error("SecretTreeError(SecretReuseError)")
  fake.used.add(k)
  const pt = fake.plaintextByCt.get(k)
  if (pt == null) throw new Error("unknown ciphertext")
  return pt
})
const getCachedMessage = vi.fn(async (id: string) => {
  await Promise.resolve()
  return fake.cache.get(id) ?? null
})
const setCachedMessage = vi.fn(
  async (id: string, payload: { content: string; senderId?: string; timestamp: number }) => {
    await Promise.resolve()
    fake.cache.set(id, payload)
  }
)

vi.mock("./useAuth", () => ({ getDeviceId: () => "device-self" }))
vi.mock("./useMLS", () => ({
  useMLS: () => ({
    encryptForChannel: vi.fn(),
    decryptFromChannel,
    getCachedMessage,
    setCachedMessage,
  }),
}))
vi.mock("@/lib/api", () => ({ getChannelMessages: mockGetChannelMessages }))

let idx = 0
function makeRow(text: string, id = `m-${++idx}`, ts = Date.UTC(2026, 11, 1, 9, 0, idx)) {
  // MLS 1.0 private message header, then a body unique to this message.
  const body = new TextEncoder().encode(id)
  const bytes = new Uint8Array([0x00, 0x01, 0x00, 0x02, ...body])
  fake.plaintextByCt.set(ctKey(bytes), JSON.stringify({ v: 1, text }))
  let bin = ""
  for (const b of bytes) bin += String.fromCharCode(b)
  return {
    id,
    channelId: "ch-1",
    senderId: "user-friend",
    ciphertext: btoa(bin),
    timestamp: new Date(ts).toISOString(),
  }
}

interface FakeWs {
  send: ReturnType<typeof vi.fn>
  subscribeChannel: ReturnType<typeof vi.fn>
  unsubscribeChannel: ReturnType<typeof vi.fn>
  on: (event: string, h: (d: unknown) => void) => void
  off: (event: string, h: (d: unknown) => void) => void
  isConnected: () => boolean
  emit: (event: string, payload: unknown) => Promise<void>
}

function makeWs(): FakeWs {
  const handlers = new Map<string, Set<(d: unknown) => unknown>>()
  return {
    send: vi.fn(),
    subscribeChannel: vi.fn(),
    unsubscribeChannel: vi.fn(),
    on(event, h) {
      if (!handlers.has(event)) handlers.set(event, new Set())
      handlers.get(event)!.add(h)
    },
    off(event, h) {
      handlers.get(event)?.delete(h)
    },
    isConnected: () => true,
    async emit(event, payload) {
      await Promise.all([...(handlers.get(event) ?? [])].map((h) => h(payload)))
    },
  }
}

function opts(ws: FakeWs, overrides: Record<string, unknown> = {}) {
  return {
    channelId: "ch-1",
    serverId: "srv-1",
    currentUserId: "user-self",
    getToken: () => "token",
    getStore: () => Promise.resolve(null),
    wsClient: ws as unknown as Parameters<typeof useChannelMessages>[0]["wsClient"],
    baseUrl: "",
    ...overrides,
  }
}

function texts(messages: ChatMessage[]): Array<string | null> {
  return messages.map((m) => (m.decryptionFailed ? null : m.envelope?.text ?? null))
}

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

beforeEach(() => {
  vi.clearAllMocks()
  fake.cache.clear()
  fake.used.clear()
  fake.plaintextByCt.clear()
  fake.unreadable.clear()
  fake.hold = null
  mockGetChannelMessages.mockReset()
})

describe("useChannelMessages: one decrypt per message", () => {
  it("a first open under React.StrictMode (the dev server) draws the friend's line, not the placeholder", async () => {
    const rows = [makeRow("First line from Jules"), makeRow("Second line")]
    // The API answers newest first.
    mockGetChannelMessages.mockResolvedValue([...rows].reverse())
    const ws = makeWs()
    const { result } = renderHook(() => useChannelMessages(opts(ws)), {
      wrapper: React.StrictMode,
    })
    await waitFor(() => expect(result.current.isInitialLoading).toBe(false))
    await waitFor(() =>
      expect(texts(result.current.messages)).toEqual(["First line from Jules", "Second line"])
    )
    // StrictMode runs the history effect twice in development; the group
    // still sees each ciphertext once.
    expect(decryptFromChannel).toHaveBeenCalledTimes(2)
    expect(channelDecryptsInFlight()).toBe(0)
  })

  it("two loads of the same history at once both end with the plaintext; decrypt runs once per message", async () => {
    const rows = [makeRow("a"), makeRow("b"), makeRow("c"), makeRow("d"), makeRow("e"), makeRow("f")]
    mockGetChannelMessages.mockResolvedValue([...rows].reverse())
    const ws = makeWs()
    const one = renderHook(() => useChannelMessages(opts(ws)))
    const two = renderHook(() => useChannelMessages(opts(ws)))
    await waitFor(() => expect(one.result.current.isInitialLoading).toBe(false))
    await waitFor(() => expect(two.result.current.isInitialLoading).toBe(false))
    expect(texts(one.result.current.messages)).toEqual(["a", "b", "c", "d", "e", "f"])
    expect(texts(two.result.current.messages)).toEqual(["a", "b", "c", "d", "e", "f"])
    expect(mockGetChannelMessages).toHaveBeenCalledTimes(2)
    expect(decryptFromChannel).toHaveBeenCalledTimes(rows.length)
    expect(channelDecryptsInFlight()).toBe(0)
  })

  it("a live arrival while the history load of the same message runs: one decrypt, one row, the plaintext", async () => {
    const row = makeRow("Line sent while the room opened")
    const fetch = deferred<unknown[]>()
    mockGetChannelMessages.mockReturnValue(fetch.promise)
    const hold = deferred<void>()
    fake.hold = hold.promise
    const ws = makeWs()
    const { result } = renderHook(() => useChannelMessages(opts(ws)))

    // The line arrives over the socket before the history answer lands.
    let live!: Promise<void>
    act(() => {
      live = ws.emit("message.new", {
        channel_id: "ch-1",
        id: row.id,
        ciphertext: row.ciphertext,
        sender_id: row.senderId,
        sender_device_id: "device-friend",
        timestamp: row.timestamp,
      })
    })
    // The history answer lands while that decrypt is still under way.
    await act(async () => {
      fetch.resolve([row])
      await Promise.resolve()
    })
    expect(channelDecryptsInFlight()).toBe(1)
    await act(async () => {
      fake.hold = null
      hold.resolve()
      await live
    })
    await waitFor(() => expect(result.current.isInitialLoading).toBe(false))
    expect(texts(result.current.messages)).toEqual(["Line sent while the room opened"])
    expect(decryptFromChannel).toHaveBeenCalledTimes(1)
    expect(channelDecryptsInFlight()).toBe(0)
  })

  it("a live line that the history answer does not hold is kept when the history lands", async () => {
    const old = makeRow("Old line")
    const fresh = makeRow("Fresh live line")
    const fetch = deferred<unknown[]>()
    mockGetChannelMessages.mockReturnValue(fetch.promise)
    const ws = makeWs()
    const { result } = renderHook(() => useChannelMessages(opts(ws)))
    await act(async () => {
      await ws.emit("message.new", {
        channel_id: "ch-1",
        id: fresh.id,
        ciphertext: fresh.ciphertext,
        sender_id: fresh.senderId,
        sender_device_id: "device-friend",
        timestamp: fresh.timestamp,
      })
    })
    await act(async () => {
      fetch.resolve([old])
    })
    await waitFor(() => expect(result.current.isInitialLoading).toBe(false))
    expect(texts(result.current.messages)).toEqual(["Old line", "Fresh live line"])
    expect(decryptFromChannel).toHaveBeenCalledTimes(2)
  })

  it("a genuine failure still shows the placeholder, leaves nothing in flight, and a later open can try again", async () => {
    const row = makeRow("Sent before the join")
    const k = ctKey(Uint8Array.from(atob(row.ciphertext), (c) => c.charCodeAt(0)))
    fake.unreadable.add(k)
    mockGetChannelMessages.mockResolvedValue([row])
    const ws = makeWs()
    const first = renderHook(() => useChannelMessages(opts(ws)))
    await waitFor(() => expect(first.result.current.isInitialLoading).toBe(false))
    expect(texts(first.result.current.messages)).toEqual([null])
    expect(first.result.current.messages[0].decryptionFailed).toBe(true)
    expect(fake.cache.has(row.id)).toBe(false)
    expect(channelDecryptsInFlight()).toBe(0)
    first.unmount()

    // Later the group can read it (for example after a catch-up): a new
    // open tries again instead of reusing the old failure.
    fake.unreadable.delete(k)
    const second = renderHook(() => useChannelMessages(opts(ws)))
    await waitFor(() => expect(second.result.current.isInitialLoading).toBe(false))
    expect(texts(second.result.current.messages)).toEqual(["Sent before the join"])
    expect(decryptFromChannel).toHaveBeenCalledTimes(2)
    expect(channelDecryptsInFlight()).toBe(0)
  })

  it("never hands one channel's or Space's decrypt to another with the same message id", async () => {
    const row = makeRow("Channel one", "same-id")
    // Same id, own ciphertext, in another Space's channel.
    const otherRow = makeRow("Channel two", "same-id-elsewhere")
    const other = { ...otherRow, id: "same-id", channelId: "ch-2" }
    mockGetChannelMessages.mockImplementation(
      async (_t: string, _s: string, channelId: string) => (channelId === "ch-1" ? [row] : [other])
    )
    const hold = deferred<void>()
    fake.hold = hold.promise
    const ws = makeWs()
    const a = renderHook(() => useChannelMessages(opts(ws)))
    const b = renderHook(() =>
      useChannelMessages(opts(ws, { channelId: "ch-2", serverId: "srv-2" }))
    )
    // Both decrypts are under way at once, each in its own flight.
    await waitFor(() => expect(channelDecryptsInFlight()).toBe(2))
    await act(async () => {
      hold.resolve()
    })
    await waitFor(() => expect(a.result.current.isInitialLoading).toBe(false))
    await waitFor(() => expect(b.result.current.isInitialLoading).toBe(false))
    expect(texts(a.result.current.messages)).toEqual(["Channel one"])
    expect(texts(b.result.current.messages)).toEqual(["Channel two"])
    expect(decryptFromChannel).toHaveBeenCalledTimes(2)
    expect(channelDecryptsInFlight()).toBe(0)
  })
})

describe("mergeHistoryPage", () => {
  const drawn: ChatMessage = {
    id: "x",
    sender: "u",
    envelope: { v: 1, text: "hello" },
    decryptionFailed: false,
    timestamp: 1,
  }
  const failed: ChatMessage = { ...drawn, envelope: null, decryptionFailed: true }

  it("never replaces a drawn plaintext with a failure placeholder for the same message", () => {
    expect(mergeHistoryPage([drawn], [failed], new Set())).toEqual([drawn])
  })

  it("takes a newly read plaintext over an earlier placeholder", () => {
    expect(mergeHistoryPage([failed], [drawn], new Set())).toEqual([drawn])
  })

  it("keeps a live row the page lacks only when it arrived during this load", () => {
    const live: ChatMessage = { ...drawn, id: "live", timestamp: 2 }
    const stale: ChatMessage = { ...drawn, id: "other-channel", timestamp: 3 }
    expect(mergeHistoryPage([stale, live], [drawn], new Set(["live"]))).toEqual([drawn, live])
  })
})
