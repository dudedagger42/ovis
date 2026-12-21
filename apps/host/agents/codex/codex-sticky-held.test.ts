import { beforeEach, describe, expect, it } from "bun:test";
import { heldBindingsForTests, stickyHeld, type StickyDeps } from "./codex.ts";

const path = "/home/.codex/sessions/rollout-a.jsonl";
const seed = (proved = 1_000) => heldBindingsForTests.set("p", { processes: "codex:1", home: "/home/.codex", path, proved });
const deps = (over: Partial<StickyDeps> = {}): StickyDeps => ({
  now: 2_000, exists: () => true, newerThread: () => false, screen: async () => "› hello\n• hi there", matches: () => path, unused: () => false, running: async () => "codex:1", ...over,
});
const ask = (over: Partial<StickyDeps> = {}, processes = "codex:1", remote = false, home = "/home/.codex") => stickyHeld("p", home, processes, remote, deps(over));

describe("stickyHeld", () => {
  beforeEach(() => { heldBindingsForTests.clear(); seed(); });

  it("keeps the last proved rollout, as inferred, while nothing says the pane moved on", async () => {
    expect(await ask()).toEqual({ path, how: "inferred" });
  });

  it("ends when the screen no longer matches it", async () => {
    expect(await ask({ matches: () => null })).toBeNull();
    expect(await ask()).toBeNull();
  });

  it("ends when Codex was restarted while it was read", async () => {
    expect(await ask({ running: async () => "codex:2" })).toBeNull();
    expect(await ask()).toBeNull();
  });

  it("ends after a minute", async () => {
    expect(await ask({ now: 1_000 + 60_000 })).toBeNull();
    expect(await ask()).toBeNull();
  });

  it("ends when /new, /resume or a fork made a thread since the proof", async () => {
    expect(await ask({ newerThread: () => true })).toBeNull();
    seed();
    expect(await ask({ matches: () => "/home/.codex/sessions/other.jsonl" })).toBeNull();
  });

  it("ends on the start screen, the sidebar, or an unreadable screen", async () => {
    expect(await ask({ screen: async () => null })).toBeNull();
    seed();
    expect(await ask({ unused: () => true })).toBeNull();
    seed();
    expect(await ask({ screen: async () => "│ main │ side\n│ Ask a follow-up question\n" })).toBeNull();
  });

  it("ends for a gone file, another home, another Codex, or a remote one", async () => {
    expect(await ask({ exists: () => false })).toBeNull();
    seed(); expect(await ask({}, "codex:2")).toBeNull();
    seed(); expect(await ask({}, "codex:1", false, "/other")).toBeNull();
    seed(); expect(await ask({}, "codex:1", true)).toBeNull();
  });
});
