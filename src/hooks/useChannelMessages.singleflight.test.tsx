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
const encryptForChannel = vi.fn(async () => ({ ciphertext: new Uint8Array([0, 1, 0, 2, 9]) }))
vi.mock("./useMLS", () => ({
  useMLS: () => ({
    encryptForChannel,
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

describe("useChannelMessages: every path goes through the gate", () => {
  it("load older shares a decrypt that another load of the same message has under way", async () => {
    const old = makeRow("Old line")
    // A full first page, so load older is allowed.
    const page = Array.from({ length: 50 }, (_, i) => makeRow(`Recent ${i}`))
    mockGetChannelMessages.mockResolvedValue([...page].reverse())
    const ws = makeWs()
    const one = renderHook(() => useChannelMessages(opts(ws)))
    await waitFor(() => expect(one.result.current.isInitialLoading).toBe(false))
    expect(one.result.current.hasMoreOlder).toBe(true)
    expect(decryptFromChannel).toHaveBeenCalledTimes(50)

    // A second view opens the same room; its decrypt of the old line is held.
    const hold = deferred<void>()
    fake.hold = hold.promise
    mockGetChannelMessages.mockResolvedValue([old])
    const two = renderHook(() => useChannelMessages(opts(ws)))
    await waitFor(() => expect(channelDecryptsInFlight()).toBe(1))

    // The first view loads older lines meanwhile and reaches the same one.
    let older!: Promise<void>
    act(() => {
      older = one.result.current.loadOlder()
    })
    await act(async () => {
      fake.hold = null
      hold.resolve()
      await older
    })
    await waitFor(() => expect(two.result.current.isInitialLoading).toBe(false))
    expect(texts(one.result.current.messages)[0]).toBe("Old line")
    expect(one.result.current.messages).toHaveLength(51)
    expect(texts(two.result.current.messages)).toEqual(["Old line"])
    expect(decryptFromChannel).toHaveBeenCalledTimes(51)
    expect(channelDecryptsInFlight()).toBe(0)
  })

  it("reconnect catch-up shares a decrypt that another load of the same message has under way", async () => {
    const first = makeRow("Before the drop")
    const missed = makeRow("Sent while offline")
    mockGetChannelMessages.mockResolvedValue([first])
    const ws = makeWs()
    const one = renderHook(() => useChannelMessages(opts(ws)))
    await waitFor(() => expect(one.result.current.isInitialLoading).toBe(false))

    const hold = deferred<void>()
    fake.hold = hold.promise
    mockGetChannelMessages.mockResolvedValue([missed])
    const two = renderHook(() => useChannelMessages(opts(ws)))
    await waitFor(() => expect(channelDecryptsInFlight()).toBe(1))

    let catchup!: Promise<void>
    act(() => {
      catchup = ws.emit("reconnected", {})
    })
    await act(async () => {
      fake.hold = null
      hold.resolve()
      await catchup
    })
    await waitFor(() => expect(two.result.current.isInitialLoading).toBe(false))
    await waitFor(() =>
      expect(texts(one.result.current.messages)).toEqual(["Before the drop", "Sent while offline"])
    )
    expect(texts(two.result.current.messages)).toEqual(["Sent while offline"])
    expect(decryptFromChannel).toHaveBeenCalledTimes(2)
    expect(channelDecryptsInFlight()).toBe(0)
  })

  it("a switch from A to B and back to A in the middle of a load decrypts each line once", async () => {
    const a = makeRow("Line in A")
    const b = { ...makeRow("Line in B"), channelId: "ch-2" }
    mockGetChannelMessages.mockImplementation(
      async (_t: string, _s: string, channelId: string) => (channelId === "ch-1" ? [a] : [b])
    )
    const hold = deferred<void>()
    fake.hold = hold.promise
    const ws = makeWs()
    const { result, rerender } = renderHook(
      ({ channelId }: { channelId: string }) => useChannelMessages(opts(ws, { channelId })),
      { initialProps: { channelId: "ch-1" } }
    )
    await waitFor(() => expect(channelDecryptsInFlight()).toBe(1))
    rerender({ channelId: "ch-2" })
    await waitFor(() => expect(channelDecryptsInFlight()).toBe(2))
    rerender({ channelId: "ch-1" })
    await waitFor(() => expect(mockGetChannelMessages).toHaveBeenCalledTimes(3))
    await act(async () => {
      fake.hold = null
      hold.resolve()
    })
    await waitFor(() => expect(result.current.isInitialLoading).toBe(false))
    expect(texts(result.current.messages)).toEqual(["Line in A"])
    expect(decryptFromChannel).toHaveBeenCalledTimes(2)
    expect(channelDecryptsInFlight()).toBe(0)
  })
})

describe("useChannelMessages: rows the history page does not own", () => {
  it("keeps this device's own send made during the first load, and the ack then confirms it", async () => {
    const old = { ...makeRow("Old line"), channelId: "ch-send-1" }
    const fetch = deferred<unknown[]>()
    mockGetChannelMessages.mockReturnValue(fetch.promise)
    const ws = makeWs()
    const { result } = renderHook(() =>
      useChannelMessages(opts(ws, { channelId: "ch-send-1" }))
    )
    await act(async () => {
      await result.current.send({ v: 1, text: "Mine" })
    })
    const tempId = result.current.messages.find((m) => m.pending)?.id
    expect(tempId).toMatch(/^temp-/)
    await act(async () => {
      fetch.resolve([old])
    })
    await waitFor(() => expect(result.current.isInitialLoading).toBe(false))
    expect(texts(result.current.messages)).toEqual(["Old line", "Mine"])
    expect(result.current.messages[1].id).toBe(tempId)

    await act(async () => {
      await ws.emit("message.send.ack", {
        channel_id: "ch-send-1",
        local_id: tempId,
        id: "real-1",
        timestamp: new Date().toISOString(),
      })
    })
    expect(result.current.messages.map((m) => m.id)).toEqual([old.id, "real-1"])
    expect(result.current.messages[1].pending).toBe(false)
  })

  it("an ack that lands after the page already holds the stored line leaves one row", async () => {
    const fetch = deferred<unknown[]>()
    mockGetChannelMessages.mockReturnValue(fetch.promise)
    const ws = makeWs()
    const { result } = renderHook(() =>
      useChannelMessages(opts(ws, { channelId: "ch-send-2" }))
    )
    await act(async () => {
      await result.current.send({ v: 1, text: "Mine again" })
    })
    const tempId = result.current.messages.find((m) => m.pending)?.id
    // The stored copy of that send, as the server returns it (read from this
    // device's pending send, so no group decrypt).
    const stored = {
      ...makeRow("unused"),
      id: "real-2",
      channelId: "ch-send-2",
      senderId: "user-self",
      timestamp: new Date().toISOString(),
    }
    await act(async () => {
      fetch.resolve([stored])
    })
    await waitFor(() => expect(result.current.isInitialLoading).toBe(false))
    await act(async () => {
      await ws.emit("message.send.ack", {
        channel_id: "ch-send-2",
        local_id: tempId,
        id: "real-2",
        timestamp: stored.timestamp,
      })
    })
    expect(result.current.messages.map((m) => m.id)).toEqual(["real-2"])
    expect(texts(result.current.messages)).toEqual(["Mine again"])
    expect(decryptFromChannel).not.toHaveBeenCalled()
  })

  it("a change of signed-in user never keeps the earlier user's drawn line", async () => {
    const row = makeRow("For the first user only")
    mockGetChannelMessages.mockResolvedValue([row])
    const ws = makeWs()
    const { result, rerender } = renderHook(
      ({ user }: { user: string }) => useChannelMessages(opts(ws, { currentUserId: user })),
      { initialProps: { user: "user-self" } }
    )
    await waitFor(() => expect(texts(result.current.messages)).toEqual(["For the first user only"]))

    // The second user's store has no copy and cannot read the line.
    fake.cache.clear()
    fake.unreadable.add(ctKey(Uint8Array.from(atob(row.ciphertext), (c) => c.charCodeAt(0))))
    rerender({ user: "user-other" })
    await waitFor(() => expect(decryptFromChannel).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.isInitialLoading).toBe(false))
    expect(texts(result.current.messages)).toEqual([null])
  })
})

describe("useChannelMessages: live lines and the plaintext cache", () => {
  function liveOf(row: ReturnType<typeof makeRow>) {
    return {
      channel_id: "ch-1",
      id: row.id,
      ciphertext: row.ciphertext,
      sender_id: row.senderId,
      sender_device_id: "device-friend",
      timestamp: row.timestamp,
    }
  }

  it("a live line goes to the group without a cache read first", async () => {
    mockGetChannelMessages.mockResolvedValue([])
    const ws = makeWs()
    const { result } = renderHook(() => useChannelMessages(opts(ws)))
    await waitFor(() => expect(result.current.isInitialLoading).toBe(false))
    const row = makeRow("Live")
    await act(async () => {
      await ws.emit("message.new", liveOf(row))
    })
    expect(texts(result.current.messages)).toEqual(["Live"])
    expect(getCachedMessage).not.toHaveBeenCalled()
    expect(decryptFromChannel).toHaveBeenCalledTimes(1)
  })

  it("a line whose key another reader on this device used first is drawn from the cache", async () => {
    mockGetChannelMessages.mockResolvedValue([])
    const ws = makeWs()
    const { result } = renderHook(() => useChannelMessages(opts(ws)))
    await waitFor(() => expect(result.current.isInitialLoading).toBe(false))
    const row = makeRow("Read by the link export first")
    // The other reader used the key and wrote the cache.
    fake.used.add(ctKey(Uint8Array.from(atob(row.ciphertext), (c) => c.charCodeAt(0))))
    fake.cache.set(row.id, {
      content: JSON.stringify({ v: 1, text: "Read by the link export first" }),
      senderId: row.senderId,
      timestamp: Date.parse(row.timestamp),
    })
    await act(async () => {
      await ws.emit("message.new", liveOf(row))
    })
    expect(texts(result.current.messages)).toEqual(["Read by the link export first"])
    expect(decryptFromChannel).toHaveBeenCalledTimes(1)
    expect(getCachedMessage).toHaveBeenCalledTimes(1)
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

  it("keeps this device's pending send made during the load", () => {
    const mine: ChatMessage = { ...drawn, id: "temp-1", timestamp: 2, pending: true }
    const earlierSend: ChatMessage = { ...drawn, id: "temp-0", timestamp: 3, failed: true }
    expect(mergeHistoryPage([earlierSend, mine], [drawn], new Set(["temp-1"]))).toEqual([
      drawn,
      mine,
    ])
  })
})
