import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { HerdrError } from "../herdr/client.ts";
import { ovisWriter } from "../terminal/input-ledger.ts";
import { codexBoxHolds, createSubmitText, IMAGE_MENTION } from "./composer.ts";

/**
 * A Chat send to a Codex pane with one of Codex's own screens up (recorded: apps/web/src/lib/fixtures-input-rows/codex,
 * Codex 0.163.0, and ./fixtures-codex-screens, 0.167.0): herdr still reports the agent idle, so agent.prompt
 * would paste the message into the list and send the Enter that takes the row under the cursor.
 */
let root: string;
let listener: ReturnType<typeof Bun.listen>;
let socketBefore: string | undefined;
let calls: { method: string; params: Record<string, unknown> }[];
let screen: string;
let colored: string | undefined;
let agent: string;
let readsFail = false;
let paneStatus = "idle";
let onCall: ((call: { method: string; params: Record<string, unknown> }) => void) | undefined;

const recorded = (name: string): string => stripVTControlCharacters(readFileSync(new URL(`../../web/src/lib/fixtures-input-rows/codex/${name}.ansi`, import.meta.url), "utf8"));
const recorded167 = (name: string): string => readFileSync(new URL(`../../web/src/lib/fixtures-input-rows/codex-0.167.0/${name}.txt`, import.meta.url), "utf8");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ovis-codex-screen-send-"));
  calls = [];
  colored = undefined;
  paneStatus = "idle";
  agent = "codex";
  readsFail = false;
  onCall = undefined;
  socketBefore = process.env["HERDR_SOCKET"];
  const socket = join(root, "herdr.sock");
  process.env["HERDR_SOCKET"] = socket;
  listener = Bun.listen<{ buffer: string }>({
    unix: process.platform === "win32" ? `\\\\.\\pipe\\${socket}` : socket,
    socket: {
      open(socket) { socket.data = { buffer: "" }; },
      data(socket, chunk) {
        socket.data.buffer += chunk.toString();
        if (!socket.data.buffer.includes("\n")) return;
        const request = JSON.parse(socket.data.buffer) as { id: string; method: string; params?: Record<string, unknown> };
        calls.push({ method: request.method, params: request.params ?? {} });
        onCall?.({ method: request.method, params: request.params ?? {} });
        const id = String(request.params?.["pane_id"] ?? request.params?.["target"] ?? "");
        const result = request.method === "pane.get"
          ? { pane: { pane_id: id, workspace_id: "w", tab_id: "w:t1", terminal_id: id, cwd: root, focused: false, revision: 0, agent, agent_status: paneStatus } }
          : request.method === "pane.process_info" ? { process_info: { foreground_processes: [{ pid: 2147483646, argv: [`/usr/bin/${agent}`], cwd: root }] } }
          : request.method === "pane.read" ? { read: { text: request.params?.["format"] === "ansi" ? colored ?? screen : screen } }
          : request.method === "pane.scroll_info" ? { scroll: { offset: 0, max: 0 } }
          : {};
        if (readsFail && request.method === "pane.read") { socket.end(`${JSON.stringify({ id: request.id, error: { code: "pane_not_found", message: "gone" } })}\n`); return; }
        socket.end(`${JSON.stringify({ id: request.id, result })}\n`);
      },
    },
  });
});

afterEach(() => {
  listener.stop(true);
  if (socketBefore === undefined) delete process.env["HERDR_SOCKET"];
  else process.env["HERDR_SOCKET"] = socketBefore;
  rmSync(root, { recursive: true, force: true });
});

const submit = () => createSubmitText({
  options: { submitDelayMs: 0, codexEnterPollMs: 0, codexEnterConfirm: true }, lastTyped: new Map(), attachments: new Map(), terminalAttach: async () => false,
  SUBMIT_DEADLINE_MS: 20_000, TYPED_SETTLE_MS: 0, DRAFT_CLEAR_WAIT_MS: 0, DRAFT_CLEAR_POLL_MS: 0, SUBMIT_DELAY_MS: 0,
});
const typed = () => calls.filter((call) => ["agent.prompt", "pane.send_text", "pane.send_keys"].includes(call.method));
const send = (fromTerminal = false) => submit()("w:p1", "hello from chat", "hello from chat", Date.now(), fromTerminal).catch((error: unknown) => error);

