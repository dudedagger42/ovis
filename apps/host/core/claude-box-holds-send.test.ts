import { afterEach, expect, it, mock, spyOn } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { sessionBinding } from "../../../packages/protocol/live-session.ts";
import { foregroundChoice, forgetAbsentClaudePanes, selectedPane } from "../agents/claude/claude-selection.ts";
import * as claudeSessions from "../agents/claude/claude-sessions.ts";
import * as claudeStore from "../agents/claude/claude-store.ts";
import * as herdr from "../herdr/client.ts";
import * as commandSends from "../panes/command-sends.ts";
import * as processStart from "../platform/process-start.ts";
import { createSubmitText } from "./composer.ts";

/**
 * A Chat send to a Claude Code pane whose box already holds the message's words (an earlier send's paste whose Enter was
 * withheld): Enter alone submits it, never a second paste. Claude's grey suggestion of the same words is not the user's
 * and takes no Enter-only send.
 */
afterEach(() => { forgetAbsentClaudePanes([]); mock.restore(); });

const RULE = "\u001b[0m\u001b[38;2;136;136;136m" + "─".repeat(60) + "\u001b[0m";
const screenWith = (row: string) => ["\u001b[0m\u001b[38;2;255;255;255m● \u001b[0mdone", "", RULE, row, RULE,
  "  \u001b[0m\u001b[38;2;153;153;153m? for shortcuts\u001b[0m"].join("\n") + "\n";

async function claudePane(coloured: string, uncoloured = false) {
  const writes: string[] = [];
  const noted: string[] = [];
  spyOn(processStart, "processStartedAtAsync").mockImplementation(async () => 1000);
  spyOn(claudeSessions, "claudeForegroundSession").mockResolvedValue("session-a");
  spyOn(claudeStore, "claudeForegroundWaiting").mockResolvedValue(null);
  spyOn(commandSends, "noteSubmitted").mockImplementation((_pane, text) => { noted.push(text); });
  spyOn(herdr, "paneProcessInfo").mockImplementation(async () => ({ pane_id: "p", shell_pid: 41000, foreground_processes: [{ pid: 41001, name: "claude", argv: ["claude"] }] }) as Awaited<ReturnType<typeof herdr.paneProcessInfo>>);
  spyOn(herdr, "paneGet").mockImplementation(async () => ({ pane_id: "p", terminal_id: "p", workspace_id: "w", tab_id: "t", agent: "claude", agent_status: "idle", focused: false, revision: 0 }) as Awaited<ReturnType<typeof herdr.paneGet>>);
  spyOn(herdr, "paneRead").mockImplementation(async (request) => ({ text: (request as { format?: string }).format === "ansi" ? (uncoloured ? coloured.replace("hello there", "hello where") : coloured) : stripVTControlCharacters(coloured) }) as Awaited<ReturnType<typeof herdr.paneRead>>);
  spyOn(herdr, "paneScrollInfo").mockResolvedValue(null);
  spyOn(herdr, "paneSendText").mockImplementation(async (_pane, text, _socket, guard, confirm) => {
    if (confirm && !await confirm()) throw new herdr.HerdrError("cancelled", "not confirmed");
    if (guard && !guard()) throw new herdr.HerdrError("cancelled", "not sent");
    writes.push(`text ${text}`);
  });
  spyOn(herdr, "paneSendKeys").mockImplementation(async (_pane, keys, _socket, guard, confirm) => {
    if (confirm && !await confirm()) throw new herdr.HerdrError("cancelled", "not confirmed");
    if (guard && !guard()) throw new herdr.HerdrError("cancelled", "not sent");
    writes.push(`keys ${keys.join(",")}`);
  });
  spyOn(herdr, "agentPrompt").mockImplementation(async (_target, text) => { writes.push(`prompt ${text}`); });
  await foregroundChoice("p");
  let lifetime = "runtime";
  const send = (text: string, delegated = false, expectedTarget?: string) => createSubmitText({
    currentLifetime: () => lifetime,
    options: { submitDelayMs: 0 }, lastTyped: new Map(), attachments: new Map(), terminalAttach: async () => false,
    SUBMIT_DEADLINE_MS: 20_000, TYPED_SETTLE_MS: 0, DRAFT_CLEAR_WAIT_MS: 0, DRAFT_CLEAR_POLL_MS: 0, SUBMIT_DELAY_MS: 0,
  })("p", text, text, Date.now(), false, () => {}, { delegated, ...(expectedTarget === undefined ? {} : { agentOnly: true, expectedTarget }) }).then(() => undefined, (error: unknown) => error);
  return { writes, noted, send, replaceRuntime: () => { lifetime = "another"; } };
}

it("presses Enter alone when Claude's box already holds exactly the message, typed in white", async () => {
  const d = await claudePane(screenWith("❯ \u001b[38;2;255;255;255mlet's split this into two\u001b[0m"));
  expect(await d.send("let's split this  into two")).toBeUndefined();
  expect(d.writes).toEqual(["keys Enter"]);
  expect(d.noted).toEqual(["let's split this  into two"]);
});

it("takes no Enter-only send over Claude's grey suggestion of the same words", async () => {
  const d = await claudePane(screenWith("❯ \u001b[7ml\u001b[0m\u001b[2met's split this into two\u001b[0m"));
  await d.send("let's split this into two");
  // whatever the send does next, it is never Enter alone over Claude's own text
  expect(d.writes).not.toEqual(["keys Enter"]);
});

const white = (row: string) => screenWith(`❯ \u001b[38;2;255;255;255m${row}\u001b[0m`);

it.each([["another word break", "nowhere", "now here"], ["a slash command", "/compact", "/compact"], ["a trailing @file", "read @notes.md", "read @notes.md"], ["a trailing backslash", "C:\\temp\\", "C:\\temp\\"]])("takes no Enter-only send over %s", async (_name, message, boxed) => {
  const d = await claudePane(white(boxed));
  await d.send(message);
  expect(d.writes).not.toEqual(["keys Enter"]);
});

it("takes no Enter-only send over a box whose colours could not be verified", async () => {
  const d = await claudePane(white("hello there"), true);
  await d.send("hello there");
  expect(d.writes).not.toEqual(["keys Enter"]);
});

it("presses no Enter alone for a delegated task over the same words already in the box", async () => {
  const d = await claudePane(white("run the tests"));
  await d.send("run the tests", true);
  expect(d.writes).not.toEqual(["keys Enter"]);
});

it("answers that the pane changed, and presses nothing, when a pinned binding changes before the Enter alone", async () => {
  const d = await claudePane(white("run the tests"));
  const target = sessionBinding(await selectedPane("p"), "runtime")!;
  const press = (herdr.paneSendKeys as ReturnType<typeof spyOn<typeof herdr, "paneSendKeys">>).getMockImplementation()!;
  // the binding changes once the send is on its way to the Enter, before the last check
  spyOn(herdr, "paneSendKeys").mockImplementation(async (...args) => { d.replaceRuntime(); return press(...args); });
  expect(await d.send("run the tests", false, target)).toMatchObject({ code: "pending_target_changed" });
  expect(d.writes).toEqual([]);
  expect(d.noted).toEqual([]);
});
