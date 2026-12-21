import { expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { holdChatForAgentOnly } from "./paneLens.ts";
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
