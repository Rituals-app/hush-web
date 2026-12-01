/**
 * Train 28 (2026-12-01): a run of lines this device cannot read is drawn as
 * one quiet row, at render time. A run of one keeps the single-line words,
 * the linked-device case collapses with its own words, date separators stay,
 * a run split across history pages merges, and a line that later decrypts
 * leaves its run.
 */
import * as React from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"

import type { ChatMessage } from "@/hooks/useChannelMessages"

const { state } = vi.hoisted(() => ({
  state: {
    messages: [] as unknown[],
    earlierElsewhereBefore: null as number | null,
  },
}))

vi.mock("@/hooks/useChannelMessages", () => ({
  useChannelMessages: () => ({
    messages: state.messages,
    isInitialLoading: false,
    isChannelTransitioning: false,
    hasMoreOlder: false,
    loadMoreLoading: false,
    loadOlder: async () => {},
    send: async () => {},
    retry: async () => {},
    consumeScrollRestore: () => null,
    recordScrollState: () => {},
  }),
}))
vi.mock("@/lib/ritualsSpaceLink", () => ({
  earlierMessagesElsewhereBefore: () => state.earlierElsewhereBefore,
}))
vi.mock("@/components/message-composer", () => ({
  MessageComposer: () => <div data-testid="composer" />,
}))
vi.mock("@/components/message-content", () => ({
  MessageContent: ({ body }: { body: string }) => <p>{body}</p>,
}))

import { RealChat, buildChatRows } from "@/components/chat-real"
import {
  DIRECT_RECOVERY_PLACEHOLDER,
  DIRECT_RECOVERY_RUN_PLACEHOLDER,
} from "@/lib/ritualsSpaceDirect"

const TASK_SINGLE =
  "Sent before this device joined the space. End-to-end encryption keeps it private."
const TASK_RUN =
  "Earlier messages were sent before this device joined the space. End-to-end encryption keeps them private."
const LINKED = "Earlier messages are on your other device."

// Local noon on a past day, so date keys never depend on the zone.
function at(day: number, minute = 0): number {
  return new Date(2026, 10, day, 12, minute).getTime()
}

function lost(id: string, ts: number, sender = "friend-1"): ChatMessage {
  return { id, sender, envelope: null, decryptionFailed: true, timestamp: ts }
}

function line(id: string, ts: number, text: string, sender = "friend-1"): ChatMessage {
  return {
    id,
    sender,
    envelope: { v: 1, text },
    decryptionFailed: false,
    timestamp: ts,
  }
}

function chat(direct: boolean) {
  return (
    <RealChat
      channelId="ch-1"
      channelName="general"
      serverId="srv-1"
      currentUserId="me"
      getToken={() => null}
      getStore={() => null}
      wsClient={null}
      direct={direct}
    />
  )
}

function runRows(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-unreadable-run]"))
}

afterEach(() => {
  cleanup()
  state.messages = []
  state.earlierElsewhereBefore = null
})

describe("buildChatRows", () => {
  it("draws consecutive unreadable lines from any sender as one run", () => {
    const rows = buildChatRows(
      [
        lost("a", at(20, 0), "friend-1"),
        lost("b", at(20, 1), "me"),
        lost("c", at(20, 2), "friend-1"),
        line("d", at(20, 3), "hi"),
      ],
      null
    )
    expect(rows.map((r) => r.type)).toEqual(["unreadable", "group"])
    const run = rows[0]
    expect(run.type === "unreadable" && run.messages.map((m) => m.id)).toEqual(["a", "b", "c"])
    expect(run.head.id).toBe("a")
  })

  it("keeps a run of one an ordinary message, grouped as before", () => {
    const rows = buildChatRows(
      [line("a", at(20, 0), "one"), lost("b", at(20, 1)), line("c", at(20, 2), "two")],
      null
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].type).toBe("group")
    expect(rows[0].type === "group" && rows[0].followups.map((m) => m.id)).toEqual(["b", "c"])
  })

  it("a readable, pending or failed line ends a run", () => {
    const pending = { ...lost("p", at(20, 2), "me"), pending: true }
    const failed = { ...lost("f", at(20, 5), "me"), failed: true }
    const rows = buildChatRows(
      [
        lost("a", at(20, 0)),
        lost("b", at(20, 1)),
        pending,
        lost("c", at(20, 3)),
        lost("d", at(20, 4)),
        failed,
        lost("e", at(20, 6)),
      ],
      null
    )
    const runs = rows.filter((r) => r.type === "unreadable")
    expect(runs.map((r) => r.type === "unreadable" && r.messages.map((m) => m.id))).toEqual([
      ["a", "b"],
      ["c", "d"],
    ])
    const loose = rows
      .filter((r) => r.type === "group")
      .flatMap((r) => (r.type === "group" ? [r.head, ...r.followups] : []))
      .map((m) => m.id)
    expect(loose).toEqual(["p", "f", "e"])
  })

  it("splits linked-device lines from lines sent before this device joined", () => {
    const rows = buildChatRows(
      [lost("a", at(20, 0)), lost("b", at(20, 1)), lost("c", at(20, 3)), lost("d", at(20, 4))],
      at(20, 2)
    )
    expect(rows.map((r) => (r.type === "unreadable" ? r.reason : r.type))).toEqual([
      "linked",
      "recovery",
    ])
  })

  it("never lets a readable group span a run", () => {
    const rows = buildChatRows(
      [
        line("a", at(20, 0), "before"),
        lost("b", at(20, 1)),
        lost("c", at(20, 2)),
        line("d", at(20, 3), "after"),
      ],
      null
    )
    expect(rows.map((r) => r.type)).toEqual(["group", "unreadable", "group"])
  })
})

