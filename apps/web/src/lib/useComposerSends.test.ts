import { expect, it, spyOn } from "bun:test";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { openPage } from "./page.fixture.ts";
import { testTerminal } from "./ghostty/testTerminal.test-support.ts";
import { readFileSync } from "node:fs";
import { claudeMainAtRest } from "./compose.ts";
import { inputRowState, readScreen, readScreenLines } from "./inputRow.ts";
import { paneStorageId } from "../../../../packages/protocol/machines.ts";
import { PendingMessageStore, pendingMessages } from "./pendingMessages.ts";
import { sessionBinding } from "../../../../packages/protocol/live-session.ts";
import { observePaneSessions } from "./liveSessions.ts";
import { paneLifetimes } from "./paneLifetime.ts";
import { composerDraftKey, composerDrafts } from "./composerDraft.ts";
import { useComposerSends, type ComposerSendsDeps } from "./useComposerSends.ts";
import type { HerdrSocket, SubmitDelivery, SubmitResult } from "./ws.ts";
import { currentWaitingSends, forgetWaitingSends, settleWaitingSends, subscribeWaitingSends, waitingKey } from "./sentWaiting.ts";
import type { InteractivePrompt } from "../../../../packages/protocol/protocol.ts";

function savedStorage() {
  const data = new Map<string, string>(), storage = paneLifetimes.paneStorage;
  const spies = [
    spyOn(storage, "getItem").mockImplementation((key) => data.get(key) ?? null),
    spyOn(storage, "setItem").mockImplementation((key, value) => { data.set(key, value); }),
    spyOn(storage, "removeItem").mockImplementation((key) => { data.delete(key); }),
  ];
  return { storage, restore: () => { for (const spy of spies) spy.mockRestore(); } };
}

function sends(pane: string, answer: SubmitResult, shown: string[], extra: Partial<ComposerSendsDeps> = {}) {
  let actions!: ReturnType<typeof useComposerSends>;
  let claudeTarget = extra.claudeTarget;
  if ((extra.agent ?? "claude") === "claude" && claudeTarget === undefined) {
    const item = { pane_id: pane, terminal_id: "term", agent: "claude", agent_session: { agent: "claude", kind: "id", source: "ovis:claude", value: "A", selection: "selected" } };
    observePaneSessions([{ id: "local", snapshot: { herdr_lifetime: "runtime", panes: [item] } }]);
    claudeTarget = sessionBinding(item, "runtime");
  }
  function Composer() {
    const deps: Partial<ComposerSendsDeps> = {
      agent: "claude", claudeTarget: claudeTarget ?? null, paneId: pane, paneRef: { current: pane }, machineId: "local", queueOwner: paneStorageId("local", pane),
      socketRef: { current: { connected: true } as HerdrSocket }, sessionRef: { current: null }, pendingScopeRef: { current: "scope" },
      heldRef: { current: false }, secretRef: { current: null }, observeRef: { current: false }, draftHeldForRef: { current: null },
      stillOpenRef: { current: null }, stillOpenNotedRef: { current: false }, chatNavigation: { current: 0 }, setChatLocalSend: () => {},
      ended: false, heldByOpenQueue: false, answering: null, answerPending: false, pendingAnswer: null, settings: { autoSendQueued: false },
      noteSent: (_pane, text) => { shown.push(text); },
      submitComposerMessage: () => Promise.resolve(answer),
      ...extra,
    };
    actions = useComposerSends(deps as ComposerSendsDeps);
    return null;
  }
  renderToStaticMarkup(createElement(Composer));
  return actions;
}

it("targets native and pending sends to the selected Codex thread and ignores old receipts on resume", async () => {
  const pane = "codex-target", shown: string[] = [];
  const observe = (selection: string) => {
    const item = { pane_id: pane, terminal_id: "term", agent: "codex", agent_session: { agent: "codex", kind: "id", source: "ovis:codex", value: "thread", selection } };
    observePaneSessions([{ id: "local", snapshot: { herdr_lifetime: "runtime", panes: [item] } }]);
    return sessionBinding(item, "runtime");
  };
  const target = observe("first");
  if (!target) throw new Error("Missing target for a confirmed Codex selection");
  const calls: [string, SubmitDelivery, string | undefined][] = [];
  const late = Promise.withResolvers<SubmitResult>();
  const make = (agentStatus: "idle" | "working") => sends(pane, { ok: true }, shown, {
    agent: "codex", agentStatus, codexTarget: target, settings: { autoSendQueued: true },
    submitComposerMessage: (text, delivery, _clear, _anyway, _id, _generation, _agentOnly, _hold, _command, selection) => {
      calls.push([text, delivery, selection?.expectedTarget]);
      return text === "late" ? late.promise : Promise.resolve({ ok: false, code: "session_target_unsupported", message: "no target" });
    },
  });
  try {
    const idle = make("idle");
    expect(await idle.composerSend("hello")).toContain("terminal");
    await idle.composerSend("/plan");
    await idle.composerSend("/plan later");
    await idle.composerSend("/new");
    await idle.composerSend("see @file");
    await idle.composerSend("draft", "draft");
    await idle.composerSend("hold", undefined, false, false, false, true);
    await make("working").composerSend("queue");
    await make("working").composerSend("see @file");
    const pending = idle.composerSend("late");
    observe("resumed");
    late.resolve({ ok: true });
    expect(await pending).toBe(true);
    expect(await idle.composerSend("stale")).not.toBe(true);
    expect(shown).toEqual([]);
    expect(calls).toEqual([
      ["hello", "immediate", target], ["/plan", "immediate", target], ["/plan later", "immediate", undefined],
      ["/new", "immediate", undefined], ["see @file", "immediate", undefined], ["draft", "immediate", undefined],
      ["hold", "hold", target], ["queue", { queueAgent: "codex" }, target], ["see @file", "queue", target], ["late", "immediate", target],
    ]);
  } finally { observePaneSessions([{ id: "local", snapshot: { panes: [] } }]); }
});

it("an offline uncertain display dismissal sends no pending action, submit or draft restore", async () => {
  const connected = false;
  const saved = savedStorage();
  const pane = `dismiss-${connected}`, owner = paneStorageId("local", pane);
  const wire: unknown[] = [], shown: string[] = [];
  const socket = { connected, pendingAction: (...args: unknown[]) => { wire.push(args); throw new Error("an offline dismissal must never call the backend"); } } as unknown as HerdrSocket;
  const key = `ovis:composer-draft:${owner}`;
  composerDrafts.set(key, "keep my existing draft", "replace");
  const pending = { id: `display-${connected}`, request_id: 7, text: "/thinking high", state: "uncertain" as const, created_at: "2026-11-17T00:00:00Z" };
  pendingMessages.accept(owner, pending, "scope");
  expect(pendingMessages.read(owner)[0]!.serverOwned).toBe(true);
  try {
    const actions = sends(pane, { ok: true }, shown, { agent: "pi", socketRef: { current: socket }, submitComposerMessage: (...args) => { wire.push(args); return Promise.resolve({ ok: true }); } });
    await actions.actOnPending(pending.id, "dismiss");
    await actions.actOnPending(pending.id, "steer");
    expect(wire).toEqual([]); expect(shown).toEqual([]);
    expect(composerDrafts.read(key).text).toBe("keep my existing draft");
    expect(pendingMessages.read(owner)).toEqual([]);
    expect(new PendingMessageStore(() => saved.storage).read(owner)).toEqual([]);
    // a connection that lists the ID again holds the bridge's record: only the bridge can settle it
    pendingMessages.publish(owner, [pending], [], "next-scope");
    expect(pendingMessages.read(owner)).toMatchObject([{ id: pending.id, serverOwned: true }]);
  } finally { composerDrafts.set(key, "", "replace"); saved.restore(); }
});

it("a live owner's uncertain dismissal asks the bridge to dismiss it, never as a withdrawal, a submit or a draft restore", async () => {
  const saved = savedStorage(), pane = "dismiss-live", owner = paneStorageId("local", pane), key = `ovis:composer-draft:${owner}`;
  const wire: unknown[] = [], shown: string[] = [];
  const pending = { id: "live-uncertain", request_id: 9, text: "/thinking high", state: "uncertain" as const, created_at: "2026-11-17T00:00:00Z" };
  composerDrafts.set(key, "keep my existing draft", "replace");
  pendingMessages.accept(owner, pending, "scope");
  // The bridge's discard of an uncertain record is its "dismissed" outcome, which also frees the pane's queue.
  const socket = { connected: true, on: () => () => {}, pendingAction: (...args: unknown[]) => {
    wire.push(args);
    pendingMessages.publish(owner, [], [{ id: pending.id, outcome: "dismissed" }], "scope");
    return Promise.resolve({ ok: true });
  } } as unknown as HerdrSocket;
  try {
    const actions = sends(pane, { ok: true }, shown, { socketRef: { current: socket }, submitComposerMessage: (...args) => { wire.push(args); return Promise.resolve({ ok: true }); } });
    await actions.actOnPending(pending.id, "dismiss");
    expect(wire).toEqual([[pane, pending.id, "discard", 0, false]]); expect(shown).toEqual([]);
    expect(composerDrafts.read(key).text).toBe("keep my existing draft");
    expect(pendingMessages.read(owner)).toEqual([]);
  } finally { composerDrafts.set(key, "", "replace"); saved.restore(); }
});

