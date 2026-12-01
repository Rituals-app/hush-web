/**
 * MLS message subscription + send/receive hook for a single channel.
 *
 * Owns the data plane that the legacy `Chat.jsx` component used to mix
 * with its render logic: history paging, optimistic outbox, decrypt, MLS
 * realtime subscription, mark_read acknowledgements, reconnect catch-up,
 * and retry of failed sends.
 *
 * Plaintext is now the v1 envelope (`MessageEnvelopeV1`) instead of a raw
 * UTF-8 string: every send goes `envelope -> JSON -> bytes -> MLS encrypt`
 * and every receive goes `MLS decrypt → bytes → JSON → envelope`. Legacy
 * cache rows that pre-date the cutover decode-failure into a synthetic
 * `{ v: 1, text: <stored string> }` so the chat surface still renders
 * them as plain text.
 *
 * The hook is render-agnostic: it returns the message list and a small
 * imperative API. The chat shell composes this with `MessageContent`
 * (Streamdown markdown render) and `MessageComposer` (Novel editor).
 */
import * as React from "react"

import * as api from "@/lib/api"
import { getDeviceId } from "@/hooks/useAuth"
import { useMLS } from "@/hooks/useMLS"
import { reportSpaceChannelGroup } from "@/lib/ritualsSpaceJoin"
import {
  MAX_ENVELOPE_BYTES,
  decodeEnvelopeV1FromString,
  encodeEnvelopeV1,
  envelopeFromText,
  type MessageEnvelopeV1,
} from "@/lib/messageEnvelope"

const CHANNEL_MESSAGES_PAGE_LIMIT = 50
const PENDING_SEND_TTL = 60_000

// OpenMLS serializes an `MlsMessageOut` as:
//   ProtocolVersion version (u16, MLS 1.0 = 0x0001)
//   WireFormat wire_format (u16, PrivateMessage = 0x0002)
// Chat application data MUST only ride on MLS private messages; public
// messages, KeyPackages, GroupInfo, Welcome, and proposal/commit frames
// must never be fed to the chat decrypt path because they carry signalling
// that the message decoder cannot safely turn into application plaintext.
const MLS10_PROTOCOL_VERSION = 0x0001
const MLS_PRIVATE_MESSAGE_WIRE_TYPE = 0x0002

/**
 * Guard incoming MLS ciphertext bytes for the chat decrypt path. Returns
 * true only when the bytes are an MLS 1.0 private message. Anything else
 * (too short, non-array, unsupported protocol version, or a non-private
 * wire format) is rejected upstream of MLS decrypt so the chat path never
 * tries to decode signalling frames as plaintext.
 */
function isMLSPrivateMessage(bytes: unknown): bytes is Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return false
  const version = (bytes[0] << 8) | bytes[1]
  const wireFormat = (bytes[2] << 8) | bytes[3]
  return (
    version === MLS10_PROTOCOL_VERSION &&
    wireFormat === MLS_PRIVATE_MESSAGE_WIRE_TYPE
  )
}

/**
 * One row in the channel message list. `envelope` is `null` only when
 * decryption failed; the chat surface renders the recovery placeholder
 * in that case. Otherwise the envelope is a fully validated v1 shape and
 * its `text` field is safe to feed into the markdown renderer.
 */
export interface ChatMessage {
  id: string
  sender: string
  envelope: MessageEnvelopeV1 | null
  decryptionFailed: boolean
  timestamp: number
  pending?: boolean
  failed?: boolean
}

interface PendingSendEntry {
  envelope: MessageEnvelopeV1
  senderId: string
  timestamp: number
}

interface MarkReadOptions {
  enabled: boolean
  onMarkRead?: ((channelId: string) => void) | null
}

export interface UseChannelMessagesOptions {
  channelId: string | null
  serverId: string | null
  currentUserId: string
  getToken: () => string | null
  getStore: () => Promise<unknown> | unknown
  getHistoryStore?: () => Promise<unknown> | unknown
  wsClient: WsClient | null
  baseUrl?: string
  markRead?: MarkReadOptions
  onNewMessage?: () => void
}

export interface UseChannelMessagesResult {
  messages: ChatMessage[]
  isInitialLoading: boolean
  isChannelTransitioning: boolean
  hasMoreOlder: boolean
  loadMoreLoading: boolean
  isSending: boolean
  loadOlder: () => Promise<void>
  send: (envelope: MessageEnvelopeV1) => Promise<{ id: string }>
  retry: (localId: string) => Promise<void>
  /** Surface raw scroll restore data so the renderer can preserve scrollTop after prepend. */
  consumeScrollRestore: () => { oldScrollHeight: number; oldScrollTop: number } | null
  recordScrollState: (el: HTMLElement | null) => void
}

interface WsClient {
  send: (type: string, payload: Record<string, unknown>) => void
  // Refcounted channel subscription. The active chat subscribes here
  // for `message.new` / `message.send.ack` delivery; a sibling owner
  // (the global text-channel MLS sync hook) subscribes the same
  // channel for MLS control frames. The transport layer consolidates
  // both into a single wire frame and only emits `unsubscribe` when
  // every owner has dropped the channel.
  subscribeChannel: (channelId: string) => void
  unsubscribeChannel: (channelId: string) => void
  on: (event: string, handler: (data: WsMessage) => void) => void
  off: (event: string, handler: (data: WsMessage) => void) => void
  isConnected: () => boolean
}

