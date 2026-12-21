import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from "bun:test";
import { act, createElement } from "react";
import type { HerdrPane } from "../../../../packages/protocol/protocol.ts";
import * as api from "./api.ts";
import { openPage, type Page } from "./page.fixture.ts";
import { DEFAULT_SETTINGS, type Settings } from "./settings-model.ts";
import { paneLifetimes } from "./paneLifetime.ts";
import { chatForAgentOnly } from "./paneLens.ts";
import { paneStorageId } from "../../../../packages/protocol/machines.ts";
import { currentWaitingSends, dismissWaitingSend, rememberWaitingSend, waitingKey, WAITING_SEND_MS } from "./sentWaiting.ts";
import { AGENT_GONE_GRACE, usePaneLens, usePaneLensState } from "./usePaneLens.ts";
import type { PaneView } from "./actions.ts";
import type { NotificationTarget } from "./notificationTarget.ts";
import type { TerminalPeek } from "./terminalPeek.ts";

const noop = () => {};

describe("usePaneLens pressPane stability", () => {
  let page: Page;

  beforeEach(() => {
    page = openPage();
  });

  afterEach(async () => {
    await page.close();
  });

  it("keeps pressPane referentially stable across renders while reading latest lenses, viewPicks, and attachOn", async () => {
    const prefetch = spyOn(api, "prefetchPaneConversation").mockImplementation(() => {});
    const seenPress: Array<(machineId: string, paneId: string) => void> = [];
    let currentSettings: Settings = { ...DEFAULT_SETTINGS, defaultView: "terminal" };
    let currentAttach = true;
    let setPicksRef!: (next: ReadonlyMap<string, PaneView>) => void;
    let selectedPaneId: string | null = "w1:p1";

    function Probe({ tick }: { tick: number }) {
      void tick;
      const { lens, setLens, viewPicks, setViewPicks } = usePaneLensState();
      setPicksRef = setViewPicks;
      const attachOn = (_machineId: string) => currentAttach;
      const { pressPane } = usePaneLens({
        settings: currentSettings,
        selectedPaneId,
        selectedMachineId: "local",
        selectedPane: { pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: true, revision: 1, agent: "claude" } as HerdrPane,
        selectedAgent: "claude",
        terminalAttach: currentAttach,
        attachOn,
        notificationViewTarget: null as NotificationTarget | null,
        setNotificationViewTarget: noop,
        lens,
        setLens,
        viewPicks,
        terminalPeek: null as TerminalPeek | null,
        setTerminalPeek: noop,
      });
      seenPress.push(pressPane);
      return null;
    }

    try {
      await page.render(createElement(Probe, { tick: 1 }));
      const first = seenPress[0]!;

      // Default view is terminal and terminal attach is available -> pressing does not prefetch chat.
      first("local", "w1:p2");
      expect(prefetch).toHaveBeenCalledTimes(0);

      // Changing defaultView to chat recreates lenses, but pressPane must keep its exact identity and read the new lenses.
      currentSettings = { ...DEFAULT_SETTINGS, defaultView: "chat" };
      await page.render(createElement(Probe, { tick: 2 }));
      expect(seenPress.at(-1)).toBe(first);
      first("local", "w1:p2");
      expect(prefetch).toHaveBeenCalledTimes(1);

      // Picking terminal view for w1:p2 keeps pressPane stable and suppresses prefetch for that pane.
      await act(async () => { setPicksRef(new Map([["w1:p2", "terminal"]])); });
      expect(seenPress.at(-1)).toBe(first);
      first("local", "w1:p2");
      expect(prefetch).toHaveBeenCalledTimes(1);

      // Disabling attachOn forces chat view even for a pane picked as terminal, using the updated closure.
      currentAttach = false;
      selectedPaneId = "w1:p2";
      await page.render(createElement(Probe, { tick: 3 }));
      expect(seenPress.at(-1)).toBe(first);
      first("local", "w1:p2");
      expect(prefetch).toHaveBeenCalledTimes(2);
    } finally {
      prefetch.mockRestore();
    }
  });

  it("caches ovis:view: reads in memory across pane switches while keeping per-slot lens state", async () => {
    const getItem = spyOn(paneLifetimes.paneStorage, "getItem");
    let currentView: PaneView = "terminal";
    let selectedPaneId: string | null = "w1:p1";

    function Probe({ paneId }: { paneId: string | null }) {
      const { lens, setLens, viewPicks } = usePaneLensState();
      const { view } = usePaneLens({
        settings: { ...DEFAULT_SETTINGS, defaultView: "terminal" },
        selectedPaneId: paneId,
        selectedMachineId: "local",
        selectedPane: paneId ? { pane_id: paneId, terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: true, revision: 1, agent: "claude" } as HerdrPane : null,
        selectedAgent: paneId ? "claude" : null,
        terminalAttach: true,
        attachOn: () => true,
        notificationViewTarget: null,
        setNotificationViewTarget: noop,
        lens,
        setLens,
        viewPicks,
        terminalPeek: null,
        setTerminalPeek: noop,
      });
      currentView = view;
      return null;
    }

    try {
      await page.render(createElement(Probe, { paneId: selectedPaneId }));
      expect(currentView).toBe("terminal");
      expect(getItem).toHaveBeenCalledTimes(1);

      selectedPaneId = "w1:p2";
      await page.render(createElement(Probe, { paneId: selectedPaneId }));
      expect(getItem).toHaveBeenCalledTimes(2);

      // Switching back to w1:p1 hits the in-memory viewStorageCache without touching paneStorage.
      selectedPaneId = "w1:p1";
      await page.render(createElement(Probe, { paneId: selectedPaneId }));
      expect(getItem).toHaveBeenCalledTimes(2);
    } finally {
      getItem.mockRestore();
    }
  });
});