it.each(["pending_uncertain", "pending_not_found"])("a live owner's dismissal the bridge refuses with %s hides the copy until the bridge lists that record again", async (code) => {
  const saved = savedStorage(), pane = `dismiss-refused-${code}`, owner = paneStorageId("local", pane), wire: unknown[] = [];
  const pending = { id: `refused-${code}`, request_id: 10, text: "question", state: "uncertain" as const, created_at: "2026-11-17T00:00:00Z" };
  pendingMessages.accept(owner, pending, "scope");
  const socket = { connected: true, on: () => () => {}, pendingAction: (...args: unknown[]) => { wire.push(args); return Promise.resolve({ ok: false, code, message: "refused" }); } } as unknown as HerdrSocket;
  try {
    await sends(pane, { ok: true }, [], { socketRef: { current: socket } }).actOnPending(pending.id, "dismiss");
    expect(wire).toEqual([[pane, pending.id, "discard", 0, false]]);
    expect(pendingMessages.read(owner)).toEqual([]);
    expect(new PendingMessageStore(() => saved.storage).read(owner)).toEqual([]);
    pendingMessages.publish(owner, [pending], [], "scope");
    expect(pendingMessages.read(owner)).toMatchObject([{ id: pending.id, serverOwned: true }]);
  } finally { saved.restore(); }
});

it.each(["disconnected", "not_transmitted"])("a live owner's dismissal whose connection ends before the bridge answers (%s) hides only this page's copy", async (code) => {
  const saved = savedStorage(), pane = `dismiss-dropped-${code}`, owner = paneStorageId("local", pane), wire: unknown[] = [];
  const pending = { id: `dropped-${code}`, request_id: 11, text: "question", state: "uncertain" as const, created_at: "2026-11-17T00:00:00Z" };
  pendingMessages.accept(owner, pending, "scope");
  const socket = { connected: true, on: () => () => {}, pendingAction: (...args: unknown[]) => {
    wire.push(args);
    pendingMessages.suspend(owner, "scope");
    return Promise.resolve({ ok: false, code, message: "the connection dropped" });
  } } as unknown as HerdrSocket;
  try {
    await sends(pane, { ok: true }, [], { socketRef: { current: socket } }).actOnPending(pending.id, "dismiss");
    expect(wire).toEqual([[pane, pending.id, "discard", 0, false]]);
    expect(pendingMessages.read(owner)).toEqual([]);
    expect(new PendingMessageStore(() => saved.storage).read(owner)).toEqual([]);
  } finally { saved.restore(); }
});

it("a dismissal whose pane moved while it waited, and whose connection then ended, hides the copy under the pane's new ID", async () => {
  const saved = savedStorage(), pane = "dismiss-moved", owner = paneStorageId("local", pane), moved = paneStorageId("local", "dismiss-moved-to"), wire: unknown[] = [];
  const pending = { id: "moved-uncertain", request_id: 13, text: "question", state: "uncertain" as const, created_at: "2026-11-17T00:00:00Z" };
  pendingMessages.accept(owner, pending, "scope");
  const socket = { connected: true, on: () => () => {}, pendingAction: (...args: unknown[]) => {
    wire.push(args);
    pendingMessages.move(owner, moved);
    pendingMessages.suspend(owner, "scope");
    return Promise.resolve({ ok: false, code: "disconnected", message: "the connection dropped" });
  } } as unknown as HerdrSocket;
  try {
    await sends(pane, { ok: true }, [], { socketRef: { current: socket } }).actOnPending(pending.id, "dismiss");
    expect(wire).toEqual([[pane, pending.id, "discard", 0, false]]);
    expect(pendingMessages.read(owner)).toEqual([]);
    expect(pendingMessages.read(moved)).toEqual([]);
    expect(new PendingMessageStore(() => saved.storage).read(moved)).toEqual([]);
  } finally { saved.restore(); }
});

it("another tab's dismissal of its uncertain copy leaves this tab's live row with Edit, Send now and Discard, and its updates", async () => {
  const saved = savedStorage(), pane = "dismiss-other-tab", owner = paneStorageId("local", pane), wire: unknown[] = [];
  const live = { id: "live-queued", request_id: 12, text: "run the tests", state: "queued" as const, created_at: "2026-11-17T00:00:00Z" };
  pendingMessages.publish(owner, [live], [], "scope");
  const otherTab = new PendingMessageStore(() => paneLifetimes.paneStorage);
  expect(otherTab.read(owner).map((row) => row.state)).toEqual(["uncertain"]);
  expect(otherTab.dismissCopy(owner, live.id)).toBe(true);
  expect(otherTab.read(owner)).toEqual([]);
  pendingMessages.refresh(owner);
  const socket = { connected: true, on: () => () => {}, pendingAction: (...args: unknown[]) => { wire.push(args); return Promise.resolve({ ok: true }); } } as unknown as HerdrSocket;
  try {
    expect(pendingMessages.read(owner)).toMatchObject([{ id: live.id, state: "queued", serverOwned: true }]);
    const actions = sends(pane, { ok: true }, [], { socketRef: { current: socket } });
    for (const action of ["edit", "steer", "discard"] as const) await actions.actOnPending(live.id, action);
    expect(wire).toEqual([[pane, live.id, "discard", 0, true], [pane, live.id, "steer", 0, false, expect.any(Function)], [pane, live.id, "discard", 0, false]]);
    pendingMessages.publish(owner, [{ ...live, state: "held", error: { code: "agent_blocked", message: "waits for Send now" } }], [], "scope");
    expect(pendingMessages.read(owner)).toMatchObject([{ id: live.id, state: "held", serverOwned: true }]);
    otherTab.refresh(owner);
    expect(otherTab.read(owner)).toEqual([]);
  } finally { pendingMessages.publish(owner, [], [{ id: live.id, outcome: "discarded" }], "scope"); saved.restore(); }
});

it("display-only intent never turns into a queue discard after an uncertain row changes", async () => {
  const saved = savedStorage(), pane = "dismiss-race", owner = paneStorageId("local", pane), wire: unknown[] = [];
  const pending = { id: "changed-row", request_id: 8, text: "question", state: "uncertain" as const, created_at: "2026-11-17T00:00:00Z" };
  pendingMessages.accept(owner, pending, "scope");
  // The user's click came from an uncertain display; a publish arrived before its handler.
  pendingMessages.accept(owner, { ...pending, state: "queued" }, "scope");
  const socket = { connected: true, pendingAction: (...args: unknown[]) => { wire.push(args); return Promise.resolve({ ok: true }); } } as unknown as HerdrSocket;
  try {
    await sends(pane, { ok: true }, [], { socketRef: { current: socket } }).actOnPending(pending.id, "dismiss");
    expect(wire).toEqual([]);
    expect(pendingMessages.read(owner)).toMatchObject([{ id: pending.id, state: "queued" }]);
  } finally { pendingMessages.publish(owner, [], [{ id: pending.id, outcome: "discarded" }], "scope"); saved.restore(); }
});

const waiting = "Waiting for 2 background agents to finish";
const idleBox = ["─".repeat(40), "❯", "─".repeat(40)];
const closedClaude = readFileSync(new URL("../../../host/fixtures/claude-rewind-2.1.304-closed-40.txt", import.meta.url), "utf8");

it("refuses composer choices and confirmation while the answered card waits for its next read", async () => {
  const prompt: InteractivePrompt = {
    id: "answered", agent: "claude", kind: "question", title: "Question", question: "Which store?",
    body: null, options: [{ label: "Redis", description: null }], multi_select: false, custom_option_index: null,
  };
  const answers: unknown[] = [], picks: unknown[] = [], messages: string[] = [];
  const actions = sends("answered-pane", { ok: true }, [], {
    answering: prompt, answerPending: true,
    pendingAnswer: { pane: "answered-pane", promptId: prompt.id, answer: { option_index: 0 } },
    answerPanePrompt: async (answer) => { answers.push(answer); },
    setPendingAnswer: (pick) => { picks.push(pick); },
    submitComposerMessage: (text) => { messages.push(text); return Promise.resolve({ ok: true }); },
    t: (key) => key,
  });
  expect(await actions.composerSend("1")).not.toBe(true);
  expect(actions.waitingAnswer).toBeNull();
  expect(answers).toEqual([]);
  expect(picks).toEqual([]);
  expect(messages).toEqual([]);
});