it("refuses a Chat send while one of Codex's own screens is open, typing nothing", async () => {
  for (const shown of ["permissions-open-120", "permissions-open-40", "theme-open-120", "theme-open-40", "statusline-open-120", "statusline-open-40",
    "rename-open-120", "rename-open-40", "diff-open-120", "diff-open-40", "cd-untrusted-repo-open-120", "cd-untrusted-repo-open-40"]) {
    screen = recorded(shown);
    calls = [];
    const refused = await send();
    expect(refused, shown).toBeInstanceOf(HerdrError);
    expect((refused as HerdrError).code, shown).toBe("agent_blocked");
    expect(typed(), shown).toEqual([]);
  }
  // Codex 0.167: /model's lists (Enter under `enter default` saves the row for every new session), /permissions (its Enter
  // changed the permission mode), the folder question (its Enter answered it), and the screens 0.163 did not have
  for (const shown of ["model-list-100", "model-effort-40", "model-advanced-100", "permissions-100", "permissions-40", "trust-100", "trust-40", "review-40", "resume-100", "resume-40",
    "experimental-40", "statusline-40", "agents-100", "agents-help-40", "keymap-100", "find-40", "history-search-100", "diff-40", "rename-100", "theme-40",
    // /keymap waiting for a new key (an Enter there would be taken as that key), and lists whose cancel key was remapped
    "keymap-capture-100", "keymap-capture-40", "keymap-edit-40", "permissions-cancel-ctrl-100", "permissions-cancel-alt-40", "experimental-cancel-alt-40"]) {
    screen = recorded167(shown);
    calls = [];
    const refused = await send();
    expect(refused, shown).toBeInstanceOf(HerdrError);
    expect((refused as HerdrError).code, shown).toBe("agent_blocked");
    expect(typed(), shown).toEqual([]);
  }
});

it("sends into Codex's composer: at rest, after a screen closed, and with a draft read without colours", async () => {
  for (const shown of ["permissions-idle-120", "permissions-idle-40", "permissions-closed-120", "permissions-closed-40", "rename-closed-40",
    "diff-closed-q-120", "diff-closed-q-40", "cd-untrusted-repo-closed-120", "mention-closed-120"]) {
    screen = recorded(shown);
    calls = [];
    expect(await send(), shown).toBeUndefined();
    expect(typed().map((call) => [call.method, call.params["text"]]), shown).toEqual([["agent.prompt", "hello from chat"]]);
  }
  for (const shown of ["composer-empty-100", "composer-empty-40", "composer-draft-100", "composer-shortcuts-100", "composer-shortcuts-40", "slash-popup-100",
    "composer-ultra-empty-100", "composer-ultra-empty-40", "composer-ultra-draft-100", "composer-ultra-shortcuts-40", "composer-ultra-banner-100"]) {
    screen = recorded167(shown);
    calls = [];
    expect(await send(), shown).toBeUndefined();
    expect(typed().map((call) => [call.method, call.params["text"]]), shown).toEqual([["agent.prompt", "hello from chat"]]);
  }
});

it("refuses a Chat send over text typed in Codex's composer, typing nothing", async () => {
  for (const shown of ["codex/mention-closed-120", "codex-0.167.0/composer-ultra-draft-100"]) {
    colored = readFileSync(new URL(`../../web/src/lib/fixtures-input-rows/${shown}.ansi`, import.meta.url), "utf8");
    screen = stripVTControlCharacters(colored);
    calls = [];
    expect(await send(), shown).toMatchObject({ code: "input_draft" });
    expect(typed(), shown).toEqual([]);
  }
});

it("leaves the terminal's own input line and other agents alone: neither is read for Codex's screens", async () => {
  screen = recorded("permissions-open-120");
  expect(await send(true)).toBeUndefined();
  expect(typed().length).toBeGreaterThan(0);
  expect(calls.some((call) => call.method === "pane.read")).toBeFalse();
  agent = "pi";
  calls = [];
  expect(await send()).toBeUndefined();
  expect(typed().map((call) => call.method)).toEqual(["agent.prompt"]);
});

/**
 * Codex 0.179 on Windows swallowed the Enter after a long paste: its box showed `[Pasted Content N chars]` and nothing was
 * submitted. The screens below are the recorded Ultra composer with its row replaced.
 */