interface WsMessage {
  channel_id?: string
  id?: string
  ciphertext?: string
  sender_id?: string
  sender_device_id?: string
  timestamp?: string
  code?: string
  // message.send.ack fields
  local_id?: string
  message_id?: string
}

interface DecryptDeps {
  decryptFromChannel: (bytes: Uint8Array) => Promise<string>
  getCachedMessage?: (id: string) => Promise<CachedMessage | null>
  setCachedMessage?: (id: string, payload: CachedMessage) => Promise<void> | void
}

interface CachedMessage {
  content: string
  senderId: string
  timestamp: number
}

interface ApiMessageRow {
  id: string
  channelId: string
  senderId: string
  ciphertext: string
  timestamp: string | number
}

/**
 * Pending-send registry kept at module scope so plaintext envelopes
 * survive component remount. The user can navigate away and back to a
 * channel before the self-echo arrives; without this the optimistic
 * row would render as decryption-failed because the local plaintext is
 * gone.
 */
const _pendingSends = new Map<string, PendingSendEntry[]>()

function rememberPendingSend(channelId: string, entry: PendingSendEntry): void {
  const list = _pendingSends.get(channelId) ?? []
  list.push(entry)
  _pendingSends.set(channelId, list)
}

function consumePendingSend(
  channelId: string,
  senderId: string,
  serverTimestamp: number
): MessageEnvelopeV1 | null {
  const list = _pendingSends.get(channelId)
  if (!list?.length) return null
  const now = Date.now()
  const fresh = list.filter((p) => now - p.timestamp < PENDING_SEND_TTL)
  if (!fresh.length) {
    _pendingSends.delete(channelId)
    return null
  }
  _pendingSends.set(channelId, fresh)
  const idx = fresh.findIndex(
    (p) => p.senderId === senderId && Math.abs(p.timestamp - serverTimestamp) < 10_000
  )
  if (idx < 0) return null
  const [match] = fresh.splice(idx, 1)
  if (!fresh.length) _pendingSends.delete(channelId)
  return match.envelope
}

function base64ToUint8Array(base64: string): Uint8Array {
  const bin = atob(base64)
  const arr = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
  return arr
}

function uint8ArrayToBase64(u8: Uint8Array): string {
  let bin = ""
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i])
  return btoa(bin)
}

async function cacheLocalEnvelope(
  deps: DecryptDeps,
  messageId: string,
  entry: PendingSendEntry
): Promise<void> {
  await deps.setCachedMessage?.(messageId, {
    content: JSON.stringify(entry.envelope),
    senderId: entry.senderId,
    timestamp: entry.timestamp,
  })
}

/**
 * Decode a UTF-8 plaintext into a v1 envelope. Wire receives MUST be
 * strict v1, but the local transcript cache from before the cutover
 * stores bare strings, so we fall back to wrapping legacy plaintext as
 * `{ v: 1, text }` only on `cacheLegacyFallback === true`.
 */
function decodePlaintext(
  plaintext: string,
  cacheLegacyFallback: boolean
): MessageEnvelopeV1 | null {
  const result = decodeEnvelopeV1FromString(plaintext)
  if (result.ok) return result.envelope
  if (cacheLegacyFallback) return envelopeFromText(plaintext)
  return null
}

/**
 * Merge catch-up messages into the existing list. Exported for tests (HUSHHQ-115).
 *
 * Sorts a copy of `appended` first to normalise any within-batch disorder, then
 * uses a fast-path concat when the batch is entirely newer than `prev`. Falls
 * back to a full merged sort for the rare out-of-order scenario. Does not mutate
 * either input array.
 */
export function mergeCatchupMessages(
  prev: ChatMessage[],
  appended: ChatMessage[]
): ChatMessage[] {
  const sorted = [...appended].sort((a, b) => a.timestamp - b.timestamp)
  if (
    prev.length === 0 ||
    sorted[0].timestamp >= prev[prev.length - 1].timestamp
  ) {
    return [...prev, ...sorted]
  }
  const merged = [...prev, ...sorted]
  merged.sort((a, b) => a.timestamp - b.timestamp)
  return merged
}

/**
 * Rituals fork (train 27): merge one history page into the list. Exported
 * for tests.
 *
 * - The page is the order of record. A row of the page that failed to
 *   decrypt never replaces a drawn plaintext already in the list for the same
 *   message id (the earlier read wins); a page row that reads now replaces an
 *   earlier placeholder.
 * - A row in the list that the page lacks is kept only when its id is in
 *   `arrivedDuringLoad` (a live line or an ack that landed while this page
 *   loaded, after the server answered, or this device's own send made during
 *   the load, by its temp id). Everything else in `prev` belongs to
 *   an earlier open and is dropped, as before.
 */
export function mergeHistoryPage(
  prev: ChatMessage[],
  page: ChatMessage[],
  arrivedDuringLoad: ReadonlySet<string>
): ChatMessage[] {
  const prevById = new Map<string, ChatMessage>()
  for (const m of prev) prevById.set(m.id, m)
  const pageIds = new Set<string>()
  const merged = page.map((m) => {
    pageIds.add(m.id)
    const earlier = prevById.get(m.id)
    if (m.decryptionFailed && earlier && !earlier.decryptionFailed && earlier.envelope) {
      return earlier
    }
    return m
  })
  const live = prev.filter(
    (m) => !pageIds.has(m.id) && arrivedDuringLoad.has(m.id)
  )
  return live.length > 0 ? mergeCatchupMessages(merged, live) : merged
}