for (const autoSendQueued of [false, true]) {
  it.each([
    ["wrapped running turn", [
      "✻ Investigating the authentication flow further… (3m 35s · ↓ 4.8k tokens) · esc to interrupt",
      waiting, ...idleBox,
    ], false],
    ["spinner above thirteen agents", [
      "✻ Investigating… (3m 35s · ↓ 4.8k tokens)",
      ...Array.from({ length: 13 }, (_, index) => `◯ background-agent-${index}`),
      waiting, ...idleBox,
    ], false],
    ["short duration", ["✻ Investigating… (3s)", waiting, ...idleBox], false],
    ["duration without ellipsis", ["✻ Investigating (3s)", waiting, ...idleBox], false],
    ["compaction", ["✻ Compacting conversation… (3s)", waiting, ...idleBox], false],
    ["idle footer", [waiting, ...closedClaude.trimEnd().split("\n")], true],
    ["plain idle", [waiting, ...idleBox], true],
    ["idle without waiting evidence", [...idleBox], false],
    ["permission dialog", [waiting, "Do you want to proceed?", "❯ 1. Yes", "  2. No", "esc to cancel"], false],
  ] as const)(`Claude %s chooses safe delivery with autoSendQueued=${autoSendQueued}`, async (_name, rows, immediate) => {
    using term = await testTerminal({ cols: 40, rows: 60, scrollback: 0 });
    await new Promise<void>((resolve) => term.write(rows.join("\r\n"), resolve));
    const shown: string[] = [], deliveries: SubmitDelivery[] = [];
    const actions = sends("claude-at-rest", { ok: true }, shown, {
      agentStatus: "working",
      settings: { autoSendQueued },
      inputAtRest: () => {
        const screen = readScreen(term.buffer.active, term.cols, term.rows);
        return claudeMainAtRest(inputRowState("claude", screen), readScreenLines(term.buffer.active, term.rows) ?? []);
      },
      submitComposerMessage: (_text, delivery) => {
        deliveries.push(delivery);
        return Promise.resolve({ ok: true });
      },
    });
    expect(await actions.composerSend("follow up")).toBe(true);
    expect(deliveries).toEqual([autoSendQueued ? { queueAgent: "claude" } : immediate ? "immediate" : "hold"]);
  });
}

it.each([
  ["unconfirmed", { ok: true, unconfirmed: true } as const],
  ["confirmed", { ok: true } as const],
])("a composer send the bridge answered %s keeps its text only while nothing confirmed it", async (kind, answer) => {
  const saved = savedStorage();
  const pane = `legacy-send-${kind}`, owner = paneStorageId("local", pane), shown: string[] = [];
  try {
    const result = await sends(pane, answer, shown).composerSend("deploy the fix");
    expect(result).toBe(true);
    if (kind === "unconfirmed") {
      expect(pendingMessages.read(owner)).toMatchObject([{ text: "deploy the fix", state: "uncertain", serverOwned: false, error: { code: "submit_unconfirmed" } }]);
      expect(new PendingMessageStore(() => saved.storage).read(owner)).toMatchObject([{ text: "deploy the fix", state: "uncertain" }]);
      expect(shown).toEqual([]);
    } else {
      expect(pendingMessages.read(owner)).toEqual([]);
      expect(shown).toEqual(["deploy the fix"]);
    }
  } finally {
    for (const message of pendingMessages.read(owner)) pendingMessages.removeCopy(owner, message.id);
    saved.restore();
  }
});

it.each([
  ["unconfirmed", { ok: true, unconfirmed: true } as const],
  ["confirmed", { ok: true, typedNow: true } as const],
  ["replayed", { ok: true } as const],
])("Send now of a held copy the bridge answered %s removes its recovery row only on a receipt", async (kind, answer) => {
  const saved = savedStorage();
  const pane = `legacy-held-${kind}`, owner = paneStorageId("local", pane), key = waitingKey("local", pane), shown: string[] = [];
  const message = { id: `held-${kind}`, request_id: 1, text: "held follow-up", state: "held" as const, created_at: "2026-10-28T00:00:00Z" };
  try {
    new PendingMessageStore(() => saved.storage).accept(owner, message, "earlier");
    // the bridge's held receipt proves it untyped for this page: only then is a saved held copy sent again
    pendingMessages.publish(owner, [], [{ id: message.id, outcome: "held", resumed: true, until: Date.now() + 60_000 }], "receipt");
    expect(pendingMessages.read(owner)).toMatchObject([{ id: message.id, state: "held", serverOwned: false }]);
    await sends(pane, answer, shown, { agent: "pi", pendingScopeRef: { current: "now" } }).actOnPending(message.id, "steer");
    if (kind === "unconfirmed") {
      expect(pendingMessages.read(owner)).toMatchObject([{ id: message.id, text: "held follow-up", state: "uncertain", error: { code: "submit_unconfirmed" } }]);
      expect(new PendingMessageStore(() => saved.storage).read(owner)).toMatchObject([{ id: message.id, state: "uncertain" }]);
      expect(shown).toEqual([]);
      expect(currentWaitingSends(key)).toEqual([]);
    } else {
      expect(pendingMessages.read(owner)).toEqual([]);
      expect(shown).toEqual(["held follow-up"]);
      if (kind === "confirmed") expect(currentWaitingSends(key)).toMatchObject([{ text: "held follow-up" }]);
      else expect(currentWaitingSends(key)).toEqual([]);
    }
  } finally {
    forgetWaitingSends(key);
    pendingMessages.removeCopy(owner, message.id);
    saved.restore();
  }
});

it.each(["refusal", "rejection"] as const)("a connection %s leaves no waiting line", async (kind) => {
  const pane = `closed-${kind}`, key = waitingKey("local", pane);
  const error = new Error("herdr closed the connection before answering agent.prompt");
  const actions = sends(pane, { ok: false, code: "closed", message: error.message }, [], {
    setPromptRefresh: () => {},
    submitComposerMessage: () => kind === "rejection" ? Promise.reject(error) : Promise.resolve({ ok: false, code: "closed", message: error.message }),
  });
  try {
    if (kind === "rejection") await expect(actions.composerSend("not typed yet")).rejects.toBe(error);
    else expect(await actions.composerSend("not typed yet")).not.toBe(true);
    expect(currentWaitingSends(key)).toEqual([]);
  } finally { forgetWaitingSends(key); }
});

it("records a confirmed send for its original pane after navigation without following the new pane", async () => {
  const pane = "receipt-original", key = waitingKey("local", pane), paneRef = { current: pane };
  let follow = 0;
  const { promise: receipt, resolve: release } = Promise.withResolvers<SubmitResult>();
  const actions = sends(pane, { ok: true }, [], { paneRef, setChatLocalSend: () => { follow++; }, submitComposerMessage: () => receipt });
  const result = actions.composerSend("from original pane");
  paneRef.current = "another-pane";
  release({ ok: true });
  try {
    expect(await result).toBe(true);
    expect(currentWaitingSends(key)).toMatchObject([{ text: "from original pane" }]);
    // followed once, as it was sent from the original pane: the receipt, after the navigation, does not follow again
    expect(follow).toBe(1);
  } finally { forgetWaitingSends(key); }
});

it("shows the message as sent before the PC's receipt, restamps it on the receipt and takes it back on a refusal", async () => {
  const pane = "optimistic", key = waitingKey("local", pane);
  const first = Promise.withResolvers<SubmitResult>(), second = Promise.withResolvers<SubmitResult>(), third = Promise.withResolvers<SubmitResult>();
  const receipts = [first, second, third];
  let follows = 0;
  const actions = sends(pane, { ok: true }, [], { setChatLocalSend: () => { follows++; }, submitComposerMessage: () => receipts.shift()!.promise });
  try {
    const a = actions.composerSend("shown at once");
    // no receipt yet: the chat already has the bubble, and has followed it down
    expect(currentWaitingSends(key)).toMatchObject([{ text: "shown at once" }]);
    expect(follows).toBe(1);
    first.resolve({ ok: true, sendingAt: new Date(5000).toISOString() });
    expect(await a).toBe(true);
    expect(currentWaitingSends(key)).toHaveLength(1);
    expect(currentWaitingSends(key)[0]?.after?.pcFloor).toBe(5000);
    expect(follows).toBe(1);
    forgetWaitingSends(key);

    const b = actions.composerSend("refused");
    expect(currentWaitingSends(key)).toMatchObject([{ text: "refused" }]);
    second.resolve({ ok: false, code: "agent_blocked", message: "waiting" });
    expect(await b).not.toBe(true);
    expect(currentWaitingSends(key)).toEqual([]);

    const c = actions.composerSend("lost connection");
    expect(currentWaitingSends(key)).toMatchObject([{ text: "lost connection" }]);
    third.reject(new Error("closed"));
    await expect(c).rejects.toThrow("closed");
    expect(currentWaitingSends(key)).toEqual([]);
  } finally { forgetWaitingSends(key); }
});