const boxRead = (name: string, row?: string): void => {
  const ansi = readFileSync(new URL(`../../web/src/lib/fixtures-input-rows/codex-0.167.0/${name}.ansi`, import.meta.url), "utf8");
  colored = row === undefined ? ansi : ansi.replace("some words typed here", row);
  screen = stripVTControlCharacters(colored);
};
const enters = () => calls.filter((call) => call.method === "pane.send_keys");
const longMessage = "a long prompt ".repeat(300);
const sendLong = () => submit()("w:p1", longMessage, longMessage, Date.now()).catch((error: unknown) => error);
/** the box is empty until agent.prompt pastes; then it shows `row`, and an Enter empties it where `submits` says */
const pasting = (row: string, submits: (enters: number) => boolean): void => {
  boxRead("composer-ultra-empty-100");
  let pressed = 0;
  onCall = (call) => {
    if (call.method === "agent.prompt") boxRead("composer-ultra-draft-100", row);
    if (call.method === "pane.send_keys" && submits(++pressed)) boxRead("composer-ultra-empty-100");
  };
};

it("presses Enter again when Codex swallowed the first one after a long paste, then answers ok", async () => {
  pasting("[Pasted Content 4200 chars]", () => true);
  expect(await sendLong()).toBeUndefined();
  expect(enters()).toHaveLength(1);
  expect(enters()[0]!.params["keys"]).toEqual(["Enter"]);
});

/** a send with a 500 ms window, its waits recorded; `onWait(n)` runs as the n-th wait ends, where the screen may change */
const timedSend = (waits: number[], onWait: (count: number) => void = () => {}) => createSubmitText({
  options: { submitDelayMs: 0, codexEnterPollMs: 500, codexEnterConfirm: true, submitWait: async (ms) => { waits.push(ms); onWait(waits.length); } }, lastTyped: new Map(), attachments: new Map(), terminalAttach: async () => false,
  SUBMIT_DEADLINE_MS: 20_000, TYPED_SETTLE_MS: 0, DRAFT_CLEAR_WAIT_MS: 0, DRAFT_CLEAR_POLL_MS: 0, SUBMIT_DELAY_MS: 0,
})("w:p1", longMessage, longMessage, Date.now()).catch((error: unknown) => error);

it("answers as soon as the box is seen holding the send and then empty, without waiting out the window", async () => {
  const waits: number[] = [];
  boxRead("composer-ultra-empty-100");
  onCall = (call) => { if (call.method === "agent.prompt") boxRead("composer-ultra-draft-100", "[Pasted Content 4200 chars]"); };
  // the first look sees the paste, Codex takes the Enter before the second
  expect(await timedSend(waits, (count) => { if (count === 2) boxRead("composer-ultra-empty-100"); })).toBeUndefined();
  expect(waits).toEqual([100, 100]);
  expect(enters()).toHaveLength(0);
});

it("answers as soon as a turn has started with an empty box", async () => {
  const waits: number[] = [];
  boxRead("composer-ultra-empty-100");
  onCall = (call) => { if (call.method === "agent.prompt") paneStatus = "working"; };
  expect(await timedSend(waits)).toBeUndefined();
  expect(waits).toEqual([100]);
  expect(enters()).toHaveLength(0);
});

it("does not take a busy Codex's earlier turn for this send: an empty box at 100 ms waits, and the late paste gets its Enter", async () => {
  const waits: number[] = [];
  boxRead("composer-ultra-empty-100");
  paneStatus = "working";
  let pressed = 0;
  onCall = (call) => { if (call.method === "pane.send_keys" && ++pressed === 1) boxRead("composer-ultra-empty-100"); };
  expect(await timedSend(waits, (count) => { if (count === 5) boxRead("composer-ultra-draft-100", "[Pasted Content 4200 chars]"); })).toBeUndefined();
  expect(enters()).toHaveLength(1);
});

it("does not take an empty box at 100 ms for a sent message when the paste shows only later: Enter is pressed again", async () => {
  const waits: number[] = [];
  boxRead("composer-ultra-empty-100");
  let pressed = 0;
  onCall = (call) => { if (call.method === "pane.send_keys" && ++pressed === 1) boxRead("composer-ultra-empty-100"); };
  // empty at 100 ms, the paste on screen by the end of the 500 ms window
  expect(await timedSend(waits, (count) => { if (count === 5) boxRead("composer-ultra-draft-100", "[Pasted Content 4200 chars]"); })).toBeUndefined();
  expect(enters()).toHaveLength(1);
  expect(waits.slice(0, 5)).toEqual([100, 100, 100, 100, 100]);
});