/**
 * Rituals fork (train 27): single-flight decrypt.
 *
 * An MLS message key can be used once: a second `processMessage` of the same
 * ciphertext fails with `SecretTreeError(SecretReuseError)`. Every path that
 * turns a channel message into a row (history load, live arrival, load older,
 * reconnect catch-up, a second instance of this hook) goes through this gate.
 * A caller that finds a decrypt of the same message under way awaits that one
 * and gets the same row. The entry is removed when it settles, after the
 * plaintext cache write inside `decryptMessageRow`, so a later caller finds
 * the cache (or, after a genuine failure, may try again).
 *
 * The key holds the instance, the signed-in user, the Space and the channel
 * as well as the message id, so no other channel or Space can read a result.
 */
const _decryptFlights = new Map<string, Promise<ChatMessage>>()

interface DecryptScope {
  baseUrl: string
  userId: string
  serverId: string
  channelId: string
}

/** Decrypts under way right now. Exported for tests. */
export function channelDecryptsInFlight(): number {
  return _decryptFlights.size
}

function decryptMessageRowOnce(
  scope: DecryptScope,
  row: ApiMessageRow,
  deps: DecryptDeps,
  options: DecryptRowOptions = {}
): Promise<ChatMessage> {
  const key = JSON.stringify([
    scope.baseUrl,
    scope.userId,
    scope.serverId,
    scope.channelId,
    row.id,
  ])
  const running = _decryptFlights.get(key)
  if (running) return running
  const flight: Promise<ChatMessage> = decryptMessageRow(
    row,
    scope.userId,
    deps,
    options
  ).finally(() => {
    if (_decryptFlights.get(key) === flight) _decryptFlights.delete(key)
  })
  _decryptFlights.set(key, flight)
  return flight
}

interface DecryptRowOptions {
  /** History rows carry no device id, so an own row may be this device's
   *  pending send. A live arrival knows its device (own echoes are handled
   *  before), so it never takes a pending send. Default true. */
  matchPendingSend?: boolean
  /** Look in the plaintext cache before decrypting. A live arrival passes
   *  false, so it reaches the channel's MLS mutex in arrival order, as it
   *  did before train 27; it still looks in the cache after a failed
   *  decrypt. Default true. */
  cacheFirst?: boolean
}

function rowFromCache(row: ApiMessageRow, cached: CachedMessage): ChatMessage {
  return {
    id: row.id,
    sender: cached.senderId ?? row.senderId,
    envelope: decodePlaintext(cached.content, true),
    decryptionFailed: false,
    timestamp: cached.timestamp,
  }
}

async function decryptMessageRow(
  row: ApiMessageRow,
  currentUserId: string,
  deps: DecryptDeps,
  options: DecryptRowOptions = {}
): Promise<ChatMessage> {
  const matchPendingSend = options.matchPendingSend ?? true
  const cacheFirst = options.cacheFirst ?? true
  const ts =
    typeof row.timestamp === "number"
      ? row.timestamp
      : new Date(row.timestamp).getTime()

  if (cacheFirst) {
    const cached = await deps.getCachedMessage?.(row.id)
    if (cached) return rowFromCache(row, cached)
  }

  if (matchPendingSend && row.senderId === currentUserId) {
    const pending = consumePendingSend(row.channelId, row.senderId, ts)
    if (pending !== null) {
      await cacheLocalEnvelope(deps, row.id, {
        envelope: pending,
        senderId: row.senderId,
        timestamp: ts,
      })
      return {
        id: row.id,
        sender: row.senderId,
        envelope: pending,
        decryptionFailed: false,
        timestamp: ts,
      }
    }
  }

  try {
    const ct = base64ToUint8Array(row.ciphertext)
    if (!isMLSPrivateMessage(ct)) {
      // Server stored bytes that are not an MLS private message. Treat
      // exactly like a decrypt failure: surface the recovery placeholder,
      // do not call the MLS decoder, do not write anything to the cache.
      console.warn(
        "[useChannelMessages] rejecting non-private MLS wire message",
        row.id,
        "from",
        row.senderId
      )
      return {
        id: row.id,
        sender: row.senderId,
        envelope: null,
        decryptionFailed: true,
        timestamp: ts,
      }
    }
    const plaintext = await deps.decryptFromChannel(ct)
    // Strict v1 cutover on the wire: anything else is a corrupt
    // payload and renders the recovery placeholder.
    const envelope = decodePlaintext(plaintext, false)
    if (envelope !== null) {
      await deps.setCachedMessage?.(row.id, {
        content: plaintext,
        senderId: row.senderId,
        timestamp: ts,
      })
    }
    return {
      id: row.id,
      sender: row.senderId,
      envelope,
      decryptionFailed: envelope === null,
      timestamp: ts,
    }
  } catch (err) {
    // Rituals fork (train 27): a message key can be used once. When another
    // reader on this device (a second tab, or the device-link export) used
    // it first, that reader wrote the plaintext cache, so look there before
    // drawing the placeholder.
    const cached = await deps.getCachedMessage?.(row.id)
    if (cached) return rowFromCache(row, cached)
    console.warn(
      "[useChannelMessages] decrypt failed",
      row.id,
      "from",
      row.senderId,
      err
    )
    return {
      id: row.id,
      sender: row.senderId,
      envelope: null,
      decryptionFailed: true,
      timestamp: ts,
    }
  }
}

