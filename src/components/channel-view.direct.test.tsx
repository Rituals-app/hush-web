/**
 * Train 27 (2026-11-30): a friend conversation shows no channel chrome, its
 * composer names the friend, and a line this device cannot read says so in
 * the conversation's words. A task Space looks as before.
 */
import * as React from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"

const { mobile } = vi.hoisted(() => ({ mobile: { current: false } }))

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mobile.current }))
vi.mock("@/components/members-sidebar", () => ({
  MembersSidebar: () => <div data-testid="members-sidebar" />,
}))

vi.mock("@/hooks/useChannelMessages", () => ({
  useChannelMessages: () => ({
    messages: [
      {
        id: "m-1",
        sender: "friend-1",
        envelope: null,
        decryptionFailed: true,
        timestamp: Date.UTC(2026, 10, 30, 12),
      },
    ],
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
vi.mock("@/components/message-composer", () => ({
  MessageComposer: ({ placeholder, channelName }: { placeholder?: string; channelName: string }) => (
    <div data-testid="composer" data-placeholder={placeholder ?? ""} data-channel={channelName} />
  ),
}))

import { ChannelView } from "@/components/channel-view"
import { RealChat } from "@/components/chat-real"
import { SidebarProvider } from "@/components/ui/sidebar"
import { DIRECT_RECOVERY_PLACEHOLDER, directComposerPlaceholder } from "@/lib/ritualsSpaceDirect"

afterEach(() => {
  cleanup()
  mobile.current = false
})

function view(props: Partial<React.ComponentProps<typeof ChannelView>> = {}) {
  return render(
    <SidebarProvider>
      <ChannelView
        channelId="ch-1"
        channelName="general"
        channelKind="text"
        channelContext={{ serverId: "srv-1", serverName: "Space" }}
        messageBody={<div>chat body</div>}
        {...props}
      />
    </SidebarProvider>
  )
}

describe("ChannelView direct mode", () => {
  it("a task Space keeps its header: # general, members button", () => {
    const { container } = view()
    expect(container.querySelector("header")).not.toBeNull()
    expect(screen.getByText("general")).toBeTruthy()
    expect(screen.getByLabelText("Show members")).toBeTruthy()
    expect(screen.getByTestId("members-sidebar")).toBeTruthy()
  })

  it("a conversation on a wide screen has no header, no name, no hash, no members button", () => {
    const { container } = view({ direct: true, directCall: { label: "Call Maya", onClick: () => {} } })
    expect(container.querySelector("header")).toBeNull()
    expect(screen.queryByText("general")).toBeNull()
    expect(screen.queryByLabelText("Show members")).toBeNull()
    expect(screen.queryByTestId("members-sidebar")).toBeNull()
    expect(container.querySelector("[data-sidebar='trigger']")).toBeNull()
    // The call lives in the channel sidebar, which is always shown here.
    expect(screen.queryByLabelText("Call Maya")).toBeNull()
    expect(screen.getByText("chat body")).toBeTruthy()
  })

  it("a conversation on a narrow screen keeps a Space menu and a call button, no name", () => {
    mobile.current = true
    const onClick = vi.fn()
    const { container } = view({ direct: true, directCall: { label: "Call Maya", onClick } })
    expect(container.querySelector("header")).toBeNull()
    expect(screen.queryByText("general")).toBeNull()
    const call = screen.getByLabelText("Call Maya")
    fireEvent.click(call)
    expect(onClick).toHaveBeenCalledTimes(1)
    // The channel sidebar (settings, About · Source) stays reachable.
    const menu = screen.getByLabelText("Space menu")
    expect(menu.getAttribute("data-sidebar")).toBe("trigger")
    // Its hidden text says the same as its label.
    expect(menu.textContent).toBe("Space menu")
    expect(screen.queryByText("Toggle Sidebar")).toBeNull()
    const row = container.querySelector("[data-direct-call-row]")
    expect(row?.querySelectorAll("button").length).toBe(2)
  })

  it("a conversation with no voice channel still keeps the Space menu on a narrow screen", () => {
    mobile.current = true
    const { container } = view({ direct: true, directCall: null })
    expect(container.querySelector("header")).toBeNull()
    expect(screen.getByLabelText("Space menu")).toBeTruthy()
    expect(container.querySelector("[data-direct-call-row]")?.querySelectorAll("button").length).toBe(1)
  })
})

describe("RealChat words", () => {
  const base = {
    channelId: "ch-1",
    channelName: "general",
    serverId: "srv-1",
    currentUserId: "me",
    getToken: () => "jwt",
    getStore: () => null,
    wsClient: null,
  }

  it("a conversation names the friend and says plainly why a line can't be shown", () => {
    render(<RealChat {...base} direct placeholder={directComposerPlaceholder("Maya")} />)
    expect(screen.getByTestId("composer").getAttribute("data-placeholder")).toBe("Message Maya")
    expect(screen.getByText(DIRECT_RECOVERY_PLACEHOLDER)).toBeTruthy()
    expect(screen.queryByText(/Sent before this device joined the space/)).toBeNull()
  })

  it("a task Space keeps its composer default and its own words", () => {
    render(<RealChat {...base} />)
    expect(screen.getByTestId("composer").getAttribute("data-placeholder")).toBe("")
    expect(screen.getByText(/Sent before this device joined the space/)).toBeTruthy()
    expect(screen.queryByText(DIRECT_RECOVERY_PLACEHOLDER)).toBeNull()
  })
})