it("answers pasted_not_sent after three more Enters when the box still holds the send, so the draft stays", async () => {
  pasting("[Pasted Content 4200 chars]", () => false);
  const refused = await sendLong();
  expect(refused).toBeInstanceOf(HerdrError);
  expect((refused as HerdrError).code).toBe("pasted_not_sent");
  expect(enters()).toHaveLength(3);
});

/** the plain screen with `rows` in the composer, over the model line */
const composer = (...rows: string[]): string => `\n  Local  ctrl+x b cycle\n\n\n› ${rows.join("\n")}\n\n  GPT-6.2-Sol medium · /tmp/work\n`;
const holds = (message: string, ...rows: string[]) => { screen = composer(...rows); return codexBoxHolds("w:p1", message); };

it("takes the second of three Enters as enough, and a message wrapped over rows as this send", async () => {
  screen = composer("Ask Codex to do anything").replace("medium", "medium\n  ? for shortcuts");
  const empty = screen;
  let pressed = 0;
  onCall = (call) => {
    if (call.method === "agent.prompt") screen = composer("please look at the failing", "  build and say why");
    if (call.method === "pane.send_keys" && ++pressed === 2) screen = empty;
  };
  const message = "please look at the failing build and say why";
  expect(await submit()("w:p1", message, message, Date.now()).catch((error: unknown) => error)).toBeUndefined();
  expect(enters()).toHaveLength(2);
});

it("never presses Enter over another draft or an already submitted send", async () => {
  pasting("some other words typed there", () => true);
  expect(await sendLong()).toBeUndefined();
  expect(enters()).toEqual([]);
  calls = [];
  boxRead("composer-ultra-empty-100");
  onCall = undefined;
  expect(await sendLong()).toBeUndefined();
  expect(enters()).toEqual([]);
});

it("takes the box as this send only when all of it is the message", async () => {
  expect(await holds("ok", "ok")).toBe("mine");
  expect(await holds("first line\n\nthird line", "first line", "", "  third line")).toBe("mine");
  expect(await holds("a".repeat(30), "a".repeat(20), `  ${"a".repeat(10)}`)).toBe("mine");
  // a new draft that starts like the send, or that the send starts with
  expect(await holds("ok", "ok, and also delete the old branch")).toBe("other");
  expect(await holds("ok", "ok", "  and also delete the old branch")).toBe("other");
  expect(await holds("hello from chat", "hello from chat later")).toBe("other");
  expect(await holds("hello from chat", "h")).toBe("other");
  expect(await holds("a message long enough to share its first forty characters", "a message long enough to share its first", "  words only")).toBe("other");
  expect(await holds("first line\nsecond line", "first line")).toBe("other");
});

it("takes a pasted placeholder as this send only when its count is the message's", async () => {
  const message = "x".repeat(4200);
  for (const row of ["[Pasted Content 4200 chars]", "[Pasted Content 4201 chars]", "[Pasted Content 4200 chars] #2"]) expect(await holds(message, row), row).toBe("mine");
  // a code point outside the BMP counts once
  expect(await holds("😀".repeat(1500), "[Pasted Content 1500 chars]")).toBe("mine");
  for (const row of ["[Pasted Content 8000 chars]", "[Pasted Content 4100 chars]", "[Pasted Content 4200 chars] and more"]) expect(await holds(message, row), row).toBe("other");
  expect(await holds("ok", "[Pasted Content 4200 chars]")).toBe("other");
});

it("reads the box from the plain screen alone, as recorded from Codex 0.179 on Windows (a long paste, Enter swallowed)", async () => {
  const frame = (row: string, hint: string): string => `\n  Local  ctrl+x b cycle\n\n\n${row}\n\n  GPT-6.2-Sol medium · B:\\Claude\\scratch-codex${hint}`;
  screen = frame("› Ask Codex to do anything", "\n  ← for agents · ? for shortcuts");
  const pasted = "p".repeat(3662);
  onCall = (call) => {
    if (call.method === "agent.prompt") screen = frame("› [Pasted Content 3662 chars]", "");
    if (call.method === "pane.send_keys") screen = frame("› Ask Codex to do anything", "\n  ← for agents · ? for shortcuts");
  };
  expect(await submit()("w:p1", pasted, pasted, Date.now()).catch((error: unknown) => error)).toBeUndefined();
  expect(enters()).toHaveLength(1);
});

