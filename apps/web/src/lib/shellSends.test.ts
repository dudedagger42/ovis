import { afterAll, beforeAll, expect, it } from "bun:test";
import { paneLifetimes } from "./paneLifetime.ts";
import { allowShellSends, allowUncheckedSends, chatAgentOnly, noteTerminalAttach, shellSendsAllowed, shellTerminal } from "./shellSends.ts";
import { storedShellPick, writeStoredView } from "./viewStorageCache.ts";

const values = new Map<string, string>();
const storage = {
  get length() { return values.size; }, key: (index: number) => [...values.keys()][index] ?? null,
  getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); },
};
const before = Object.getOwnPropertyDescriptor(globalThis, "window");
beforeAll(() => { Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: storage, addEventListener() {} } }); });
afterAll(() => { if (before) Object.defineProperty(globalThis, "window", before); else Reflect.deleteProperty(globalThis, "window"); });

type Seen = [paneId: string, agent: string | null, terminal?: string];
/** a PC's snapshot, as the page draws it */
function draw(machine: string, lifetime: string, ...panes: Seen[]): void {
  paneLifetimes.observe([{ id: machine, snapshot: { herdr_lifetime: lifetime, panes: panes.map(([pane_id, agent, terminal = `t-${pane_id}`]) => ({ pane_id, terminal_id: terminal, ...(agent ? { agent } : {}) })) } }] as unknown as Parameters<typeof paneLifetimes.observe>[0]);
}

it("sends for an agent alone to a pane with no agent, and asks the PC to check where one runs", () => {
  draw("m1", "L1", ["p1", "claude"], ["p2", null]);
  expect(chatAgentOnly("m1", "p1", "ls")).toBe("if-supported");
  expect(chatAgentOnly("m1", "p2", "ls")).toBe(true);
  // a pane no snapshot named is not known to run anything
  expect(chatAgentOnly("m1", "p9", "ls")).toBe(true);
});

it("leaves an OpenCode message with an @ mention to be typed, as the host would attach it", () => {
  draw("m2", "L1", ["p1", "opencode"], ["p2", "claude"]);
  expect(chatAgentOnly("m2", "p1", "@effect apply it")).toBe(false);
  expect(chatAgentOnly("m2", "p1", "@my.skill apply it")).toBe(false);
  expect(chatAgentOnly("m2", "p1", "mail a@b.c")).toBe("if-supported");
  expect(chatAgentOnly("m2", "p2", "@effect apply it")).toBe("if-supported");
});

it("sends as before from a chat that is the pane's only view, until an agent has been seen in it", () => {
  noteTerminalAttach("m3", false);
  draw("m3", "L1", ["p1", null]);
  expect(chatAgentOnly("m3", "p1", "ls")).toBe(false);
  draw("m3", "L1", ["p1", "codex"]);
  draw("m3", "L1", ["p1", null]);
  expect(chatAgentOnly("m3", "p1", "ls")).toBe(true);
  // a new terminal under the same pane ID has shown none
  draw("m3", "L1", ["p1", null, "t-new"]);
  expect(chatAgentOnly("m3", "p1", "ls")).toBe(false);
});

it("remembers an agent seen in a pane past a reload", () => {
  noteTerminalAttach("m4", false);
  values.set("ovis:agent-seen", JSON.stringify(["m4\u0000t-p1"]));
  draw("m4", "L1", ["p1", null]);
  expect(chatAgentOnly("m4", "p1", "ls")).toBe(true);
});

it("keeps a Chat picked over no agent a chat with the shell, until an agent is seen there", () => {
  draw("m5", "L1", ["p1", null], ["p2", "claude"]);
  expect(shellTerminal("m5", "p1")).toBe("t-p1");
  expect(shellTerminal("m5", "p2")).toBeNull();
  writeStoredView("m5", "p1", "chat", shellTerminal("m5", "p1"));
  expect(chatAgentOnly("m5", "p1", "ls")).toBe(false);
  // the app's own move to the chat keeps the pick
  writeStoredView("m5", "p1", "chat");
  expect(chatAgentOnly("m5", "p1", "ls")).toBe(false);
  draw("m5", "L1", ["p1", "claude"]);
  draw("m5", "L1", ["p1", null]);
  expect(storedShellPick("m5", "p1")).toBeNull();
  expect(chatAgentOnly("m5", "p1", "ls")).toBe(true);
});

