import { afterEach, describe, expect, it, jest } from "bun:test";
import { act, createElement } from "react";
import { openPage, type Page } from "./page.fixture.ts";
import type { FrameGate, InputRowState } from "./inputRow.ts";
import type { Translate } from "./i18n.ts";
import { INFERRED_REARM_MS, INFERRED_SETTLE_MS, usePeekReturn, type PeekReturnDeps } from "./usePeekReturn.ts";

type Hook = ReturnType<typeof usePeekReturn>;
type Props = { agent: string; agentStatus: string; chatMounted: boolean };

async function mount(initial: Props, page: Page) {
  let row: InputRowState | null = null;
  let props = initial;
  let paneId = "p1";
  let hook: Hook | null = null;
  const ref = <T,>(current: T) => ({ current });
  const refs = {
    activeRef: ref(true), agentRef: ref<string | null>(initial.agent), coarseRef: ref(false), compositionCommitPendingRef: ref(false),
    composingRef: ref(false), draftHeldForRef: ref<string | null>(null), findOpenRef: ref(false),
    frameGateRef: ref({ reflowing: false } as unknown as FrameGate), lineComposingRef: ref(false), onEndPeekRef: ref(undefined),
    onPeekRef: ref(undefined), paneRef: ref<string | null>("p1"), peekRef: ref(null), receiptRowRef: ref(null), stackRef: ref(null),
    termRef: ref(null), heldRef: ref(false), unsupportedRef: ref(false),
  };
  const inputRowNow = () => row;
  const t = ((key: string) => key) as Translate;
  function Probe() {
    refs.agentRef.current = props.agent;
    hook = usePeekReturn({ ...refs, agent: props.agent, agentStatus: props.agentStatus, chatMounted: props.chatMounted, ended: false, inputRowNow,
      onOpenTerminal: undefined, paneId, peek: null, presented: true, terminalId: "t1", t } as PeekReturnDeps);
    return null;
  }
  await page.render(createElement(Probe));
  const live = (): Hook => { if (hook === null) throw new Error("not rendered"); return hook; };
  return {
    open: () => live().stillOpenRef.current,
    frame: (state: InputRowState) => { row = state; return act(async () => { live().onInputRowFrameRef.current(); }); },
    set: (next: Partial<Props>) => { props = { ...props, ...next }; return page.render(createElement(Probe)); },
    settle: () => act(async () => { await new Promise((done) => setTimeout(done, INFERRED_SETTLE_MS + 60)); }),
    wait: (ms: number) => act(async () => { await new Promise((done) => setTimeout(done, ms)); }),
    send: () => act(async () => { live().settleInferredNow(); }),
    switchPane: () => { refs.paneRef.current = "p2"; },
    showPane: (id: string) => { paneId = id; refs.paneRef.current = id; return page.render(createElement(Probe)); },
    reads: (state: InputRowState) => { row = state; },
    reflow: (reflowing: boolean) => { (refs.frameGateRef.current as { reflowing: boolean }).reflowing = reflowing; },
    dismiss: () => act(async () => { live().setStillOpen(null); }),
    raise: (named: { command: string }) => act(async () => { live().setStillOpen({ pane: "p1", agent: props.agent, command: named.command, named: true, history: undefined }); }),
  };
}