it("answers a Codex send as sent when the box cannot be read, and never types it again", async () => {
  pasting("[Pasted Content 4200 chars]", () => false);
  const base = onCall;
  onCall = (call) => {
    base?.(call);
    if (call.method === "agent.prompt") readsFail = true;
  };
  expect(await sendLong()).toBeUndefined();
  expect(enters()).toEqual([]);
  expect(calls.filter((call) => call.method === "pane.send_text")).toEqual([]);
});

it("leaves the Enter check off where it is not asked for (not Windows)", async () => {
  pasting("[Pasted Content 4200 chars]", () => false);
  const off = createSubmitText({
    options: { submitDelayMs: 0, codexEnterPollMs: 0, codexEnterConfirm: false }, lastTyped: new Map(), attachments: new Map(), terminalAttach: async () => false,
    SUBMIT_DEADLINE_MS: 20_000, TYPED_SETTLE_MS: 0, DRAFT_CLEAR_WAIT_MS: 0, DRAFT_CLEAR_POLL_MS: 0, SUBMIT_DELAY_MS: 0,
  });
  expect(await off("w:p1", longMessage, longMessage, Date.now()).catch((error: unknown) => error)).toBeUndefined();
  expect(enters()).toEqual([]);
});

it("leaves a Codex box holding another draft under an [Image #1] alone, and answers ok", async () => {
  const message = "@C:\\Users\\me\\Desktop\\Claude\\.ovis\\paste-20261220-101010-0123abcd.png see prompt";
  // another draft's words under an image: not this message, so no Enter is pressed and nothing is refused
  pasting("[Image #1] something else typed here", () => false);
  expect(await submit()("w:p1", message, message, Date.now()).catch((error: unknown) => error)).toBeUndefined();
  expect(enters()).toEqual([]);
});

it("presses Enter again when Codex swallowed it and its box shows the pasted image as [Image #1] with the words", async () => {
  const message = "@C:\\Users\\me\\Desktop\\Claude\\.ovis\\paste-20261220-101010-0123abcd.png see prompt";
  pasting("[Image #1] see prompt", (pressed) => pressed === 1);
  expect(await submit()("w:p1", message, message, Date.now()).catch((error: unknown) => error)).toBeUndefined();
  expect(enters()).toHaveLength(1);
});

const IMG = "@C:\\Users\\me\\Desktop\\Claude\\.ovis\\paste-20261220-101010-0123abcd.png";
it("reads image mentions only as Windows or POSIX image paths", () => {
  expect("see @C:\\a\\x.png and @/tmp/p/y.JPG".match(IMAGE_MENTION)).toEqual(["@C:\\a\\x.png", "@/tmp/p/y.JPG"]);
  expect("no image here\nsecond  line".match(IMAGE_MENTION)).toBeNull();
  expect(`${IMG} words`.match(IMAGE_MENTION)).toEqual([IMG]);
});
it("does not take another draft for this message: a message with doubled spaces and no image, a short-prefix box, a message of images alone", async () => {
  const multi = "first  line   with  doubled spaces";
  pasting("[Image #1] foo", () => false);
  expect(await submit()("w:p1", multi, multi, Date.now()).catch((error: unknown) => error)).toBeUndefined();
  expect(enters()).toEqual([]);
  const long = `${IMG} ${"a long sentence about nothing ".repeat(3)}`;
  pasting("[Image #1] a", () => false);
  expect(await submit()("w:p1", long, long, Date.now()).catch((error: unknown) => error)).toBeUndefined();
  expect(enters()).toEqual([]);
  pasting("[Image #1] words of someone else", () => false);
  expect(await submit()("w:p1", IMG, IMG, Date.now()).catch((error: unknown) => error)).toBeUndefined();
  expect(enters()).toEqual([]);
});

it("presses Enter alone when Codex's box already holds exactly the message (a paste whose Enter was withheld)", async () => {
  screen = stripVTControlCharacters(readFileSync(new URL("../../web/src/lib/fixtures-input-rows/codex-0.167.0/composer-ultra-draft-100.ansi", import.meta.url), "utf8"));
  colored = readFileSync(new URL("../../web/src/lib/fixtures-input-rows/codex-0.167.0/composer-ultra-draft-100.ansi", import.meta.url), "utf8");
  const sendText = (text: string) => createSubmitText({
    options: { submitDelayMs: 0, codexEnterConfirm: false }, lastTyped: new Map(), attachments: new Map(), terminalAttach: async () => false,
    SUBMIT_DEADLINE_MS: 20_000, TYPED_SETTLE_MS: 0, DRAFT_CLEAR_WAIT_MS: 0, DRAFT_CLEAR_POLL_MS: 0, SUBMIT_DELAY_MS: 0,
  })("w:p1", text, text, Date.now(), false).catch((error: unknown) => error);
  expect(await sendText("some words  typed here")).toBeUndefined();
  expect(typed().map((call) => [call.method, call.params["keys"] ?? call.params["text"]])).toEqual([["pane.send_keys", ["Enter"]]]);
  // other or longer words in the box are still the user's draft: refused, nothing pressed
  calls = [];
  expect(await sendText("some words typed here and more")).toMatchObject({ code: "input_draft" });
  expect(typed()).toEqual([]);
});

