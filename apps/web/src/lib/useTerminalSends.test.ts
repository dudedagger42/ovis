import { expect, it, spyOn } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { holdChatForAgentOnly } from "./paneLens.ts";
import { paneLifetimes } from "./paneLifetime.ts";
import { pendingMessages, PendingMessageStore } from "./pendingMessages.ts";
import { useComposerSends, type ComposerSendsDeps } from "./useComposerSends.ts";
import { paneStorageId } from "../../../../packages/protocol/machines.ts";
import { useTerminalSends, type TerminalSendsDeps } from "./useTerminalSends.ts";

/** `agentOnly` of each frame the socket was handed */
function sends(pane: string) {
  const agentOnly: unknown[] = [];
  const ref = <T,>(current: T) => ({ current });
  const noop = () => {};
  let hook!: ReturnType<typeof useTerminalSends>;
  function Probe() {
    hook = useTerminalSends({
      agent: null, machineId: "local", paneId: pane, paneRef: ref(pane), heldRef: ref(false), secretRef: ref(null), draftHeldForRef: ref(null),
      termRef: ref({ modes: { bracketedPasteMode: false }, scrollToBottom: noop }), sessionRef: ref({ epoch: 1 }), stillOpenRef: ref(null),
      socketRef: ref({ submit: (...args: unknown[]) => { agentOnly.push(args[9]); return Promise.resolve({ ok: false, code: "agent_not_ready", message: "no agent" }); } }),
      pendingSubmissionsRef: ref(new Set()), pendingEpochRef: ref(0), releaseRef: ref(noop), submitRetention: null,
      setChatSent: noop, setChatRefresh: noop, setChatUnsent: noop, redrawGreeting: noop, onChatSuggestion: noop, onImmediateSubmit: noop,
    } as unknown as TerminalSendsDeps);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return { hook, agentOnly };
}

it("sends every message for an agent alone from a chat only kept up over no agent, and as before elsewhere", async () => {
  const pane = "kept-chat";
  const { hook, agentOnly } = sends(pane);
  await hook.submitComposerMessage("ls");
  const release = holdChatForAgentOnly(paneStorageId("local", pane));
  try {
    await hook.submitComposerMessage("ls");
    // a queued row's Send now comes by sendComposerText
    await hook.sendComposerText("ls", "immediate");
  } finally { release(); }
  await hook.submitComposerMessage("ls");
  expect(agentOnly).toEqual([false, true, true, false]);
});

it("sends a held copy's Send now for an agent alone from a kept chat", async () => {
  const pane = "kept-held", owner = paneStorageId("local", pane);
  const values = new Map<string, string>();
  const storage = spyOn(paneLifetimes, "paneStorage", "get").mockReturnValue({
    get length() { return values.size; }, key: (index: number) => [...values.keys()][index] ?? null, clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); },
  });
  const message = { id: "held-copy", request_id: 1, text: "ls", state: "held" as const, created_at: "2026-10-28T00:00:00Z" };
  const { hook, agentOnly } = sends(pane);
  const release = holdChatForAgentOnly(owner);
  try {
    new PendingMessageStore(() => paneLifetimes.paneStorage).accept(owner, message, "earlier");
    // the bridge's held receipt proves it untyped for this page: only then is a saved held copy sent again
    pendingMessages.publish(owner, [], [{ id: message.id, outcome: "held", resumed: true, until: Date.now() + 60_000 }], "receipt");
    let actions!: ReturnType<typeof useComposerSends>;
    function Composer() {
      actions = useComposerSends({ agent: null, paneId: pane, paneRef: { current: pane }, machineId: "local", queueOwner: owner,
        socketRef: { current: { connected: true } }, pendingScopeRef: { current: "now" }, heldRef: { current: false }, secretRef: { current: null },
        observeRef: { current: false }, draftHeldForRef: { current: null }, stillOpenRef: { current: null }, ended: false, heldByOpenQueue: false,
        answering: null, settings: { autoSendQueued: false }, submitComposerMessage: hook.submitComposerMessage } as unknown as ComposerSendsDeps);
      return null;
    }
    renderToStaticMarkup(createElement(Composer));
    await actions.actOnPending(message.id, "steer");
    expect(agentOnly).toEqual([true]);
  } finally {
    release();
    pendingMessages.removeCopy(owner, message.id);
    storage.mockRestore();
  }
});