describe("a screen opened over the agent's row outside a peek", () => {
  const pages: Page[] = [];
  const at = (props: Props) => { const page = openPage(); pages.push(page); return mount(props, page); };
  afterEach(async () => { for (const page of pages.splice(0).reverse()) await page.close(); });

  it("holds the next message once Claude's row, seen before, is gone while the chat shows", async () => {
    const pane = await at({ agent: "claude", agentStatus: "done", chatMounted: true });
    await pane.frame("ready");
    expect(pane.open()).toBeNull();
    await pane.frame("gone");
    await pane.settle();
    expect(pane.open()).toEqual({ pane: "p1", agent: "claude", command: "", named: false, history: undefined });
    await pane.frame("ready");
    expect(pane.open()).toBeNull();
  });

  it("holds Codex's covered row the same way", async () => {
    const pane = await at({ agent: "codex", agentStatus: "idle", chatMounted: true });
    await pane.frame("ready");
    await pane.frame("covered");
    await pane.settle();
    expect(pane.open()?.named).toBe(false);
  });

  it("takes no other agent's missing row for a screen: pi's footer rows read gone on an empty editor", async () => {
    const pane = await at({ agent: "pi", agentStatus: "idle", chatMounted: true });
    await pane.frame("ready");
    await pane.frame("gone");
    await pane.settle();
    expect(pane.open()).toBeNull();
  });

  it("needs the row read before on this pane, and the agent at rest", async () => {
    const fresh = await at({ agent: "claude", agentStatus: "done", chatMounted: true });
    await fresh.frame("gone");
    await fresh.settle();
    expect(fresh.open()).toBeNull();
    const blocked = await at({ agent: "claude", agentStatus: "blocked", chatMounted: true });
    await blocked.frame("ready");
    await blocked.frame("gone");
    await blocked.settle();
    expect(blocked.open()).toBeNull();
  });

  it("stays dismissed for the same screen, and comes back for the next one", async () => {
    const pane = await at({ agent: "claude", agentStatus: "done", chatMounted: true });
    await pane.frame("ready");
    await pane.frame("gone");
    await pane.settle();
    expect(pane.open()).not.toBeNull();
    await pane.dismiss();
    await pane.frame("gone");
    await pane.settle();
    expect(pane.open()).toBeNull();
    await pane.frame("ready");
    await pane.frame("gone");
    await pane.settle();
    expect(pane.open()).not.toBeNull();
  });

  it("lets a screen closed while the Terminal lens was up end the dismissed one, so the next screen is held", async () => {
    const pane = await at({ agent: "claude", agentStatus: "done", chatMounted: true });
    await pane.frame("ready");
    await pane.frame("gone");
    await pane.settle();
    await pane.dismiss();
    await pane.set({ chatMounted: false });
    await pane.frame("ready");
    await pane.frame("gone");
    await pane.settle();
    await pane.set({ chatMounted: true });
    await pane.settle();
    expect(pane.open()?.named).toBe(false);
  });

  it("keeps a dismissed peek's notice dismissed: the same screen raises no unnamed one", async () => {
    const pane = await at({ agent: "claude", agentStatus: "done", chatMounted: true });
    await pane.frame("ready");
    await pane.raise({ command: "/config" });
    await pane.frame("gone");
    await pane.settle();
    expect(pane.open()?.command).toBe("/config");
    await pane.dismiss();
    await pane.frame("gone");
    await pane.settle();
    expect(pane.open()).toBeNull();
  });

  it("drops it once the agent works on a turn", async () => {
    const pane = await at({ agent: "claude", agentStatus: "done", chatMounted: true });
    await pane.frame("ready");
    await pane.frame("gone");
    await pane.settle();
    expect(pane.open()).not.toBeNull();
    await pane.set({ agentStatus: "working" });
    expect(pane.open()).toBeNull();
  });

  it("keeps a peek's notice that outlived a turn dismissed for the same screen", async () => {
    const pane = await at({ agent: "claude", agentStatus: "done", chatMounted: true });
    await pane.frame("ready");
    await pane.raise({ command: "/config" });
    await pane.set({ agentStatus: "working" });
    expect(pane.open()?.command).toBe("/config");
    await pane.set({ agentStatus: "done" });
    await pane.dismiss();
    await pane.frame("gone");
    await pane.settle();
    expect(pane.open()).toBeNull();
  });

  it("reads the screen as it stands when the chat comes back by its lens", async () => {
    const pane = await at({ agent: "claude", agentStatus: "done", chatMounted: false });
    await pane.frame("ready");
    await pane.frame("gone");
    await pane.settle();
    expect(pane.open()).toBeNull();
    await pane.set({ chatMounted: true });
    await pane.settle();
    expect(pane.open()?.named).toBe(false);
  });

  it("shows nothing for the covered row a send's redraw leaves before the agent reports working (no flash on a normal send)", async () => {
    const pane = await at({ agent: "codex", agentStatus: "idle", chatMounted: true });
    await pane.frame("ready");
    await pane.frame("covered");
    expect(pane.open()).toBeNull();
    await pane.wait(INFERRED_SETTLE_MS / 2);
    expect(pane.open()).toBeNull();
    await pane.frame("ready");
    await pane.settle();
    expect(pane.open()).toBeNull();
  });

  it("shows nothing when the agent starts working inside the settle time", async () => {
    const pane = await at({ agent: "codex", agentStatus: "idle", chatMounted: true });
    await pane.frame("ready");
    await pane.frame("covered");
    await pane.set({ agentStatus: "working" });
    await pane.settle();
    expect(pane.open()).toBeNull();
  });

  it("still shows the notice once a real screen stays over the row past the settle time", async () => {
    const pane = await at({ agent: "codex", agentStatus: "idle", chatMounted: true });
    await pane.frame("ready");
    await pane.frame("covered");
    expect(pane.open()).toBeNull();
    await pane.settle();
    expect(pane.open()?.named).toBe(false);
  });

  it("holds a send made inside the settle window when the screen came up before it", async () => {
    const pane = await at({ agent: "codex", agentStatus: "idle", chatMounted: true });
    await pane.frame("ready");
    await pane.frame("covered");
    expect(pane.open()).toBeNull();
    await pane.send();
    expect(pane.open()?.named).toBe(false);
  });

  it("keeps a screen that opened just before a resize, and shows it once the frame settles", async () => {
    const pane = await at({ agent: "codex", agentStatus: "idle", chatMounted: true });
    await pane.frame("ready");
    await pane.frame("covered");
    pane.reflow(true);
    await pane.settle();
    expect(pane.open()).toBeNull();
    // no further frame: the timer itself asks again
    pane.reflow(false);
    await pane.settle();
    expect(pane.open()?.named).toBe(false);
  });

  it("asks again when the row cannot be read as the timer fires", async () => {
    const pane = await at({ agent: "codex", agentStatus: "idle", chatMounted: true });
    await pane.frame("ready");
    await pane.frame("covered");
    await pane.frame("unknown");
    await pane.settle();
    expect(pane.open()).toBeNull();
    // readable again with no further frame
    pane.reads("covered");
    await pane.settle();
    expect(pane.open()?.named).toBe(false);
  });

  it("holds a send while the frame reflows or the row cannot be read, but not a quick repeat", async () => {
    const resized = await at({ agent: "codex", agentStatus: "idle", chatMounted: true });
    await resized.frame("ready");
    await resized.frame("covered");
    resized.reflow(true);
    await resized.send();
    expect(resized.open()?.named).toBe(false);
    const unread = await at({ agent: "codex", agentStatus: "idle", chatMounted: true });
    await unread.frame("ready");
    await unread.frame("covered");
    await unread.frame("unknown");
    await unread.send();
    expect(unread.open()?.named).toBe(false);
    const repeat = await at({ agent: "codex", agentStatus: "idle", chatMounted: true });
    await repeat.frame("ready");
    await repeat.send();
    await repeat.frame("covered");
    repeat.reflow(true);
    await repeat.send();
    expect(repeat.open()).toBeNull();
  });

  it("holds a later send over a screen a resize left unread, though a send came just before it", async () => {
    const pane = await at({ agent: "codex", agentStatus: "idle", chatMounted: true });
    await pane.frame("ready");
    await pane.send();
    await pane.frame("covered");
    pane.reflow(true);
    await pane.settle();
    await pane.send();
    expect(pane.open()?.named).toBe(false);
  });

  it("does not let a send in one pane excuse a screen in another", async () => {
    const pane = await at({ agent: "codex", agentStatus: "idle", chatMounted: true });
    await pane.send();
    await pane.showPane("p2");
    await pane.frame("ready");
    await pane.frame("covered");
    await pane.send();
    expect(pane.open()?.pane).toBe("p2");
  });

  it("stops asking about a frame it cannot read, until a readable one comes", async () => {
    const pane = await at({ agent: "codex", agentStatus: "idle", chatMounted: true });
    await pane.frame("ready");
    jest.useFakeTimers();
    try {
      const pass = async (ms: number) => { for (let at = 0; at < ms; at += INFERRED_SETTLE_MS) await act(async () => { jest.advanceTimersByTime(INFERRED_SETTLE_MS); }); };
      await pane.frame("covered");
      pane.reflow(true);
      await pass(INFERRED_REARM_MS + INFERRED_SETTLE_MS * 2);
      expect(jest.getTimerCount()).toBe(0);
      pane.reflow(false);
      await pass(INFERRED_SETTLE_MS * 2);
      expect(pane.open()).toBeNull();
      // picked up with the time it was first covered: unread again, it gets no second run of retries
      await pane.frame("covered");
      pane.reflow(true);
      await pass(INFERRED_SETTLE_MS * 2);
      expect(jest.getTimerCount()).toBe(0);
      pane.reflow(false);
      await pane.frame("covered");
      await pass(INFERRED_SETTLE_MS * 2);
      expect(pane.open()?.named).toBe(false);
    } finally { jest.useRealTimers(); }
  });

  it("lets a quick second send through with no notice: the covered row right after a send is its redraw", async () => {
    const pane = await at({ agent: "codex", agentStatus: "idle", chatMounted: true });
    await pane.frame("ready");
    await pane.send();
    await pane.frame("covered");
    await pane.send();
    expect(pane.open()).toBeNull();
    await pane.frame("ready");
    await pane.settle();
    expect(pane.open()).toBeNull();
  });

  it("raises nothing when the pane changes inside the window", async () => {
    const pane = await at({ agent: "codex", agentStatus: "idle", chatMounted: true });
    await pane.frame("ready");
    await pane.frame("covered");
    pane.switchPane();
    await pane.settle();
    expect(pane.open()).toBeNull();
    await pane.send();
    expect(pane.open()).toBeNull();
  });
});