it("takes the shown message back when the receipt says it was queued, unconfirmed or replayed", async () => {
  const pane = "optimistic-not-typed", key = waitingKey("local", pane);
  const pendingRow = { id: "p1", created_at: "2026-01-01T00:00:00Z", request_id: "r1", agent_only: false, state: "queued" } as const;
  try {
    for (const answer of [{ ok: true, pending: pendingRow }, { ok: true, unconfirmed: true }, { ok: true, replayed: true }] as SubmitResult[]) {
      const receipt = Promise.withResolvers<SubmitResult>();
      const actions = sends(pane, { ok: true }, [], { submitComposerMessage: () => receipt.promise });
      const result = actions.composerSend("maybe typed");
      expect(currentWaitingSends(key)).toMatchObject([{ text: "maybe typed" }]);
      receipt.resolve(answer);
      await result;
      expect(currentWaitingSends(key), JSON.stringify(answer)).toEqual([]);
    }
  } finally { forgetWaitingSends(key); }
});

it("takes the shown message back when the conversation selected changed before the receipt", async () => {
  const pane = "optimistic-selection", key = waitingKey("local", pane);
  const receipt = Promise.withResolvers<SubmitResult>();
  const actions = sends(pane, { ok: true }, [], { submitComposerMessage: () => receipt.promise });
  try {
    const result = actions.composerSend("to the old conversation");
    expect(currentWaitingSends(key)).toMatchObject([{ text: "to the old conversation" }]);
    const item = { pane_id: pane, terminal_id: "term", agent: "claude", agent_session: { agent: "claude", kind: "id", source: "ovis:claude", value: "B", selection: "selected" } };
    observePaneSessions([{ id: "local", snapshot: { herdr_lifetime: "runtime", panes: [item] } }]);
    receipt.resolve({ ok: true });
    await result;
    expect(currentWaitingSends(key)).toEqual([]);
  } finally { forgetWaitingSends(key); }
});

it("settles a turn that arrived before the receipt once the receipt's stamp is applied", async () => {
  const pane = "optimistic-early-turn", key = waitingKey("local", pane);
  const clock = spyOn(Date, "now").mockReturnValue(5000);
  const receipt = Promise.withResolvers<SubmitResult>();
  let announced = 0;
  const stop = subscribeWaitingSends(() => { announced++; });
  try {
    const result = sends(pane, { ok: true }, [], { submitComposerMessage: () => receipt.promise }).composerSend("early turn");
    // the PC's clock is behind this browser's: its turn is dated before the browser's send, so no baseline-free match
    const turn = { role: "user" as const, ts: new Date(4000).toISOString(), parts: [{ kind: "text" as const, text: "early turn" }] };
    settleWaitingSends(key, [turn]);
    expect(currentWaitingSends(key)).toHaveLength(1);
    const before = announced;
    receipt.resolve({ ok: true, sendingAt: new Date(3000).toISOString() });
    expect(await result).toBe(true);
    // the restamp announces, which settles the chat's turns again under the stamped baseline
    expect(announced).toBeGreaterThan(before);
    settleWaitingSends(key, [turn]);
    expect(currentWaitingSends(key)).toEqual([]);
  } finally { stop(); clock.mockRestore(); forgetWaitingSends(key); }
});

it("a queued follow-up the bridge typed at once waits in the chat and follows it, as a send at once", async () => {
  const pane = "queued-typed-at-once", key = waitingKey("local", pane), shown: string[] = [];
  let follows = 0;
  const actions = sends(pane, { ok: true, typedNow: true }, shown, {
    agentStatus: "working", inputAtRest: () => false, settings: { autoSendQueued: true },
    setChatLocalSend: () => { follows++; },
    submitComposerMessage: (_text, delivery) => { expect(delivery).toEqual({ queueAgent: "claude" }); return Promise.resolve({ ok: true, typedNow: true }); },
  });
  try {
    expect(await actions.composerSend("then list the tests")).toBe(true);
    expect(currentWaitingSends(key)).toMatchObject([{ text: "then list the tests" }]);
    expect(follows).toBe(1);
    expect(shown).toEqual(["then list the tests"]);
  } finally { forgetWaitingSends(key); }
});

it("a queued follow-up answered ok with no row and no typed-now mark is no waiting message", async () => {
  const pane = "queued-replayed", key = waitingKey("local", pane), shown: string[] = [];
  let follows = 0;
  const actions = sends(pane, { ok: true }, shown, {
    agentStatus: "working", inputAtRest: () => false, settings: { autoSendQueued: true },
    setChatLocalSend: () => { follows++; },
  });
  try {
    expect(await actions.composerSend("discarded follow-up")).toBe(true);
    expect(currentWaitingSends(key)).toEqual([]);
    expect(follows).toBe(0);
    expect(shown).toEqual([]);
  } finally { forgetWaitingSends(key); }
});

it("timestamps a send before the receipt so a turn written during the request settles it", async () => {
  const pane = "receipt-time", key = waitingKey("local", pane);
  const clock = spyOn(Date, "now").mockReturnValue(1000);
  const { promise, resolve } = Promise.withResolvers<SubmitResult>();
  try {
    const result = sends(pane, { ok: true }, [], { submitComposerMessage: () => promise }).composerSend("written before receipt");
    clock.mockReturnValue(3000);
    resolve({ ok: true });
    expect(await result).toBe(true);
    expect(currentWaitingSends(key)[0]?.at).toBe(1000);
    settleWaitingSends(key, [{ role: "user", ts: new Date(2000).toISOString(), parts: [{ kind: "text", text: "written before receipt" }] }]);
    expect(currentWaitingSends(key)).toEqual([]);
  } finally { clock.mockRestore(); forgetWaitingSends(key); }
});

it("Send it sends the named draft over itself, only at once and never as an answer", async () => {
  const calls: Array<[string, SubmitDelivery, string | undefined]> = [], shown: string[] = [];
  const t = (text: string) => text;
  const submitComposerMessage = (text: string, delivery: SubmitDelivery, clearDraft?: string) => {
    calls.push([text, delivery, clearDraft]);
    return Promise.resolve({ ok: true } as const);
  };
  const prompt: InteractivePrompt = {
    id: "menu", agent: "claude", kind: "question", title: "Question", question: "?", body: null,
    options: [{ label: "Yes", description: null }], multi_select: false, custom_option_index: null,
  };
  expect(await sends("send-it", { ok: true }, shown, { t, agentStatus: "idle", submitComposerMessage }).composerSend("fix the tests", "fix the tests")).toBe(true);
  expect(calls).toEqual([["fix the tests", "immediate", "fix the tests"]]);
  const working = await sends("send-it", { ok: true }, shown, { t, agentStatus: "working", inputAtRest: () => false, submitComposerMessage })
    .composerSend("fix the tests", "fix the tests");
  expect(typeof working).toBe("string");
  expect(calls).toHaveLength(1);
  const blocked = await sends("send-it", { ok: true }, shown, { t, answering: prompt, submitComposerMessage })
    .composerSend("1", "1");
  expect(typeof blocked).toBe("string");
  expect(calls).toHaveLength(1);
  expect(await sends("send-it", { ok: true }, shown, { t, agentStatus: "working", inputAtRest: () => false, submitComposerMessage })
    .composerSend("my new message", "fix the tests")).toBe(true);
  expect(calls).toEqual([["fix the tests", "immediate", "fix the tests"], ["my new message", "hold", undefined]]);
});

it("Send it and Take it back on a withheld paste are never an answer to an open menu, and keep their way out after a refusal", async () => {
  const calls: unknown[][] = [], answers: unknown[] = [];
  const prompt: InteractivePrompt = {
    id: "menu", agent: "claude", kind: "question", title: "Question", question: "?", body: null,
    options: [{ label: "Yes", description: null }], multi_select: false, custom_option_index: null,
  };
  const submitComposerMessage = ((...args: unknown[]) => { calls.push(args); return Promise.resolve({ ok: false, code: "agent_blocked", message: "Claude is waiting for an answer in the terminal." } as const); }) as ComposerSendsDeps["submitComposerMessage"];
  for (const action of ["send", "take_back"] as const) {
    const result = await sends("withheld-open", { ok: true }, [], { answering: prompt, answerPanePrompt: async (answer) => { answers.push(answer); }, submitComposerMessage, t: (text) => text })
      .composerSend("1", undefined, false, false, false, false, action);
    expect(result).toMatchObject({ withheld: "1" });
  }
  expect(answers).toEqual([]);
  expect(calls.map((call) => [call[0], call[1], call[10]])).toEqual([["1", "immediate", "send"], ["1", "immediate", "take_back"]]);
});

// Alt+Enter: held in the queued list for its row's Send now, whatever automatic sending says and also at rest;
// the socket refuses it on a PC that cannot hold one, never queuing it to go on its own
it.each([
  ["working, automatic sending on", { agentStatus: "working", inputAtRest: (): boolean => false, settings: { autoSendQueued: true } }, { queueAgent: "claude" }],
  ["working, automatic sending off", { agentStatus: "working", inputAtRest: (): boolean => false, settings: { autoSendQueued: false } }, "hold"],
  ["idle", { agentStatus: "idle", settings: { autoSendQueued: true } }, "immediate"],
  ["working with Claude's box at rest", { agentStatus: "working", inputAtRest: (): boolean => true, settings: { autoSendQueued: true } }, { queueAgent: "claude" }],
] as const)("a hold while %s goes as held, never queued or sent at once", async (_name, extra, plain) => {
  const calls: unknown[][] = [];
  const submitComposerMessage = ((...args: unknown[]) => { calls.push(args); return Promise.resolve({ ok: true } as const); }) as ComposerSendsDeps["submitComposerMessage"];
  const deps: Partial<ComposerSendsDeps> = { ...extra, submitComposerMessage };
  expect(await sends("hold-pane", { ok: true }, [], deps).composerSend("for later", undefined, false, false, false, true)).toBe(true);
  expect(await sends("hold-pane", { ok: true }, [], deps).composerSend("for later")).toBe(true);
  expect(calls.map((call) => [call[1], call[2], call[7]])).toEqual([["hold", undefined, true], [plain, undefined, false]]);
});