it("counts a stored Chat pick without the fact, or of another terminal, as made over an agent", () => {
  draw("m6", "L1", ["p1", null], ["p2", null]);
  writeStoredView("m6", "p1", "chat");
  expect(chatAgentOnly("m6", "p1", "ls")).toBe(true);
  writeStoredView("m6", "p2", "chat", "t-earlier");
  expect(chatAgentOnly("m6", "p2", "ls")).toBe(true);
});

it("opts in that pane alone, until an agent is seen there or the herdr changes", () => {
  draw("m7", "L1", ["p1", null], ["p2", null]);
  draw("m8", "L1", ["p1", null]);
  allowShellSends("m7", "p1");
  expect(chatAgentOnly("m7", "p1", "ls")).toBe(false);
  expect(chatAgentOnly("m7", "p2", "ls")).toBe(true);
  expect(chatAgentOnly("m8", "p1", "ls")).toBe(true);
  draw("m7", "L1", ["p1", "claude"], ["p2", null]);
  draw("m7", "L1", ["p1", null], ["p2", null]);
  expect(shellSendsAllowed("m7", "p1")).toBe(false);

  // another herdr giving out the same pane and terminal IDs inherits nothing
  allowShellSends("m7", "p1");
  draw("m7", "L2", ["p1", null], ["p2", null]);
  expect(shellSendsAllowed("m7", "p1")).toBe(false);

  allowShellSends("m7", "p1");
  draw("m7", "L2", ["p1", null, "t-new"]);
  expect(shellSendsAllowed("m7", "p1")).toBe(false);
});

it("keeps a bounded list of the terminals an agent was seen in", () => {
  for (let n = 0; n < 520; n++) draw("m9", "L1", ["p1", "claude", `t-${n}`]);
  const kept = JSON.parse(values.get("ovis:agent-seen")!) as string[];
  expect(kept.length).toBe(500);
  expect(kept.at(-1)).toBe("m9\u0000t-519");
});

it("knows the agent's terminal under the pane's new ID after a move", () => {
  noteTerminalAttach("m10", false);
  draw("m10", "L1", ["w1:p1", "claude", "t-moved"]);
  draw("m10", "L1", ["w2:p1", null, "t-moved"]);
  expect(chatAgentOnly("m10", "w2:p1", "ls")).toBe(true);
  expect(shellTerminal("m10", "w2:p1")).toBeNull();
});

it("allows unchecked sends over one agent in one pane, until it goes or changes", () => {
  draw("m11", "L1", ["p1", "kiro"], ["p2", "kiro"]);
  allowUncheckedSends("m11", "p1");
  expect(chatAgentOnly("m11", "p1", "ls")).toBe(false);
  expect(chatAgentOnly("m11", "p2", "ls")).toBe("if-supported");
  draw("m11", "L1", ["p1", null], ["p2", "kiro"]);
  expect(chatAgentOnly("m11", "p1", "ls")).toBe(true);
  draw("m11", "L1", ["p1", "kiro"], ["p2", "kiro"]);
  expect(chatAgentOnly("m11", "p1", "ls")).toBe("if-supported");
  allowUncheckedSends("m11", "p1");
  draw("m11", "L1", ["p1", "claude"], ["p2", "kiro"]);
  draw("m11", "L1", ["p1", "kiro"], ["p2", "kiro"]);
  expect(chatAgentOnly("m11", "p1", "ls")).toBe("if-supported");
});

it("opts no pane with an agent in to shell sends", () => {
  draw("m12", "L1", ["p1", "claude"]);
  allowShellSends("m12", "p1");
  expect(shellSendsAllowed("m12", "p1")).toBe(false);
});
