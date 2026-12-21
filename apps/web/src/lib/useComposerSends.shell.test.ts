import { expect, it, spyOn } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NO_AGENT_MESSAGE } from "../../../../packages/protocol/submit-outcome.ts";
import * as liveSessions from "./liveSessions.ts";
import { paneLifetimes } from "./paneLifetime.ts";
import { allowShellSends } from "./shellSends.ts";
import { useComposerSends, type ComposerSendsDeps } from "./useComposerSends.ts";

/** a PC of this file's own: the herdr lifetime it names stays out of other files' panes */
const PC = "composer-shell";

/** the composer's send to a pane, against a PC that answers `code`; `agentOnly` is what each send was handed */
function composer(pane: string, agent: string | null, code = "agent_not_ready", codexTarget: string | null = null) {
  paneLifetimes.observe([{ id: PC, snapshot: { herdr_lifetime: "L1", panes: [{ pane_id: pane, terminal_id: "t1", ...(agent ? { agent } : {}) }] } }] as unknown as Parameters<typeof paneLifetimes.observe>[0]);
  const agentOnly: unknown[] = [];
  let actions!: ReturnType<typeof useComposerSends>;
  function Probe() {
    actions = useComposerSends({
      agent, codexTarget, paneId: pane, paneRef: { current: pane }, machineId: PC, socketRef: { current: { connected: true } }, sessionRef: { current: null },
      heldRef: { current: false }, secretRef: { current: null }, stillOpenRef: { current: null }, stillOpenNotedRef: { current: false }, chatNavigation: { current: 0 },
      answering: null, answerPending: false, heldByOpenQueue: false, settings: { autoSendQueued: false },
      submitComposerMessage: (...args: unknown[]) => { agentOnly.push(args[6]); return Promise.resolve({ ok: false, code, message: NO_AGENT_MESSAGE }); },
    } as unknown as ComposerSendsDeps);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return { send: (text: string, only = false) => actions.composerSend(text, undefined, false, only), agentOnly };
}

it.each(["agent_not_ready", "agent_only_unsupported"])("offers the shell for a message refused as %s by a pane with no agent", async (code) => {
  expect(await composer(`offer-${code}`, null, code).send("ls")).toMatchObject({ shell: "ls" });
});

it("offers Send anyway for an ordinary send refused over an agent, keeping the note for when the page sees it gone", async () => {
  expect(await composer("over-kiro", "kiro").send("ls")).toMatchObject({ shell: "ls", unchecked: true });
});

it("offers no unchecked send for one the PC would check again, nor any for quoted lines", async () => {
  // a comment's or a marked draft's, and a PC that needs an update
  expect(await composer("over-marked", "kiro").send("ls", true)).toMatchObject({ unchecked: false });
  expect(await composer("over-old", "kiro", "agent_only_unsupported").send("ls")).toMatchObject({ unchecked: false });
  // bound to a Codex conversation, which is checked whatever the page allows
  const target = spyOn(liveSessions, "currentComposerTarget").mockReturnValue("bound");
  try {
    expect(await composer("over-codex", "codex", "agent_not_ready", "bound").send("ls")).toMatchObject({ unchecked: false });
  } finally { target.mockRestore(); }
  expect(typeof await composer("over-quote", "kiro").send("> quoted\n\nno", true)).toBe("string");
  expect(typeof await composer("gone-quote", null).send("> quoted\n\nno", true)).toBe("string");
});

it("keeps the button for quoted lines the user typed, over an agent and over none", async () => {
  expect(await composer("typed-kiro", "kiro").send("> quoted\n\nno")).toMatchObject({ shell: "> quoted\n\nno", unchecked: true });
  expect(await composer("typed-gone", null).send("> quoted\n\nno")).toMatchObject({ shell: "> quoted\n\nno" });
});

it("lets a draft marked for an agent alone go to a shell the user allowed, unless it quotes", async () => {
  const { send, agentOnly } = composer("marked", null);
  await send("ls", true);
  allowShellSends(PC, "marked");
  await send("ls", true);
  await send("> quoted\n\nno", true);
  expect(agentOnly).toEqual([true, false, true]);
});