it("a hold is never an answer to an open menu, nor stopped by a screen a peek left open, since nothing is typed", async () => {
  const calls: unknown[][] = [], answers: unknown[] = [];
  const prompt: InteractivePrompt = {
    id: "menu", agent: "claude", kind: "question", title: "Question", question: "?", body: null,
    options: [{ label: "Yes", description: null }], multi_select: false, custom_option_index: null,
  };
  const submitComposerMessage = ((...args: unknown[]) => { calls.push(args); return Promise.resolve({ ok: true } as const); }) as ComposerSendsDeps["submitComposerMessage"];
  const open = { pane: "hold-open", agent: "claude", command: "/usage", named: true, history: undefined };
  expect(await sends("hold-open", { ok: true }, [], { answering: prompt, answerPanePrompt: async (answer) => { answers.push(answer); }, submitComposerMessage, t: (text) => text })
    .composerSend("1", undefined, false, false, false, true)).toBe(true);
  expect(await sends("hold-open", { ok: true }, [], { stillOpenRef: { current: open }, stillOpenNote: () => "still open", submitComposerMessage })
    .composerSend("after the peek", undefined, false, false, false, true)).toBe(true);
  expect(answers).toEqual([]);
  expect(calls.map((call) => [call[0], call[1], call[7]])).toEqual([["1", "hold", true], ["after the peek", "hold", true]]);
});

it("a hold a PC too old to hold refuses keeps the draft with the reason", async () => {
  const result = await sends("hold-old", { ok: false, code: "pending_hold_unsupported", message: "Update this PC to hold messages. Nothing was sent." }, [], { agentStatus: "working", settings: { autoSendQueued: true } })
    .composerSend("for later", undefined, false, false, false, true);
  expect(result).toBe("Update this PC to hold messages. Your draft stayed here.");
});

it.each([[true, ["steer"]], [false, []]] as const)("a queued send with now=%p steers its own row", async (now, expected) => {
  const saved = savedStorage();
  const pane = `send-now-${now}`, owner = paneStorageId("local", pane), actions: string[] = [];
  const pending = { id: `row-${now}`, request_id: 1, text: "stop and run the tests", state: "held" as const, created_at: "2026-11-05T00:00:00Z" };
  const socket = {
    connected: true,
    on: () => () => {},
    pendingAction: (paneId: string, id: string, action: string) => {
      if (paneId === pane && id === pending.id) actions.push(action);
      return Promise.resolve({ ok: true });
    },
  } as unknown as HerdrSocket;
  const { promise: steered, resolve: settled } = Promise.withResolvers<void>();
  try {
    const result = await sends(pane, { ok: true }, [], {
      agentStatus: "working", inputAtRest: () => false, socketRef: { current: socket },
      submitComposerMessage: () => { pendingMessages.accept(owner, pending, "scope"); return Promise.resolve({ ok: true, pending }); },
      submitRetention: { retain: () => () => { settled(); } } as unknown as ComposerSendsDeps["submitRetention"],
    }).composerSend(pending.text, undefined, false, false, now);
    expect(result).toBe(true);
    if (now) await steered;
    expect(actions).toEqual([...expected]);
  } finally {
    pendingMessages.removeCopy(owner, pending.id);
    saved.restore();
  }
});

// Alt+Enter's row stays held as its receipt left it: nothing steers it, with automatic sending on; only its Send now does
it("a hold leaves its held row waiting for Send now, then Send now sends it", async () => {
  const saved = savedStorage();
  const pane = "hold-row", owner = paneStorageId("local", pane), actions: string[] = [], deliveries: unknown[] = [];
  const pending = { id: "held-row", request_id: 1, text: "after this turn", state: "held" as const, created_at: "2026-11-09T00:00:00Z" };
  const socket = {
    connected: true,
    on: () => () => {},
    pendingAction: (_paneId: string, id: string, action: string) => { actions.push(`${action}:${id}`); return Promise.resolve({ ok: true }); },
  } as unknown as HerdrSocket;
  try {
    const actionsHook = sends(pane, { ok: true }, [], {
      agentStatus: "working", inputAtRest: () => false, settings: { autoSendQueued: true }, socketRef: { current: socket },
      submitComposerMessage: (_text, delivery) => { deliveries.push(delivery); pendingMessages.accept(owner, pending, "scope"); return Promise.resolve({ ok: true, pending }); },
    });
    expect(await actionsHook.composerSend(pending.text, undefined, false, false, false, true)).toBe(true);
    expect(deliveries).toEqual(["hold"]);
    expect(actions).toEqual([]);
    expect(pendingMessages.read(owner)).toMatchObject([{ id: pending.id, state: "held", serverOwned: true }]);
    await actionsHook.actOnPending(pending.id, "steer");
    expect(actions).toEqual(["steer:held-row"]);
  } finally {
    pendingMessages.removeCopy(owner, pending.id);
    saved.restore();
  }
});

it("sends a held copy of an agent-only message again as agent-only", async () => {
  const saved = savedStorage();
  const pane = "held-agent-only", owner = paneStorageId("local", pane), calls: unknown[][] = [];
  const message = { id: "held-only", request_id: 1, text: "> q\nc", state: "held" as const, created_at: "2026-10-28T00:00:00Z", agent_only: true as const };
  const submitComposerMessage = ((...args: unknown[]) => { calls.push(args); return Promise.resolve({ ok: true } as const); }) as ComposerSendsDeps["submitComposerMessage"];
  try {
    new PendingMessageStore(() => saved.storage).accept(owner, message, "earlier");
    // the bridge's held receipt proves it untyped for this page: only then is a saved held copy sent again
    pendingMessages.publish(owner, [], [{ id: message.id, outcome: "held", resumed: true, until: Date.now() + 60_000 }], "receipt");
    await sends(pane, { ok: true }, [], { agent: "pi", pendingScopeRef: { current: "now" }, submitComposerMessage }).actOnPending(message.id, "steer");
    expect(calls.map((call) => call[6])).toEqual([true]);
  } finally {
    pendingMessages.removeCopy(owner, message.id);
    saved.restore();
  }
});