describe("usePaneLens keeps a chat the user is in", () => {
  let page: Page;
  beforeEach(() => { page = openPage(); });
  afterEach(async () => { await page.close(); });

  const pane = (id: string, agent: string | null): HerdrPane => ({ pane_id: id, terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: true, revision: 1, ...(agent ? { agent } : {}) } as HerdrPane);

  function harness(settings: Settings) {
    const seen: { view: PaneView } = { view: "terminal" };
    let target: NotificationTarget | null = null;
    function Probe({ paneId, agent, present = true, tick }: { paneId: string; agent: string | null; present?: boolean; tick: number }) {
      void tick;
      const { lens, setLens, viewPicks } = usePaneLensState();
      const { view } = usePaneLens({
        settings, selectedPaneId: paneId, selectedMachineId: "local", selectedPane: present ? pane(paneId, agent) : null, selectedAgent: present ? (agent as HerdrPane["agent"]) : null,
        terminalAttach: true, attachOn: () => true, notificationViewTarget: target, setNotificationViewTarget: (next) => { target = typeof next === "function" ? next(target) : next; },
        lens, setLens, viewPicks, terminalPeek: null, setTerminalPeek: noop,
      });
      seen.view = view;
      return null;
    }
    return { seen, Probe, link: (next: NotificationTarget | null) => { target = next; } };
  }

  it("keeps the chat a link named when its target ends, and when the pane's agent blips", async () => {
    // a desktop's default is the terminal: only the link made this chat
    const { seen, Probe, link } = harness({ ...DEFAULT_SETTINGS, defaultView: "terminal" });
    link({ machine_id: "local", pane_id: "w1:p1", view: "chat" });
    await page.render(createElement(Probe, { paneId: "w1:p1", agent: "codex", tick: 1 }));
    expect(seen.view).toBe("chat");
    // the target ends (a roster refresh, herdr's focus followed, the same pane clicked): still the chat
    link(null);
    await page.render(createElement(Probe, { paneId: "w1:p1", agent: "codex", tick: 2 }));
    expect(seen.view).toBe("chat");
    // herdr reads no agent in the pane for a moment while Codex starts a turn, or the pane is missing from one snapshot
    await page.render(createElement(Probe, { paneId: "w1:p1", agent: null, tick: 3 }));
    expect(seen.view).toBe("chat");
    await page.render(createElement(Probe, { paneId: "w1:p1", agent: null, present: false, tick: 4 }));
    expect(seen.view).toBe("chat");
    await page.render(createElement(Probe, { paneId: "w1:p1", agent: "codex", tick: 5 }));
    expect(seen.view).toBe("chat");
    // another pane takes its own default
    await page.render(createElement(Probe, { paneId: "w1:p2", agent: "codex", tick: 6 }));
    expect(seen.view).toBe("terminal");
  });

  it("still opens a pane that was never a chat on the terminal when its agent blips", async () => {
    const { seen, Probe } = harness({ ...DEFAULT_SETTINGS, defaultView: "terminal" });
    await page.render(createElement(Probe, { paneId: "w1:p3", agent: "codex", tick: 1 }));
    await page.render(createElement(Probe, { paneId: "w1:p3", agent: null, tick: 2 }));
    expect(seen.view).toBe("terminal");
  });

  it("leaves the chat for the terminal once the agent is gone for good, as a shell's prompt would run the text", async () => {
    const was = AGENT_GONE_GRACE.ms;
    AGENT_GONE_GRACE.ms = 30;
    try {
      const { seen, Probe, link } = harness({ ...DEFAULT_SETTINGS, defaultView: "terminal" });
      link({ machine_id: "local", pane_id: "w1:p5", view: "chat" });
      await page.render(createElement(Probe, { paneId: "w1:p5", agent: "codex", tick: 1 }));
      expect(seen.view).toBe("chat");
      link(null);
      await page.render(createElement(Probe, { paneId: "w1:p5", agent: null, tick: 2 }));
      expect(seen.view).toBe("chat");
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
      expect(seen.view).toBe("terminal");
    } finally { AGENT_GONE_GRACE.ms = was; }
  });

  it("sends for an agent alone while a chat is only kept up over no agent, from the first moment", async () => {
    for (const [paneId, defaultView, kept] of [["w1:p9", "terminal", true], ["w1:p10", "chat", false]] as const) {
      const { seen, Probe, link } = harness({ ...DEFAULT_SETTINGS, defaultView });
      const key = paneStorageId("local", paneId);
      link({ machine_id: "local", pane_id: paneId, view: "chat" });
      await page.render(createElement(Probe, { paneId, agent: "codex", tick: 1 }));
      link(null);
      expect(chatForAgentOnly(key)).toBe(false);
      await page.render(createElement(Probe, { paneId, agent: null, tick: 2 }));
      expect(seen.view).toBe("chat");
      expect(chatForAgentOnly(key)).toBe(kept);
      await page.render(createElement(Probe, { paneId, agent: "codex", tick: 3 }));
      expect(chatForAgentOnly(key)).toBe(false);
    }
  });

  it("keeps the chat past the grace while a message sent from it waits for its answer", async () => {
    const was = AGENT_GONE_GRACE.ms;
    AGENT_GONE_GRACE.ms = 30;
    try {
      const { seen, Probe, link } = harness({ ...DEFAULT_SETTINGS, defaultView: "terminal" });
      link({ machine_id: "local", pane_id: "w1:p7", view: "chat" });
      await page.render(createElement(Probe, { paneId: "w1:p7", agent: "codex", tick: 1 }));
      expect(seen.view).toBe("chat");
      link(null);
      await act(async () => { rememberWaitingSend(waitingKey("local", "w1:p7"), "hello"); });
      const id = currentWaitingSends(waitingKey("local", "w1:p7"))[0]!.id;
      await page.render(createElement(Probe, { paneId: "w1:p7", agent: null, tick: 2 }));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
      expect(seen.view).toBe("chat");
      await act(async () => { dismissWaitingSend(waitingKey("local", "w1:p7"), id); });
      expect(seen.view).toBe("terminal");
    } finally { AGENT_GONE_GRACE.ms = was; }
  });

  it("lets go of the chat when the waiting send is older than its timeout", async () => {
    const was = AGENT_GONE_GRACE.ms;
    AGENT_GONE_GRACE.ms = 30;
    try {
      const { seen, Probe, link } = harness({ ...DEFAULT_SETTINGS, defaultView: "terminal" });
      link({ machine_id: "local", pane_id: "w1:p8", view: "chat" });
      await page.render(createElement(Probe, { paneId: "w1:p8", agent: "codex", tick: 1 }));
      link(null);
      await act(async () => { rememberWaitingSend(waitingKey("local", "w1:p8"), "hello", Date.now() - WAITING_SEND_MS - 1); });
      const id = currentWaitingSends(waitingKey("local", "w1:p8"))[0]!.id;
      await page.render(createElement(Probe, { paneId: "w1:p8", agent: null, tick: 2 }));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
      expect(seen.view).toBe("terminal");
      dismissWaitingSend(waitingKey("local", "w1:p8"), id);
    } finally { AGENT_GONE_GRACE.ms = was; }
  });

  it("still sends for an agent alone while a waiting send holds the chat past the grace", async () => {
    const was = AGENT_GONE_GRACE.ms;
    AGENT_GONE_GRACE.ms = 30;
    try {
      const { seen, Probe, link } = harness({ ...DEFAULT_SETTINGS, defaultView: "terminal" });
      const key = waitingKey("local", "w1:p12");
      link({ machine_id: "local", pane_id: "w1:p12", view: "chat" });
      await page.render(createElement(Probe, { paneId: "w1:p12", agent: "codex", tick: 1 }));
      link(null);
      await act(async () => { rememberWaitingSend(key, "hello"); });
      await page.render(createElement(Probe, { paneId: "w1:p12", agent: null, tick: 2 }));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
      expect(seen.view).toBe("chat");
      expect(chatForAgentOnly(paneStorageId("local", "w1:p12"))).toBe(true);
      await act(async () => { dismissWaitingSend(key, currentWaitingSends(key)[0]!.id); });
      expect(chatForAgentOnly(paneStorageId("local", "w1:p12"))).toBe(false);
    } finally { AGENT_GONE_GRACE.ms = was; }
  });

  it("times a younger send too once an older one has run out", async () => {
    const { seen, Probe, link } = harness({ ...DEFAULT_SETTINGS, defaultView: "terminal" });
    const key = waitingKey("local", "w1:p11");
    link({ machine_id: "local", pane_id: "w1:p11", view: "chat" });
    await page.render(createElement(Probe, { paneId: "w1:p11", agent: "codex", tick: 1 }));
    link(null);
    jest.useFakeTimers();
    try {
      const pass = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
      await act(async () => { rememberWaitingSend(key, "first"); });
      await page.render(createElement(Probe, { paneId: "w1:p11", agent: null, tick: 2 }));
      await pass(WAITING_SEND_MS / 2);
      await act(async () => { rememberWaitingSend(key, "second"); });
      await pass(WAITING_SEND_MS / 2 + 100);
      expect(seen.view).toBe("chat");
      await pass(WAITING_SEND_MS / 2);
      expect(seen.view).toBe("terminal");
    } finally {
      jest.useRealTimers();
      for (const send of currentWaitingSends(key)) dismissWaitingSend(key, send.id);
    }
  });

  it("does not carry a chat over to a different herdr that reused the pane ID, even after a read that named none", async () => {
    const machine = (lifetime?: string) => ({ id: "local", snapshot: { herdr_lifetime: lifetime, panes: [] } }) as unknown as Parameters<typeof paneLifetimes.observe>[0][number];
    paneLifetimes.observe([machine("L1")]);
    const { seen, Probe, link } = harness({ ...DEFAULT_SETTINGS, defaultView: "terminal" });
    link({ machine_id: "local", pane_id: "w1:p6", view: "chat" });
    await page.render(createElement(Probe, { paneId: "w1:p6", agent: "codex", tick: 1 }));
    expect(seen.view).toBe("chat");
    link(null);
    await act(async () => { paneLifetimes.observe([machine(undefined)]); });
    await page.render(createElement(Probe, { paneId: "w1:p6", agent: "codex", tick: 2 }));
    expect(seen.view).toBe("chat");
    await act(async () => { paneLifetimes.observe([machine("L2")]); });
    await page.render(createElement(Probe, { paneId: "w1:p6", agent: "codex", tick: 3 }));
    expect(seen.view).toBe("terminal");
  });
});
