import { expect, it, spyOn } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { paneLifetimes } from "./paneLifetime.ts";
import { pendingMessages, PendingMessageStore } from "./pendingMessages.ts";
import { useComposerSends, type ComposerSendsDeps } from "./useComposerSends.ts";
import { paneStorageId } from "../../../../packages/protocol/machines.ts";
import { allowShellSends } from "./shellSends.ts";
import { useTerminalSends, type TerminalSendsDeps } from "./useTerminalSends.ts";

/** a PC of this file's own: the herdr lifetime it names stays out of other files' panes */
const PC = "terminal-shell";

/** `agentOnly` of each frame the socket was handed */
function sends(pane: string) {
  const agentOnly: unknown[] = [];
  const ref = <T,>(current: T) => ({ current });
  const noop = () => {};
  let hook!: ReturnType<typeof useTerminalSends>;
  function Probe() {
    hook = useTerminalSends({
      agent: null, machineId: PC, paneId: pane, paneRef: ref(pane), heldRef: ref(false), secretRef: ref(null), draftHeldForRef: ref(null),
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

/** the PC's snapshot with this one pane */
function draw(pane: string, agent: string | null): void {
  paneLifetimes.observe([{ id: PC, snapshot: { herdr_lifetime: "L1", panes: [{ pane_id: pane, terminal_id: "t1", ...(agent ? { agent } : {}) }] } }] as unknown as Parameters<typeof paneLifetimes.observe>[0]);
}

it("sends every message for an agent alone to a pane with no agent, and as before once the user sends to the shell", async () => {
  const pane = "shell-pane";
  const { hook, agentOnly } = sends(pane);
  draw(pane, "claude");
  await hook.submitComposerMessage("ls");
  draw(pane, null);
  await hook.submitComposerMessage("ls");
  // a queued row's Send now comes by sendComposerText
  await hook.sendComposerText("ls", "immediate");
  allowShellSends(PC, pane);
  await hook.submitComposerMessage("ls");
  expect(agentOnly).toEqual(["if-supported", true, true, false]);
});

it("sends a held copy's Send now for an agent alone to a pane with no agent", async () => {
  const pane = "shell-held", owner = paneStorageId(PC, pane);
  const values = new Map<string, string>();
  const storage = spyOn(paneLifetimes, "paneStorage", "get").mockReturnValue({
    getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); },
  });
  const message = { id: "held-copy", request_id: 1, text: "ls", state: "held" as const, created_at: "2026-10-28T00:00:00Z" };
  const { hook, agentOnly } = sends(pane);
  draw(pane, null);
  try {
    new PendingMessageStore(() => paneLifetimes.paneStorage).accept(owner, message, "earlier");
    // the bridge's held receipt proves it untyped for this page: only then is a saved held copy sent again
    pendingMessages.publish(owner, [], [{ id: message.id, outcome: "held", resumed: true, until: Date.now() + 60_000 }], "receipt");
    let actions!: ReturnType<typeof useComposerSends>;
    function Composer() {
      actions = useComposerSends({ agent: null, paneId: pane, paneRef: { current: pane }, machineId: PC, queueOwner: owner,
        socketRef: { current: { connected: true } }, pendingScopeRef: { current: "now" }, heldRef: { current: false }, secretRef: { current: null },
        observeRef: { current: false }, draftHeldForRef: { current: null }, stillOpenRef: { current: null }, ended: false, heldByOpenQueue: false,
        answering: null, settings: { autoSendQueued: false }, submitComposerMessage: hook.submitComposerMessage } as unknown as ComposerSendsDeps);
      return null;
    }
    renderToStaticMarkup(createElement(Composer));
    await actions.actOnPending(message.id, "steer");
    expect(agentOnly).toEqual([true]);
  } finally {
    pendingMessages.removeCopy(owner, message.id);
    storage.mockRestore();
  }
});