it("never presses Enter alone for a Codex draft that goes on under its first row", async () => {
  // the first row is the chat message, but the draft has more: its Enter would send all of it
  screen = "» some words typed here\n  and a second line the chat never had\n\n  GPT-6.1-Sol ultra · /home/tester0/work\n";
  colored = "\u001b[0m\u001b[1m\u001b[38;2;186;130;255m»\u001b[0m some words typed here\n  and a second line the chat never had\n\n  \u001b[0m\u001b[38;2;246;226;183mGPT-6.1-Sol ultra\u001b[0m · /home/tester0/work\n";
  const sendText = (text: string) => createSubmitText({
    options: { submitDelayMs: 0, codexEnterConfirm: false }, lastTyped: new Map(), attachments: new Map(), terminalAttach: async () => false,
    SUBMIT_DEADLINE_MS: 20_000, TYPED_SETTLE_MS: 0, DRAFT_CLEAR_WAIT_MS: 0, DRAFT_CLEAR_POLL_MS: 0, SUBMIT_DELAY_MS: 0,
  })("w:p1", text, text, Date.now(), false).catch((error: unknown) => error);
  expect(await sendText("some words typed here")).toMatchObject({ code: "input_draft" });
  expect(typed()).toEqual([]);
});

/** Codex's composer holding `words`, typed (the terminal's own colour) or as a dim placeholder */
const composerWith = (words: string, dim = false): void => {
  screen = `» ${words}\n\n  GPT-6.1-Sol ultra · /home/tester0/work\n`;
  colored = `\u001b[0m\u001b[1m\u001b[38;2;186;130;255m»\u001b[0m ${dim ? "\u001b[2m" : ""}${words}\u001b[0m\n\n  \u001b[0m\u001b[38;2;246;226;183mGPT-6.1-Sol ultra\u001b[0m · /home/tester0/work\n`;
};
const sendWords = (submission?: Parameters<ReturnType<typeof createSubmitText>>[6]) => createSubmitText({
  options: { submitDelayMs: 0, codexEnterConfirm: false }, lastTyped: new Map(), attachments: new Map(), terminalAttach: async () => false,
  SUBMIT_DEADLINE_MS: 20_000, TYPED_SETTLE_MS: 0, DRAFT_CLEAR_WAIT_MS: 0, DRAFT_CLEAR_POLL_MS: 0, SUBMIT_DELAY_MS: 0,
})("w:p1", "some words typed here", "some words typed here", Date.now(), false, undefined, submission).catch((error: unknown) => error);

it("takes no Enter-only send over a dim placeholder that reads as the message", async () => {
  composerWith("some words typed here", true);
  expect(await sendWords()).toBeUndefined();
  expect(typed().map((call) => call.method)).toEqual(["agent.prompt"]);
});

it("presses no Enter when words are typed after the box was read", async () => {
  composerWith("some words typed here");
  let coloured = false, after = 0;
  onCall = (call) => {
    if (call.method !== "pane.read") return;
    if (call.params["format"] === "ansi") coloured = true;
    else if (coloured && ++after === 3) composerWith("some words typed here and more");
  };
  expect(await sendWords()).toMatchObject({ code: "input_draft" });
  expect(typed()).toEqual([]);
});

it("presses no Enter when words are typed while the writer's own target check runs", async () => {
  composerWith("some words typed here");
  const confirm = async (): Promise<boolean> => { composerWith("some words typed here and more"); return true; };
  const writer = { ...ovisWriter("composer"), targetGuard: { confirm, stillCurrent: () => true, refusal: () => undefined } };
  expect(await sendWords({ writer })).toMatchObject({ code: "input_draft" });
  expect(typed()).toEqual([]);
});