describe("RealChat unreadable runs", () => {
  it("a friend conversation shows one line for many unreadable lines", () => {
    state.messages = [lost("a", at(20, 0)), lost("b", at(20, 1)), lost("c", at(20, 2))]
    const { container } = render(chat(true))
    expect(screen.getAllByText(DIRECT_RECOVERY_RUN_PLACEHOLDER)).toHaveLength(1)
    expect(screen.queryByText(DIRECT_RECOVERY_PLACEHOLDER)).toBeNull()
    expect(runRows(container).map((el) => el.dataset.unreadableRun)).toEqual(["3"])
  })

  it("a task Space shows its own words for the run", () => {
    state.messages = [lost("a", at(20, 0)), lost("b", at(20, 1))]
    render(chat(false))
    expect(screen.getAllByText(TASK_RUN)).toHaveLength(1)
    expect(screen.queryByText(TASK_SINGLE)).toBeNull()
  })

  it("a run of one keeps today's single-line words", () => {
    state.messages = [lost("a", at(20, 0)), line("b", at(20, 1), "hello")]
    const { container, unmount } = render(chat(true))
    expect(screen.getByText(DIRECT_RECOVERY_PLACEHOLDER)).toBeTruthy()
    expect(runRows(container)).toHaveLength(0)
    unmount()
    render(chat(false))
    expect(screen.getByText(TASK_SINGLE)).toBeTruthy()
  })

  it("the linked-device case collapses with its own words", () => {
    state.earlierElsewhereBefore = at(20, 2)
    state.messages = [
      lost("a", at(20, 0)),
      lost("b", at(20, 1)),
      lost("c", at(20, 3)),
      lost("d", at(20, 4)),
    ]
    const { container } = render(chat(false))
    expect(screen.getAllByText(LINKED)).toHaveLength(1)
    expect(screen.getAllByText(TASK_RUN)).toHaveLength(1)
    expect(runRows(container)).toHaveLength(2)
  })

  it("keeps the date separators around a run", () => {
    state.messages = [
      lost("a", at(18, 0)),
      lost("b", at(19, 0)),
      lost("c", at(19, 1)),
      line("d", at(20, 0), "morning"),
    ]
    render(chat(true))
    expect(screen.getByText("Nov 18, 2026")).toBeTruthy()
    expect(screen.getByText("Nov 20, 2026")).toBeTruthy()
    // The run starts on the 18th, so no separator is drawn for the 19th.
    expect(screen.queryByText("Nov 19, 2026")).toBeNull()
    expect(screen.getAllByText(DIRECT_RECOVERY_RUN_PLACEHOLDER)).toHaveLength(1)
    expect(screen.getByText("morning")).toBeTruthy()
  })

  it("merges a run split across history pages once both are loaded", () => {
    state.messages = [lost("c", at(20, 2)), line("d", at(20, 3), "latest")]
    const { container, rerender } = render(chat(true))
    expect(screen.getByText(DIRECT_RECOVERY_PLACEHOLDER)).toBeTruthy()
    // An older page arrives in front of the loaded one.
    state.messages = [lost("a", at(20, 0)), lost("b", at(20, 1)), ...state.messages]
    rerender(chat(true))
    expect(screen.queryByText(DIRECT_RECOVERY_PLACEHOLDER)).toBeNull()
    expect(runRows(container).map((el) => el.dataset.unreadableRun)).toEqual(["3"])
  })

  it("a line that later decrypts leaves its run", () => {
    state.messages = [lost("a", at(20, 0)), lost("b", at(20, 1)), lost("c", at(20, 2))]
    const { container, rerender } = render(chat(true))
    expect(runRows(container)).toHaveLength(1)
    state.messages = [lost("a", at(20, 0)), line("b", at(20, 1), "now readable"), lost("c", at(20, 2))]
    rerender(chat(true))
    expect(runRows(container)).toHaveLength(0)
    expect(screen.getByText("now readable")).toBeTruthy()
    expect(screen.getAllByText(DIRECT_RECOVERY_PLACEHOLDER)).toHaveLength(2)
  })
})