async function encryptAndSendEnvelope(
  wsClient: WsClient | null,
  channelId: string,
  envelope: MessageEnvelopeV1,
  encryptForChannel: (plaintext: string) => Promise<{ ciphertext: Uint8Array }>,
  localId: string
): Promise<void> {
  if (!wsClient?.isConnected?.()) {
    throw new Error("Connection lost. Reconnect and retry.")
  }
  const bytes = encodeEnvelopeV1(envelope)
  if (bytes.byteLength > MAX_ENVELOPE_BYTES) {
    throw new Error(
      `Envelope too large: ${bytes.byteLength}/${MAX_ENVELOPE_BYTES} bytes`
    )
  }
  const plaintext = new TextDecoder("utf-8").decode(bytes)
  const { ciphertext } = await encryptForChannel(plaintext)
  if (!wsClient?.isConnected?.()) {
    throw new Error("Connection lost. Reconnect and retry.")
  }
  wsClient.send("message.send", {
    channel_id: channelId,
    ciphertext: uint8ArrayToBase64(ciphertext),
    local_id: localId,
  })
}

export function useChannelMessages(
  opts: UseChannelMessagesOptions
): UseChannelMessagesResult {
  const {
    channelId,
    serverId,
    currentUserId,
    getToken,
    getStore,
    getHistoryStore,
    wsClient,
    baseUrl = "",
    markRead,
    onNewMessage,
  } = opts

  const [messages, setMessages] = React.useState<ChatMessage[]>([])
  const [isSending, setIsSending] = React.useState(false)
  const [loadMoreLoading, setLoadMoreLoading] = React.useState(false)
  const [hasMoreOlder, setHasMoreOlder] = React.useState(true)
  const [isInitialLoading, setIsInitialLoading] = React.useState(true)

  const knownMessageIdsRef = React.useRef<Set<string>>(new Set())
  const loadedChannelRef = React.useRef<string | null>(channelId)
  const loadedUserRef = React.useRef<string>(currentUserId)
  const lastAckedIdRef = React.useRef<string | null>(null)
  const latestBackendTsRef = React.useRef<number | null>(null)
  // Per-send watchdog timers keyed by the optimistic row's temp id.
  // The WS layer drops `message.send` silently if the socket flips to
  // disconnected between the isConnected() pre-check and the actual
  // socket.send call, and there is no server ack channel, so a stuck
  // message has no signal to flip pending → failed without this. The
  // echo handler clears the timer when it lands; otherwise the row
  // surfaces as failed + retryable after the timeout.
  const pendingWatchdogsRef = React.useRef<
    Map<string, ReturnType<typeof setTimeout>>
  >(new Map())
  const pendingEnvelopeByLocalIdRef = React.useRef<Map<string, PendingSendEntry>>(
    new Map()
  )
  const scrollRestoreRef = React.useRef<{
    oldScrollHeight: number
    oldScrollTop: number
  } | null>(null)
  const wsClientRef = React.useRef<WsClient | null>(wsClient)
  wsClientRef.current = wsClient
  const markReadEnabledRef = React.useRef<boolean>(markRead?.enabled ?? false)
  const onMarkReadRef = React.useRef(markRead?.onMarkRead ?? null)
  markReadEnabledRef.current = markRead?.enabled ?? false
  onMarkReadRef.current = markRead?.onMarkRead ?? null
  const onNewMessageRef = React.useRef(onNewMessage)
  onNewMessageRef.current = onNewMessage
  const getTokenRef = React.useRef(getToken)
  getTokenRef.current = getToken

  type IdbStoreFactory = () => Promise<IDBDatabase | null>
  const mls = useMLS({
    getStore: (getStore ?? (() => Promise.resolve(null))) as unknown as IdbStoreFactory,
    getHistoryStore: (getHistoryStore ?? (() => Promise.resolve(null))) as unknown as IdbStoreFactory,
    getToken: getToken ?? (() => null),
    channelId: channelId ?? undefined,
    baseUrl,
  }) as {
    ensureChannelGroup?: () => Promise<boolean | void>
    encryptForChannel: (plaintext: string) => Promise<{ ciphertext: Uint8Array }>
    decryptFromChannel: (bytes: Uint8Array) => Promise<string>
    getCachedMessage?: (id: string) => Promise<CachedMessage | null>
    setCachedMessage?: (id: string, payload: CachedMessage) => Promise<void> | void
  }

  // Rituals fork: join this channel's MLS group when it opens (useMLS
  // ensureChannelGroup), so everyone present can read the first message.
  const ensureChannelGroupRef = React.useRef(mls.ensureChannelGroup)
  ensureChannelGroupRef.current = mls.ensureChannelGroup
  // Train 27: an open from Rituals hears the result once (joined or the
  // page's error message), through reportSpaceChannelGroup.
  React.useEffect(() => {
    if (!channelId || !serverId || !currentUserId) return
    const ensure = ensureChannelGroupRef.current
    if (!ensure) return
    void Promise.resolve(ensure())
      .then((ok) => reportSpaceChannelGroup({ serverId, channelId, ok: ok === true }))
      .catch(() => reportSpaceChannelGroup({ serverId, channelId, ok: false }))
  }, [channelId, serverId, currentUserId])

  const decryptDepsRef = React.useRef<DecryptDeps>({
    decryptFromChannel: mls.decryptFromChannel,
    getCachedMessage: mls.getCachedMessage,
    setCachedMessage: mls.setCachedMessage,
  })
  decryptDepsRef.current = {
    decryptFromChannel: mls.decryptFromChannel,
    getCachedMessage: mls.getCachedMessage,
    setCachedMessage: mls.setCachedMessage,
  }
  const encryptForChannelRef = React.useRef(mls.encryptForChannel)
  encryptForChannelRef.current = mls.encryptForChannel

  React.useEffect(() => {
    if (!channelId || !serverId) return
    const token = getTokenRef.current?.()
    if (!token) return

    // This load's set of known ids. The live, ack and catch-up handlers add
    // to it through the ref; the merge below reads it to keep a live line
    // that landed while this page loaded.
    const known = new Set<string>()
    knownMessageIdsRef.current = known
    // Rituals fork (train 27): the history merge keeps an earlier drawn row
    // by message id. Rows drawn for another signed-in user never take part.
    if (loadedUserRef.current !== currentUserId) {
      loadedUserRef.current = currentUserId
      setMessages([])
    }
    scrollRestoreRef.current = null
    lastAckedIdRef.current = null
    latestBackendTsRef.current = null
    const scope: DecryptScope = {
      baseUrl,
      userId: currentUserId,
      serverId,
      channelId,
    }

    // Rituals fork (train 27): a cancelled load (a channel switch, or the
    // first of React.StrictMode's two development runs of this effect) stops
    // at its next step instead of decrypting rows it will throw away. A
    // decrypt it already started finishes in the single-flight gate, and the
    // load that replaced it shares that result.
    let cancelled = false
    const loadHistory = async () => {
      try {
        const list: ApiMessageRow[] = await api.getChannelMessages(
          token,
          serverId,
          channelId,
          { limit: CHANNEL_MESSAGES_PAGE_LIMIT },
          baseUrl
        )
        if (cancelled) return
        // Known before decrypting, so a live copy of a row this page holds
        // is not decrypted a second time by the realtime handler.
        for (const row of list) known.add(row.id)
        const decrypted: ChatMessage[] = []
        for (let i = list.length - 1; i >= 0; i--) {
          const row = list[i]
          decrypted.push(
            await decryptMessageRowOnce(scope, row, decryptDepsRef.current)
          )
          if (cancelled) return
          // Yield every 5 rows so the browser can paint and run input
          // handlers during a long history load. MLS WASM decrypt
          // serialised on the main thread can otherwise lock the UI
          // for hundreds of ms on a fresh channel open. The worker
          // refactor (filed separately) is the proper fix; this just
          // smooths the perceived stall.
          if (i % 5 === 0) {
            await new Promise<void>((r) => setTimeout(r, 0))
            if (cancelled) return
          }
        }
        if (cancelled) return
        loadedChannelRef.current = channelId
        setMessages((prev) => mergeHistoryPage(prev, decrypted, known))
        setHasMoreOlder(list.length >= CHANNEL_MESSAGES_PAGE_LIMIT)
        if (decrypted.length > 0) {
          const newest = decrypted[decrypted.length - 1].timestamp
          if (newest > (latestBackendTsRef.current ?? 0)) {
            latestBackendTsRef.current = newest
          }
        }
        if (markReadEnabledRef.current && wsClientRef.current?.isConnected()) {
          for (let i = decrypted.length - 1; i >= 0; i--) {
            const m = decrypted[i]
            if (m.sender !== currentUserId && m.id && !m.pending) {
              if (lastAckedIdRef.current !== m.id) {
                lastAckedIdRef.current = m.id
                wsClientRef.current.send("message.mark_read", {
                  channel_id: channelId,
                  message_id: m.id,
                })
                onMarkReadRef.current?.(channelId)
              }
              break
            }
          }
        }
      } catch (err) {
        if (cancelled) return
        console.error("[useChannelMessages] history load failed", err)
        loadedChannelRef.current = channelId
        setMessages([])
      } finally {
        if (!cancelled) setIsInitialLoading(false)
      }
    }
    setIsInitialLoading(true)
    loadHistory()
    return () => {
      cancelled = true
    }
  }, [channelId, serverId, currentUserId, baseUrl])

  const loadOlder = React.useCallback(async () => {
    if (
      !channelId ||
      !serverId ||
      loadMoreLoading ||
      !hasMoreOlder ||
      messages.length === 0
    ) {
      return
    }
    const token = getTokenRef.current?.()
    if (!token) return
    const oldestTs = messages[0]?.timestamp
    if (!oldestTs) return

    setLoadMoreLoading(true)
    try {
      const before = new Date(oldestTs).toISOString()
      const list: ApiMessageRow[] = await api.getChannelMessages(
        token,
        serverId,
        channelId,
        { before, limit: CHANNEL_MESSAGES_PAGE_LIMIT },
        baseUrl
      )
      if (list.length === 0) {
        setHasMoreOlder(false)
        return
      }
      if (list.length < CHANNEL_MESSAGES_PAGE_LIMIT) setHasMoreOlder(false)
      const older: ChatMessage[] = []
      for (let i = list.length - 1; i >= 0; i--) {
        const row = list[i]
        if (knownMessageIdsRef.current.has(row.id)) continue
        knownMessageIdsRef.current.add(row.id)
        older.push(
          await decryptMessageRowOnce(
            { baseUrl, userId: currentUserId, serverId, channelId },
            row,
            decryptDepsRef.current
          )
        )
        if (i % 5 === 0) {
          await new Promise<void>((r) => setTimeout(r, 0))
        }
      }
      setMessages((prev) => [...older, ...prev])
    } catch (err) {
      console.error("[useChannelMessages] load older failed", err)
    } finally {
      setLoadMoreLoading(false)
    }
  }, [
    channelId,
    serverId,
    loadMoreLoading,
    hasMoreOlder,
    messages,
    currentUserId,
    baseUrl,
  ])

  React.useEffect(() => {
    if (!wsClient || !channelId) return

    // Refcounted: a no-op when another owner (e.g. the global
    // text-channel MLS sync hook) has already subscribed this
    // channel. The transport layer takes care of replaying the
    // subscription on reconnect, so the legacy on('open',
    // doSubscribe) pattern is not needed here.
    wsClient.subscribeChannel(channelId)

    const onMessageNew = async (data: WsMessage) => {
      if (data.channel_id !== channelId) return
      const id = data.id || `msg-${Date.now()}`
      if (knownMessageIdsRef.current.has(id)) return
      knownMessageIdsRef.current.add(id)
      const senderId = data.sender_id ?? ""
      const ts = data.timestamp ? new Date(data.timestamp).getTime() : Date.now()

      if (data.id && ts > (latestBackendTsRef.current ?? 0)) {
        latestBackendTsRef.current = ts
      }

      const isOwnEcho =
        senderId === currentUserId && data.sender_device_id === getDeviceId()
      if (isOwnEcho) {
        const pending = consumePendingSend(channelId, currentUserId, ts)
        setMessages((prev) => {
          const idx = prev.findIndex(
            (m) => m.pending && m.sender === currentUserId
          )
          if (idx < 0) return prev
          // Capture the temp id before we overwrite it so the watchdog
          // armed by `send` for this row can be cleared.
          const matchedTempId = prev[idx].id
          if (matchedTempId.startsWith("temp-")) {
            const timer = pendingWatchdogsRef.current.get(matchedTempId)
            if (timer) {
              clearTimeout(timer)
              pendingWatchdogsRef.current.delete(matchedTempId)
            }
            pendingEnvelopeByLocalIdRef.current.delete(matchedTempId)
          }
          return prev.map((m, i) =>
            i === idx
              ? { ...m, id, pending: false, failed: false, timestamp: ts }
              : m
          )
        })
        if (pending !== null) {
          await cacheLocalEnvelope(decryptDepsRef.current, id, {
            envelope: pending,
            senderId: currentUserId,
            timestamp: ts,
          })
        }
        return
      }

      // Rituals fork (train 27): the same single-flight gate as the history
      // load, so a line that arrives while a load of the same message runs
      // is decrypted once and both get the same row. The row path rejects
      // non-private wire messages without decrypting, as this handler did,
      // and writes the cache under the same rule (a valid v1 envelope only).
      // It reads the cache only after a failed decrypt, so live lines reach
      // the MLS mutex in the order they arrived.
      let msg: ChatMessage = {
        id,
        sender: senderId,
        envelope: null,
        decryptionFailed: false,
        timestamp: ts,
      }
      const ciphertext = data.ciphertext
      if (ciphertext) {
        try {
          const row = await decryptMessageRowOnce(
            {
              baseUrl,
              userId: currentUserId,
              serverId: serverId ?? "",
              channelId,
            },
            { id, channelId, senderId, ciphertext, timestamp: ts },
            decryptDepsRef.current,
            { matchPendingSend: false, cacheFirst: false }
          )
          msg = { ...row, id }
        } catch (err) {
          console.warn(
            "[useChannelMessages] realtime decrypt failed",
            { channelId, messageId: id, senderId },
            err
          )
          msg = { ...msg, decryptionFailed: true }
        }
      }
      onNewMessageRef.current?.()
      // A drawn plaintext is never replaced by a placeholder for the same
      // message, and one id is one row.
      setMessages((prev) => {
        const at = prev.findIndex((m) => m.id === id)
        if (at < 0) return [...prev, msg]
        const earlier = prev[at]
        if (msg.decryptionFailed && !earlier.decryptionFailed && earlier.envelope) {
          return prev
        }
        return prev.map((m, i) => (i === at ? msg : m))
      })
      if (
        markReadEnabledRef.current &&
        data.id &&
        senderId !== currentUserId &&
        wsClientRef.current?.isConnected() &&
        lastAckedIdRef.current !== id
      ) {
        lastAckedIdRef.current = id
        wsClientRef.current.send("message.mark_read", {
          channel_id: channelId,
          message_id: id,
        })
        onMarkReadRef.current?.(channelId)
      }
    }

    const onError = (data: WsMessage) => {
      if (data.code === "forbidden" || data.code === "internal") {
        setMessages((prev) =>
          prev.map((m) =>
            m.pending ? { ...m, pending: false, failed: true } : m
          )
        )
      }
    }

    // Server-confirmed ack carrying the originator-supplied local_id
    // (the optimistic row's temp id) and the persisted message id.
    // Lands ahead of the broadcast `message.new` because the server
    // writes both to the same client.send channel and emits the ack
    // first. We:
    //   1. clear the watchdog so the row never trips into "failed"
    //   2. swap the optimistic row's id from temp-* to the real id
    //      and flip pending → false
    //   3. record the real id in `knownMessageIdsRef` so the upcoming
    //      broadcast `message.new` for the same id is a no-op (the
    //      branch at the top of `onMessageNew` early-returns on
    //      already-known ids).
    const onSendAck = (data: WsMessage) => {
      if (data.channel_id !== channelId) return
      const localId = data.local_id
      const realId = data.id || data.message_id
      if (!localId || !realId) return
      const ts = data.timestamp ? new Date(data.timestamp).getTime() : Date.now()

      const timer = pendingWatchdogsRef.current.get(localId)
      if (timer) {
        clearTimeout(timer)
        pendingWatchdogsRef.current.delete(localId)
      }

      knownMessageIdsRef.current.add(realId)
      if (ts > (latestBackendTsRef.current ?? 0)) {
        latestBackendTsRef.current = ts
      }

      setMessages((prev) => {
        // Rituals fork (train 27): the history page may already hold the
        // stored row (read from this device's pending send). One id is one
        // row, so the optimistic copy goes.
        if (prev.some((m) => m.id === realId)) {
          return prev.filter((m) => m.id !== localId)
        }
        return prev.map((m) =>
          m.id === localId
            ? { ...m, id: realId, pending: false, failed: false, timestamp: ts }
            : m
        )
      })

      const pending = pendingEnvelopeByLocalIdRef.current.get(localId)
      if (pending) {
        pendingEnvelopeByLocalIdRef.current.delete(localId)
        void cacheLocalEnvelope(decryptDepsRef.current, realId, {
          ...pending,
          timestamp: ts,
        }).catch((err) => {
          console.warn(
            "[useChannelMessages] failed to cache own send after ack",
            { channelId, localId, realId },
            err
          )
        })
      }
    }

    wsClient.on("message.new", onMessageNew)
    wsClient.on("message.send.ack", onSendAck)
    wsClient.on("error", onError)
    return () => {
      wsClient.off("message.new", onMessageNew)
      wsClient.off("message.send.ack", onSendAck)
      wsClient.off("error", onError)
      wsClient.unsubscribeChannel(channelId)
    }
  }, [wsClient, channelId, currentUserId, serverId, baseUrl])

  React.useEffect(() => {
    if (!wsClient || !channelId || !serverId) return

    const onReconnected = async () => {
      // Drop orphan temp rows whose watchdog never fired (the socket
      // dropped the send AND the watchdog was cancelled by an unmount
      // / channel switch before it could trip). Reconnect implies the
      // pre-disconnect sends are gone; anything still pending after
      // the cutoff is dead and should surface as failed so the retry
      // affordance shows.
      const reconcileCutoff = Date.now() - SEND_ECHO_TIMEOUT_MS
      setMessages((prev) =>
        prev.map((m) =>
          m.pending &&
          m.id.startsWith("temp-") &&
          m.timestamp < reconcileCutoff
            ? { ...m, pending: false, failed: true }
            : m
        )
      )

      const latestTs = latestBackendTsRef.current
      if (latestTs == null) return
      const token = getTokenRef.current?.()
      if (!token) return
      try {
        let newestNonOwnId: string | null = null
        let newestNonOwnTs = 0
        const appended: ChatMessage[] = []
        let cursorTs = latestTs

        for (;;) {
          const after = new Date(cursorTs).toISOString()
          const list: ApiMessageRow[] = await api.getChannelMessages(
            token,
            serverId,
            channelId,
            { after, limit: CHANNEL_MESSAGES_PAGE_LIMIT },
            baseUrl
          )
          if (list.length === 0) break

          let nextCursorTs = cursorTs
          let yieldCounter = 0
          for (const row of list) {
            const ts =
              typeof row.timestamp === "number"
                ? row.timestamp
                : new Date(row.timestamp).getTime()
            if (ts > nextCursorTs) nextCursorTs = ts
            if (knownMessageIdsRef.current.has(row.id)) continue
            knownMessageIdsRef.current.add(row.id)
            const decrypted = await decryptMessageRowOnce(
              { baseUrl, userId: currentUserId, serverId, channelId },
              row,
              decryptDepsRef.current
            )
            appended.push(decrypted)
            if (row.senderId !== currentUserId && row.id && ts > newestNonOwnTs) {
              newestNonOwnId = row.id
              newestNonOwnTs = ts
            }
            yieldCounter++
            if (yieldCounter % 5 === 0) {
              await new Promise<void>((r) => setTimeout(r, 0))
            }
          }

          if (
            nextCursorTs <= cursorTs ||
            list.length < CHANNEL_MESSAGES_PAGE_LIMIT
          ) {
            break
          }
          cursorTs = nextCursorTs
        }
        if (appended.length === 0) return
        // appended arrives from the server via cursor-paginated fetch (after=cursorTs).
        // mergeCatchupMessages handles sorting and fast-path vs. full-merge selection.
        setMessages((prev) => mergeCatchupMessages(prev, appended))
        const lastTs = appended.reduce(
          (max, m) => (m.timestamp > max ? m.timestamp : max),
          appended[0].timestamp
        )
        if (lastTs > latestTs) latestBackendTsRef.current = lastTs
        if (
          markReadEnabledRef.current &&
          newestNonOwnId &&
          wsClientRef.current?.isConnected() &&
          lastAckedIdRef.current !== newestNonOwnId
        ) {
          lastAckedIdRef.current = newestNonOwnId
          wsClientRef.current.send("message.mark_read", {
            channel_id: channelId,
            message_id: newestNonOwnId,
          })
          onMarkReadRef.current?.(channelId)
        }
      } catch (err) {
        console.error("[useChannelMessages] reconnect catch-up failed", err)
      }
    }

    wsClient.on("reconnected", onReconnected)
    return () => {
      wsClient.off("reconnected", onReconnected)
    }
  }, [wsClient, channelId, serverId, currentUserId, baseUrl])

  // 8 s after a successful send, if the optimistic row still has not
  // received its WS echo we surface it as failed instead of leaving it
  // pending forever. The browser drops the WS frame silently when the
  // socket closes between the isConnected() pre-check and socket.send,
  // and there is no per-message ack channel to detect that loss
  // otherwise.
  const SEND_ECHO_TIMEOUT_MS = 8_000

  const armSendWatchdog = React.useCallback((tempId: string) => {
    const timer = setTimeout(() => {
      pendingWatchdogsRef.current.delete(tempId)
      pendingEnvelopeByLocalIdRef.current.delete(tempId)
      setMessages((prev) =>
        prev.map((m) =>
          m.id === tempId && m.pending
            ? { ...m, pending: false, failed: true }
            : m
        )
      )
    }, SEND_ECHO_TIMEOUT_MS)
    pendingWatchdogsRef.current.set(tempId, timer)
  }, [])

  React.useEffect(() => {
    return () => {
      for (const timer of pendingWatchdogsRef.current.values()) {
        clearTimeout(timer)
      }
      pendingWatchdogsRef.current.clear()
      pendingEnvelopeByLocalIdRef.current.clear()
    }
  }, [])

  const send = React.useCallback(
    async (envelope: MessageEnvelopeV1): Promise<{ id: string }> => {
      if (!channelId || !wsClient) {
        throw new Error("Channel not ready")
      }
      const token = getTokenRef.current?.()
      if (!token) throw new Error("No auth token")

      const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const optimistic: ChatMessage = {
        id: tempId,
        sender: currentUserId,
        envelope,
        decryptionFailed: false,
        timestamp: Date.now(),
        pending: true,
        failed: false,
      }
      // Rituals fork (train 27): a send made while the history page loads
      // is a row of this load, so the page merge keeps it.
      knownMessageIdsRef.current.add(tempId)
      setMessages((prev) => [...prev, optimistic])
      setIsSending(true)
      const pendingEntry = {
        envelope,
        senderId: currentUserId,
        timestamp: Date.now(),
      }
      rememberPendingSend(channelId, pendingEntry)
      pendingEnvelopeByLocalIdRef.current.set(tempId, pendingEntry)
      try {
        await encryptAndSendEnvelope(
          wsClient,
          channelId,
          envelope,
          encryptForChannelRef.current,
          tempId
        )
        armSendWatchdog(tempId)
        return { id: tempId }
      } catch (err) {
        console.error(
          "[useChannelMessages] send failed",
          err instanceof Error ? err.message : err
        )
        setMessages((prev) =>
          prev.map((m) =>
            m.id === tempId ? { ...m, pending: false, failed: true } : m
          )
        )
        pendingEnvelopeByLocalIdRef.current.delete(tempId)
        throw err
      } finally {
        setIsSending(false)
      }
    },
    [channelId, wsClient, currentUserId, armSendWatchdog]
  )

  const retry = React.useCallback(
    async (localId: string): Promise<void> => {
      if (!channelId || !wsClient) return
      const target = messages.find((m) => m.id === localId)
      if (!target?.failed || !target.envelope) return
      setMessages((prev) =>
        prev.map((m) =>
          m.id === localId ? { ...m, failed: false, pending: true } : m
        )
      )
      // Mirror the dedup contract from `send`: a retried envelope
      // re-enters the wire as a fresh own-send, so the inbound echo
      // matcher needs the pending entry recorded the same way.
      // Without this the retry's self-echo cannot be matched and the
      // optimistic row sticks around as a duplicate.
      const pendingEntry = {
        envelope: target.envelope,
        senderId: currentUserId,
        timestamp: Date.now(),
      }
      rememberPendingSend(channelId, pendingEntry)
      pendingEnvelopeByLocalIdRef.current.set(localId, pendingEntry)
      try {
        await encryptAndSendEnvelope(
          wsClient,
          channelId,
          target.envelope,
          encryptForChannelRef.current,
          localId
        )
        if (localId.startsWith("temp-")) armSendWatchdog(localId)
      } catch (err) {
        console.error(
          "[useChannelMessages] retry send failed",
          err instanceof Error ? err.message : err
        )
        setMessages((prev) =>
          prev.map((m) =>
            m.id === localId ? { ...m, pending: false, failed: true } : m
          )
        )
        pendingEnvelopeByLocalIdRef.current.delete(localId)
      }
    },
    [channelId, wsClient, messages, currentUserId, armSendWatchdog]
  )

  const consumeScrollRestore = React.useCallback(() => {
    const v = scrollRestoreRef.current
    scrollRestoreRef.current = null
    return v
  }, [])

  const recordScrollState = React.useCallback((el: HTMLElement | null) => {
    if (!el) {
      scrollRestoreRef.current = null
      return
    }
    scrollRestoreRef.current = {
      oldScrollHeight: el.scrollHeight,
      oldScrollTop: el.scrollTop,
    }
  }, [])

  const isChannelTransitioning = loadedChannelRef.current !== channelId

  return {
    messages: isChannelTransitioning ? [] : messages,
    isInitialLoading,
    isChannelTransitioning,
    hasMoreOlder,
    loadMoreLoading,
    isSending,
    loadOlder,
    send,
    retry,
    consumeScrollRestore,
    recordScrollState,
  }
}