it("puts an edited agent-only message back in the box agent-only", async () => {
  const saved = savedStorage();
  const pane = "edit-agent-only", owner = paneStorageId("local", pane), key = `ovis:composer-draft:${owner}`;
  const listeners = new Set<(frame: unknown) => void>();
  const socket = {
    connected: true,
    on: (listener: (frame: unknown) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    pendingAction: () => {
      for (const listener of listeners) listener({ type: "pending-messages", pane_id: pane, messages: [], removed: [{ id: "srv-only", outcome: "discarded" }] });
      return Promise.resolve({ ok: true });
    },
  } as unknown as HerdrSocket;
  pendingMessages.accept(owner, { id: "srv-only", request_id: 1, text: "> q\nc", state: "held", created_at: "2026-10-28T00:00:00Z", agent_only: true }, "scope");
  try {
    await sends(pane, { ok: true }, [], { socketRef: { current: socket }, pendingScopeRef: { current: "scope" } }).actOnPending("srv-only", "edit");
    expect(composerDrafts.read(key).text).toBe("> q\nc");
    expect(composerDrafts.isAgentOnly(key)).toBe(true);
  } finally {
    composerDrafts.set(key, "", "replace");
    pendingMessages.removeCopy(owner, "srv-only");
    saved.restore();
  }
});

it.each([
  ["before this connection's features are known", false, false, "hold"],
  ["on a herdr-core server, which shows a card's wait as blocked", true, true, "hold"],
  ["on herdr, where blocked is the agent's own reading", true, false, "immediate"],
] as const)("sends a normal Send to a Codex shown blocked %s as %s, automatic sending off", async (_when, listed, modes, expected) => {
  const deliveries: SubmitDelivery[] = [];
  const actions = sends("blocked-pane", { ok: true }, [], {
    agent: "codex", agentStatus: "blocked",
    socketRef: { current: { connected: true, featuresListed: (): boolean => listed, typesArrows: (): boolean => modes } as unknown as HerdrSocket },
    submitComposerMessage: (_text, delivery) => { deliveries.push(delivery); return Promise.resolve({ ok: true }); },
  });
  await actions.composerSend("next step");
  expect(deliveries).toEqual([expected]);
});

it.each([
  ["automatic sending off", false, "hold"],
  ["automatic sending on", true, "queue"],
] as const)("does not let Claude's resting-box exception override card-derived blocked (%s)", async (_label, autoSendQueued, expected) => {
  const deliveries: SubmitDelivery[] = [];
  const actions = sends("claude-blocked-rest", { ok: true }, [], {
    agent: "claude",
    agentStatus: "blocked",
    settings: { autoSendQueued },
    inputAtRest: () => true,
    socketRef: { current: { connected: true, featuresListed: (): boolean => true, typesArrows: (): boolean => true } as unknown as HerdrSocket },
    submitComposerMessage: (_text, delivery) => { deliveries.push(delivery); return Promise.resolve({ ok: true }); },
  });
  expect(await actions.composerSend("next step")).toBe(true);
  expect(deliveries).toEqual([expected]);
});

it.each([
  ["working Claude", {}, { queueAgent: "claude" }],
  ["working Claude with a resting box", { inputAtRest: () => true }, { queueAgent: "claude" }],
  ["idle Claude", { agentStatus: "idle" }, "immediate"],
  ["Claude blocked on a card", { agentStatus: "blocked" }, "queue"],
  ["manual delivery", { settings: { autoSendQueued: false } }, "hold"],
  ["standalone Codex", { agent: "codex" }, { queueAgent: "codex" }],
  ["Copilot with a stale idle report", { agent: "copilot", agentStatus: "idle" }, { queueAgent: "copilot" }],
  ["omp with a stale idle report", { agent: "omp", agentStatus: "idle" }, { queueAgent: "omp" }],
  ["Hermes with a stale idle report", { agent: "hermes", agentStatus: "idle" }, { queueAgent: "hermes" }],
  ["unsupported", { agent: "omo" }, "queue"],
  ...(["agy", "grok", "pi", "omp", "copilot", "hermes", "gemini"] as const).map(agent => [agent, { agent }, { queueAgent: agent }] as const),
] as const)("requests native queueing by default only on a plain send to an eligible working agent (%s)", async (_name, extra, expected) => {
  const deliveries: SubmitDelivery[] = [];
  const actions = sends(`native-queue-${_name}`, { ok: true }, [], {
    agentStatus: "working", settings: { autoSendQueued: true }, ...extra,
    submitComposerMessage: (_text, delivery) => { deliveries.push(delivery); return Promise.resolve({ ok: true }); },
  });
  expect(await actions.composerSend("follow up")).toBe(true);
  expect(deliveries).toEqual([expected]);
});

it("binds OpenCode follow-ups to the session shown when Send was pressed", async () => {
  const pane = "opencode-target";
  const observe = (value: string) => {
    const item = { pane_id: pane, terminal_id: "term", agent: "opencode", agent_session: { agent: "opencode", kind: "id", source: "herdr:opencode", value } };
    observePaneSessions([{ id: "local", snapshot: { herdr_lifetime: "runtime", panes: [item] } }]);
    return sessionBinding(item, "runtime");
  };
  const target = observe("ses_A");
  if (!target) throw new Error("Missing target for the current OpenCode session");
  const calls: [SubmitDelivery, string | undefined][] = [];
  const make = (openCodeTarget: string | null) => sends(pane, { ok: true }, [], {
    agent: "opencode", agentStatus: "working", openCodeTarget, settings: { autoSendQueued: true },
    submitComposerMessage: (_text, delivery, _clear, _anyway, _id, _generation, _agentOnly, _hold, _command, selection) => {
      expect(selection?.openCode).toBe(true);
      calls.push([delivery, selection?.expectedTarget]);
      return Promise.resolve({ ok: true });
    },
  });
  try {
    const working = make(target);
    await working.composerSend("next");
    await working.composerSend("@effect apply it");
    await working.composerSend("hold", undefined, false, false, false, true);
    observe("ses_B");
    await working.composerSend("stale");
    observePaneSessions([{ id: "local", snapshot: { panes: [] } }]);
    expect(await make(null).composerSend("unverified")).toContain("terminal");
    expect(calls).toEqual([[{ queueAgent: "opencode" }, target], ["queue", target], ["hold", target]]);
  } finally { observePaneSessions([{ id: "local", snapshot: { panes: [] } }]); }
});

it("keeps holds, Send now and commands out of Claude's native queue", async () => {
  const deliveries: SubmitDelivery[] = [];
  const actions = sends("native-queue-special", { ok: true }, [], {
    agentStatus: "working", settings: { autoSendQueued: true },
    submitComposerMessage: (_text, delivery) => { deliveries.push(delivery); return Promise.resolve({ ok: true }); },
  });
  await actions.composerSend("hold", undefined, false, false, false, true);
  await actions.composerSend("now", undefined, false, false, true);
  await actions.composerSend("/model");
  await actions.composerSend(" !pwd");
  expect(deliveries).toEqual(["hold", "queue", "queue", "queue"]);
});

it("pins queued and immediate Claude messages to the rendered generation and refuses a stale send", async () => {
  const pane = "claude-target";
  const observe = (selection: string) => {
    const item = { pane_id: pane, terminal_id: "term", agent: "claude", agent_session: { agent: "claude", kind: "id", source: "ovis:claude", value: "A", selection } };
    observePaneSessions([{ id: "local", snapshot: { herdr_lifetime: "runtime", panes: [item] } }]);
    return sessionBinding(item, "runtime");
  };
  const target = observe("first");
  if (!target) throw new Error("Missing Claude selection");
  const calls: [SubmitDelivery, string | undefined][] = [];
  const make = (agentStatus: "idle" | "working") => sends(pane, { ok: true }, [], {
    agent: "claude", agentStatus, claudeTarget: target, settings: { autoSendQueued: true },
    submitComposerMessage: (_text, delivery, _clear, _anyway, _id, _generation, _agentOnly, _hold, _command, selection) => {
      calls.push([delivery, selection?.expectedTarget]);
      return Promise.resolve({ ok: true });
    },
  });
  try {
    const idle = make("idle");
    await idle.composerSend("hello");
    await make("working").composerSend("later");
    observe("resumed");
    await idle.composerSend("stale");
    expect(calls).toEqual([["immediate", target], [{ queueAgent: "claude" }, target]]);
  } finally { observePaneSessions([{ id: "local", snapshot: { panes: [] } }]); }
});

it("keeps an unverified Claude draft in the composer", async () => {
  const sent: string[] = [];
  const actions = sends("claude-cold", { ok: true }, sent, { claudeTarget: null });
  expect(await actions.composerSend("do not send")).toContain("terminal");
  expect(sent).toEqual([]);
});

it("does not resend a local Claude copy without its original target", async () => {
  const saved = savedStorage(), pane = "claude-old-copy", owner = paneStorageId("local", pane);
  const copy = { id: "unbound", request_id: 1, text: "for A", state: "held" as const, created_at: "2026-10-28T00:00:00Z" };
  try {
    new PendingMessageStore(() => saved.storage).accept(owner, copy, "previous");
    pendingMessages.publish(owner, [], [{ id: copy.id, outcome: "held", resumed: true, until: Date.now() + 60_000 }], "receipt");
    const sent: string[] = [];
    const actions = sends(pane, { ok: true }, [], {
      submitComposerMessage: text => { sent.push(text); return Promise.resolve({ ok: true }); },
    });
    await actions.actOnPending(copy.id, "steer");
    expect(sent).toEqual([]);
    expect(pendingMessages.read(owner)).toMatchObject([{ id: copy.id, state: "held", error: { code: "pending_target_changed" } }]);
  } finally { pendingMessages.removeCopy(owner, copy.id); saved.restore(); }
});

it("sends through a reconnecting socket, and says so rather than doing nothing when none is coming back", async () => {
  const pane = "reconnecting-pane", shown: string[] = [];
  const t = ((text: string) => text) as ComposerSendsDeps["t"];
  const calls: string[] = [];
  const submit = (text: string) => { calls.push(text); return Promise.resolve<SubmitResult>({ ok: true }); };
  const coming = sends(pane, { ok: true }, shown, { t, agent: "claude", agentStatus: "idle", socketRef: { current: { connected: false, reconnecting: true } as HerdrSocket }, submitComposerMessage: submit });
  expect(await coming.composerSend("hello")).toBe(true);
  expect(calls).toEqual(["hello"]);
  const gone = sends(pane, { ok: true }, shown, { t, agent: "claude", agentStatus: "idle", socketRef: { current: { connected: false, reconnecting: false } as HerdrSocket }, submitComposerMessage: submit });
  expect(await gone.composerSend("again")).toContain("disconnected");
  expect(calls).toEqual(["hello"]);
  // a queued message needs the connection up: it says so too
  const queued = sends(pane, { ok: true }, shown, { t, agent: "claude", agentStatus: "working", settings: { autoSendQueued: true }, socketRef: { current: { connected: false, reconnecting: true } as HerdrSocket }, submitComposerMessage: () => null });
  expect(await queued.composerSend("later")).toContain("disconnected");
});

it("sends from an agent's chat for an agent alone while the connection is down, and as before once it is up or from a shell", async () => {
  const agentOnly: unknown[] = [];
  const submitComposerMessage = ((...args: unknown[]) => { agentOnly.push(args[6]); return Promise.resolve({ ok: true } as const); }) as ComposerSendsDeps["submitComposerMessage"];
  const send = (agent: string | null, connected: boolean) => sends("down-pane", { ok: true }, [], {
    agent, agentStatus: "idle", submitComposerMessage, socketRef: { current: { connected, reconnecting: !connected } as HerdrSocket },
  }).composerSend("hello");
  await send("pi", false);
  await send("pi", true);
  await send(null, false);
  expect(agentOnly).toEqual([true, false, false]);
});

it("holds a send until the PC names the herdr the stored state is for: it goes for the same one, and nothing is sent for another or none", async () => {
  const pane = "awaiting-send", shown: string[] = [], typed: string[] = [];
  const awaiting = spyOn(paneLifetimes, "awaiting").mockReturnValue(true);
  const named = spyOn(paneLifetimes, "whenNamed");
  try {
    const composer = sends(pane, { ok: true }, shown, { t: (text: string) => text, submitComposerMessage: (text) => { typed.push(text); return Promise.resolve({ ok: true }); } });
    named.mockResolvedValue("different");
    expect(await composer.composerSend("one")).toContain("Recover");
    named.mockResolvedValue("timeout");
    // Claude has no session to send to unnamed: the note alone
    expect(await composer.composerSend("two")).toContain("not confirmed");
    expect(typed).toEqual([]);
    named.mockResolvedValue("same");
    const box = composerDraftKey(paneStorageId("local", pane));
    // the box was emptied while the send waited: nothing is sent
    composerDrafts.set(box, "three", "replace");
    const emptied = composer.composerSend("three");
    composerDrafts.set(box, "", "replace");
    expect(await emptied).toContain("changed");
    expect(typed).toEqual([]);
    // edited down to a part of the message: not the message that was asked for
    composerDrafts.set(box, "three", "replace");
    const edited = composer.composerSend("three");
    composerDrafts.set(box, "thr", "replace");
    expect(await edited).toContain("changed");
    expect(typed).toEqual([]);
    composerDrafts.set(box, "three", "replace");
    expect(await composer.composerSend("three")).toBe(true);
    // Send anyway: this message alone, without waiting
    named.mockClear();
    expect(await composer.composerSend("four", undefined, false, false, false, false, undefined, true)).toBe(true);
    expect(named).not.toHaveBeenCalled();
    expect(typed).toEqual(["three", "four"]);
  } finally { awaiting.mockRestore(); named.mockRestore(); composerDrafts.set(composerDraftKey(paneStorageId("local", pane)), "", "replace"); }
});

it("shows the waiting bubble through the wait for the herdr's name: it stays when the send goes, and is taken back on a refusal", async () => {
  const pane = "awaiting-bubble", key = waitingKey("local", pane), shown: string[] = [];
  const awaiting = spyOn(paneLifetimes, "awaiting").mockReturnValue(true);
  const named = spyOn(paneLifetimes, "whenNamed");
  const box = composerDraftKey(paneStorageId("local", pane));
  try {
    const composer = sends(pane, { ok: true }, shown, { t: (text: string) => text, submitComposerMessage: () => Promise.resolve({ ok: true }) });
    composerDrafts.set(box, "hello", "replace");
    const later = Promise.withResolvers<"same" | "different" | "timeout">();
    named.mockReturnValue(later.promise);
    const sent = composer.composerSend("hello") as Promise<unknown>;
    expect(currentWaitingSends(key).map((item) => item.text)).toEqual(["hello"]);
    later.resolve("same");
    expect(await sent).toBe(true);
    expect(currentWaitingSends(key).map((item) => item.text)).toEqual(["hello"]);
    forgetWaitingSends(key);
    named.mockResolvedValue("different");
    await composer.composerSend("hello");
    expect(currentWaitingSends(key)).toEqual([]);
  } finally { awaiting.mockRestore(); named.mockRestore(); forgetWaitingSends(key); composerDrafts.set(box, "", "replace"); }
});

/** the hook on a live root, so that what the pane reads after the click reaches the send that waited */
async function liveSends(pane: string, first: Partial<ComposerSendsDeps>) {
  const page = openPage(), calls: unknown[][] = [];
  let actions!: ReturnType<typeof useComposerSends>, extra = first;
  const base = {
    agent: "pi", agentStatus: "idle", claudeTarget: null, paneId: pane, paneRef: { current: pane }, machineId: "local", queueOwner: paneStorageId("local", pane),
    socketRef: { current: { connected: true } as HerdrSocket }, sessionRef: { current: null }, pendingScopeRef: { current: "scope" },
    heldRef: { current: false }, secretRef: { current: null }, observeRef: { current: false }, draftHeldForRef: { current: null },
    stillOpenRef: { current: null }, stillOpenNotedRef: { current: false }, chatNavigation: { current: 0 }, setChatLocalSend: () => {},
    ended: false, heldByOpenQueue: false, answering: null, answerPending: false, pendingAnswer: null, settings: { autoSendQueued: false },
    noteSent: () => {}, t: (text: string) => text,
    submitComposerMessage: (...args: unknown[]) => { calls.push(args); return Promise.resolve({ ok: true } as const); },
  };
  function Composer(props: { extra: Partial<ComposerSendsDeps> }) {
    actions = useComposerSends({ ...base, ...props.extra } as unknown as ComposerSendsDeps);
    return null;
  }
  const render = async (next: Partial<ComposerSendsDeps> = {}) => { extra = { ...extra, ...next }; await act(async () => { await page.render(createElement(Composer, { extra })); }); };
  await render();
  return { calls, render, send: (...args: Parameters<ReturnType<typeof useComposerSends>["composerSend"]>) => actions.composerSend(...args), close: () => page.close() };
}

it("sends a waited message with the session and agent the pane reads after the click, not those of the click", async () => {
  const pane = "awaiting-target";
  const awaiting = spyOn(paneLifetimes, "awaiting").mockReturnValue(true);
  const later = Promise.withResolvers<"same" | "different" | "timeout">();
  const named = spyOn(paneLifetimes, "whenNamed").mockReturnValue(later.promise);
  // no herdr named at the click: no session, so no target
  const live = await liveSends(pane, { agent: "claude", claudeTarget: null });
  try {
    const sent = live.send("hello") as Promise<unknown>;
    const item = { pane_id: pane, terminal_id: "term", agent: "claude", agent_session: { agent: "claude", kind: "id", source: "ovis:claude", value: "A", selection: "selected" } };
    observePaneSessions([{ id: "local", snapshot: { herdr_lifetime: "runtime", panes: [item] } }]);
    later.resolve("same");
    await live.render({ claudeTarget: sessionBinding(item, "runtime") });
    expect(await sent).toBe(true);
    expect(live.calls.map((args) => [args[0], args[6]])).toEqual([["hello", true]]);
  } finally { await live.close(); awaiting.mockRestore(); named.mockRestore(); forgetWaitingSends(waitingKey("local", pane)); }
});

it("sends for an agent alone after a wait, ungated, and while the PC names no herdr, though the agent exited meanwhile", async () => {
  const pane = "shell-safe";
  const awaiting = spyOn(paneLifetimes, "awaiting").mockReturnValue(true);
  const generation = spyOn(paneLifetimes, "generation").mockReturnValue("runtime");
  const later = Promise.withResolvers<"same" | "different" | "timeout">();
  const named = spyOn(paneLifetimes, "whenNamed").mockReturnValue(later.promise);
  const live = await liveSends(pane, {});
  try {
    const waited = live.send("waited") as Promise<unknown>;
    await live.render({ agent: null });
    later.resolve("same");
    expect(await waited).toBe(true);
    await live.render({ agent: "pi" });
    await live.send("ungated", undefined, false, false, false, false, undefined, true);
    awaiting.mockReturnValue(false);
    await live.send("named");
    // a page that knew its herdr gets a read that names none
    generation.mockReturnValue(null);
    await live.send("unnamed");
    await live.render({ agent: null });
    await live.send("shell");
    expect(live.calls.map((args) => [args[0], args[6]])).toEqual([["waited", true], ["ungated", true], ["named", false], ["unnamed", true], ["shell", false]]);
  } finally { await live.close(); awaiting.mockRestore(); generation.mockRestore(); named.mockRestore(); forgetWaitingSends(waitingKey("local", pane)); }
});

it("offers Send anyway only for the box's own send, and not for Claude", async () => {
  const pane = "anyway-only";
  const awaiting = spyOn(paneLifetimes, "awaiting").mockReturnValue(true);
  const named = spyOn(paneLifetimes, "whenNamed").mockResolvedValue("timeout");
  const live = await liveSends(pane, {});
  try {
    expect(await live.send("box")).toMatchObject({ unnamed: true });
    for (const args of [["a", "a"], ["b", undefined, true], ["c", undefined, false, false, true], ["d", undefined, false, false, false, true], ["e", undefined, false, false, false, false, "take_back"]] as const) {
      expect(typeof await live.send(...(args as unknown as [string]))).toBe("string");
    }
    await live.render({ agent: "claude" });
    expect(typeof await live.send("box")).toBe("string");
  } finally { await live.close(); awaiting.mockRestore(); named.mockRestore(); forgetWaitingSends(waitingKey("local", pane)); }
});

it("sends a quick reply that waited, whatever the box holds, and hands on the click's time and the discard", async () => {
  const pane = "quick-reply", box = composerDraftKey(paneStorageId("local", pane));
  const awaiting = spyOn(paneLifetimes, "awaiting").mockReturnValue(true);
  const named = spyOn(paneLifetimes, "whenNamed").mockResolvedValue("same");
  const live = await liveSends(pane, {});
  try {
    composerDrafts.set(box, "a half-written draft", "replace");
    const before = Date.now();
    expect(await live.send("yes")).toBe(true);
    const extra = live.calls[0]?.[11] as { overHeld: boolean; tappedAt: number };
    expect(extra.overHeld).toBe(false);
    expect(extra.tappedAt).toBeGreaterThanOrEqual(before);
    awaiting.mockReturnValue(false);
    await live.send("over", undefined, false, false, false, false, undefined, false, true);
    expect(live.calls[1]?.[11]).toEqual({ overHeld: true });
  } finally { await live.close(); awaiting.mockRestore(); named.mockRestore(); forgetWaitingSends(waitingKey("local", pane)); composerDrafts.set(box, "", "replace"); }
});

function queuedQuestion(over: Partial<InteractivePrompt> = {}): InteractivePrompt {
  return {
    id: "q1", agent: "codex", kind: "question", title: "Question", question: "Which color?", body: null, options: [
      { label: "Red", description: null }, { label: "Green", description: null }, { label: "Other", description: null },
    ], custom_option_index: 2, default_option_index: null, multi_select: false, queued: "collapsed", ...over,
  } as InteractivePrompt;
}

it("a message sent while a Codex question is open, queued or held in the terminal, answers it", async () => {
  for (const queued of ["collapsed", "open"] as const) {
    const answers: unknown[] = [], submitted: string[] = [];
    const actions = sends("qpane", { ok: true }, [], {
      agent: "codex", heldByOpenQueue: queued === "open", answering: queuedQuestion({ queued }),
      answerPanePrompt: (answer) => { answers.push(answer); return Promise.resolve({}); },
      setPendingAnswer: () => {}, setPromptRefresh: () => {},
      submitComposerMessage: (text) => { submitted.push(text); return Promise.resolve({ ok: true }); },
    });
    expect(await actions.composerSend("teal please")).toBe(true);
    expect(await actions.composerSend("2")).toBe(true);
    // an option picked by a word waits for the card's Confirm: nothing went for it
    expect(answers).toEqual([{ pane_id: "qpane", prompt_id: "q1", custom_text: "teal please" }]);
    // never a message typed into the agent
    expect(submitted).toEqual([]);
  }
});

it("a question with no typed-answer row refuses a message plainly and sends nothing", async () => {
  const answers: unknown[] = [], submitted: string[] = [];
  const actions = sends("qpane2", { ok: true }, [], {
    agent: "codex", answering: (({ queued: _queued, ...rest }) => rest)(queuedQuestion({ custom_option_index: null })),
    answerPanePrompt: (answer) => { answers.push(answer); return Promise.resolve({}); },
    submitComposerMessage: (text) => { submitted.push(text); return Promise.resolve({ ok: true }); },
  });
  const refusal = await actions.composerSend("something else");
  expect(typeof refusal).toBe("string");
  expect(refusal).toContain("Your text is kept");
  expect(answers).toEqual([]);
  expect(submitted).toEqual([]);
});

it("a question that changed under an answer says it changed and keeps the answer to offer again", async () => {
  const { ApiError } = await import("@ovis/sdk/host");
  const actions = sends("qpane3", { ok: true }, [], {
    agent: "codex", answering: queuedQuestion(), t: (text: string) => text,
    answerPanePrompt: () => Promise.reject(new ApiError("/api/pane/prompt/answer", 409, "changed", "prompt_changed", null, false, false)),
    setPendingAnswer: () => {}, setPromptRefresh: () => {},
  });
  const result = await actions.composerSend("teal please");
  expect(typeof result).toBe("string");
  expect(result).toContain("changed");
});

it("a main-box option pick waits for the card's Confirm, free text does not", async () => {
  const answers: unknown[] = [], pending: unknown[] = [];
  const actions = sends("qpane5", { ok: true }, [], {
    agent: "codex", answering: queuedQuestion(),
    answerPanePrompt: (answer) => { answers.push(answer); return Promise.resolve({}); },
    setPendingAnswer: (answer) => { pending.push(answer); }, setPromptRefresh: () => {},
  });
  expect(await actions.composerSend("Green")).toBe(true);
  expect(answers).toEqual([]);
  expect(pending).toEqual([{ pane: "qpane5", promptId: "q1", answer: { option_index: 1 } }]);
  await actions.composerSend("teal");
  expect(answers).toEqual([{ pane_id: "qpane5", prompt_id: "q1", custom_text: "teal" }]);
});

for (const [name, queued, heldByOpenQueue, reaches] of [["collapsed", "collapsed", false, 1], ["open in the terminal", "open", true, 0]] as const) {
  it(`Send now on a held row while a question is ${name} ${reaches === 1 ? "is left to the host" : "says why it did not go"}`, async () => {
    const saved = savedStorage();
    const pane = `steer-${name.length}`, owner = paneStorageId("local", pane), calls: unknown[][] = [];
    const message = { id: `steer-${name.length}`, request_id: 1, text: "stop", state: "held" as const, created_at: "2026-10-28T00:00:00Z" };
    const submitComposerMessage = ((...args: unknown[]) => { calls.push(args); return Promise.resolve({ ok: true } as const); }) as ComposerSendsDeps["submitComposerMessage"];
    try {
      new PendingMessageStore(() => saved.storage).accept(owner, message, "earlier");
      pendingMessages.publish(owner, [], [{ id: message.id, outcome: "held", resumed: true, until: Date.now() + 60_000 }], "receipt");
      await sends(pane, { ok: true }, [], { agent: "pi", answering: queuedQuestion({ queued }), heldByOpenQueue, t: (text: string) => text, pendingScopeRef: { current: "now" }, submitComposerMessage }).actOnPending(message.id, "steer");
      expect(calls).toHaveLength(reaches);
      if (reaches === 0) expect(JSON.stringify(pendingMessages.read(owner)[0])).toContain("Answer the open question first");
    } finally {
      pendingMessages.removeCopy(owner, message.id);
      saved.restore();
    }
  });
}

it("a Confirm within 400 ms of a typed pick waiting is ignored, a later one sends it", async () => {
  const answers: unknown[] = [];
  const pick = { pane: "qpane6", promptId: "q1", answer: { option_index: 1 } };
  const actions = sends("qpane6", { ok: true }, [], {
    agent: "codex", answering: queuedQuestion(), pendingAnswer: pick,
    answerPanePrompt: (answer) => { answers.push(answer); return Promise.resolve({}); },
    setPendingAnswer: () => {}, setPromptRefresh: () => {},
  });
  await actions.composerSend("Green");
  expect(await actions.waitingAnswer!.confirm()).toBe(false);
  expect(answers).toEqual([]);
  await new Promise((done) => setTimeout(done, 450));
  expect(await actions.waitingAnswer!.confirm()).toBe(true);
  expect(answers).toEqual([{ pane_id: "qpane6", prompt_id: "q1", option_index: 1 }]);
});

it("refuses a waited send when the question it was typed over changed, appeared or went during the wait", async () => {
  const pane = "awaiting-card";
  const awaiting = spyOn(paneLifetimes, "awaiting").mockReturnValue(true);
  const named = spyOn(paneLifetimes, "whenNamed");
  const answers: unknown[] = [];
  const asked = (id: string) => queuedQuestion({ id });
  const live = await liveSends(pane, {
    agent: "codex", codexTarget: null,
    answerPanePrompt: (answer) => { answers.push(answer); return Promise.resolve({}); },
    setPendingAnswer: () => {}, setPromptRefresh: () => {},
  });
  try {
    for (const [before, after] of [["q1", "q2"], [null, "q1"], ["q1", null]] as const) {
      const later = Promise.withResolvers<"same" | "different" | "timeout">();
      named.mockReturnValue(later.promise);
      await live.render({ answering: before === null ? null : asked(before) });
      const sent = live.send("teal please") as Promise<unknown>;
      await live.render({ answering: after === null ? null : asked(after) });
      later.resolve("same");
      expect(await sent).toContain("the question changed");
    }
    expect(answers).toEqual([]);
    expect(live.calls).toEqual([]);
  } finally { await live.close(); awaiting.mockRestore(); named.mockRestore(); forgetWaitingSends(waitingKey("local", pane)); }
});
