import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentController, SessionManager } from "../core/index.ts";
import * as herdr from "../herdr/client.ts";
import { handleWorkspaceRequest } from "./workspace-routes.ts";
import { claudeAccountEnv, localClaudeAccounts } from "../services/usage/usage.ts";
import { systemUsageContext } from "../services/usage/usage-system.ts";

function fixture() {
  let runtime = "first";
  const replace = () => { runtime = "replacement"; };
  const sessions = new SessionManager(() => runtime);
  const agents = new AgentController({}, sessions);
  const unexpected = (): never => { throw new Error("Unexpected workspace operation"); };
  const post = async (path: string, body: object) => {
    const url = new URL(path, "http://test.invalid");
    const request = new Request(url, { method: "POST", body: JSON.stringify(body) });
    const response = await handleWorkspaceRequest(request, url, path, { timeout() {} }, {
      sessions, agents, broadcastAll: unexpected,
      askFirstMessage: () => ({ at() {}, end() {} }),
      queueFirstMessage: async (_pane, text) => {
        replace();
        return { id: "accepted", text, request_id: 1, state: "queued", created_at: "" };
      },
    }, unexpected);
    expect(response?.status).toBe(409);
    const result = await response!.json();
    expect(result).not.toHaveProperty("pane_id");
    expect(result).not.toHaveProperty("workspace_id");
    return result;
  };
  return { sessions, agents, post, replace };
}

it("returns the accepted first-message receipt without an obsolete pane after a runtime change", async () => {
  const { sessions, agents, post } = fixture();
  spyOn(sessions, "create").mockResolvedValue({ workspace_id: "old", pane_id: "old", terminal_id: "old" });
  spyOn(agents, "launch").mockResolvedValue({ agent_started: true });
  const result = await post("/api/workspace/create", { agent: { kind: "claude" }, first_message: "hello" });
  expect(result).toMatchObject({ error: { code: "first_message_interrupted" }, first_message: { id: "accepted" } });
});

it.each(["created", "launched"])("keeps the checkout details if the runtime changes after the worktree is %s", async step => {
  const { agents, post, replace } = fixture();
  const worktree = { path: "/example/checkout", branch: "new" };
  using _create = spyOn(herdr, "worktreeCreate").mockImplementation(async () => {
    if (step === "created") replace();
    return { worktree, root_pane: { pane_id: "old" } } as Awaited<ReturnType<typeof herdr.worktreeCreate>>;
  });
  const launch = spyOn(agents, "launch").mockImplementation(async () => { replace(); return { agent_started: true }; });
  const result = await post("/api/worktree/create", { workspace_id: "old", branch: "new", agent: { kind: "claude" } });
  expect(result).toMatchObject({ error: { code: "worktree_created" }, ...worktree });
  expect(launch).toHaveBeenCalledTimes(step === "created" ? 0 : 1);
});

it("broadcasts session-changed immediately on POST /api/tab/close", async () => {
  const sessions = new SessionManager(() => "live");
  const agents = new AgentController({}, sessions);
  const sent: unknown[] = [];
  const closed: unknown[] = [];
  using _closeSpy = spyOn(sessions, "close").mockImplementation(async (target) => { closed.push(target); });
  const url = new URL("/api/tab/close", "http://test.invalid");
  const response = await handleWorkspaceRequest(
    new Request(url, { method: "POST", body: JSON.stringify({ tab_id: "w1:t1" }) }),
    url, "/api/tab/close", { timeout() {} },
    {
      sessions, agents,
      broadcastAll: (message) => sent.push(message),
      askFirstMessage: () => ({ at() {}, end() {} }),
      queueFirstMessage: async () => { throw new Error("unused"); },
    },
    () => { throw new Error("unused"); },
  );
  expect(response?.status).toBe(200);
  expect(closed).toEqual([{ tabId: "w1:t1" }]);
  expect(sent).toEqual([{ type: "session-changed" }]);
});

it("runs GET /api/worktree/inventory with bounded concurrency and reuses listings for sibling workspaces of the same repo", async () => {
  const sessions = new SessionManager(() => "live");
  const agents = new AgentController({}, sessions);
  let active = 0;
  let peak = 0;
  const called: string[] = [];
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<typeof herdr.worktreeList>>>>>();
  const sixStarted = Promise.withResolvers<void>();
  using _listSpy = spyOn(herdr, "worktreeList").mockImplementation(async (workspaceId) => {
    called.push(workspaceId);
    active++;
    peak = Math.max(peak, active);
    const gate = Promise.withResolvers<Awaited<ReturnType<typeof herdr.worktreeList>>>();
    gates.set(workspaceId, gate);
    if (gates.size === 6) sixStarted.resolve();
    try { return await gate.promise; } finally { active--; }
  });
  const listingFor = (repo: string, mainWs: string, siblingWs?: string): Awaited<ReturnType<typeof herdr.worktreeList>> => ({
    source: { repo_key: `rk-${repo}`, repo_name: repo, repo_root: `/repos/${repo}`, source_checkout_path: `/repos/${repo}`, source_workspace_id: mainWs },
    worktrees: [
      { path: `/repos/${repo}`, branch: "main", label: repo, is_linked_worktree: false, is_bare: false, is_detached: false, is_prunable: false, open_workspace_id: mainWs },
      ...(siblingWs ? [{ path: `/repos/${repo}-wt`, branch: "feat", label: `${repo}-wt`, is_linked_worktree: true, is_bare: false, is_detached: false, is_prunable: false, open_workspace_id: siblingWs }] : []),
    ],
  });
  // 7 workspaces across 6 repos: w7 is a sibling worktree of w1's repo and sits past the initial 6-worker wave
  const ids = ["w1", "w2", "w3", "w4", "w5", "w6", "w7"];
  const url = new URL(`/api/worktree/inventory?${new URLSearchParams(ids.map((id) => ["workspace_id", id]))}`, "http://test.invalid");
  const pending = handleWorkspaceRequest(
    new Request(url), url, "/api/worktree/inventory", { timeout() {} },
    {
      sessions, agents, broadcastAll() {},
      askFirstMessage: () => ({ at() {}, end() {} }),
      queueFirstMessage: async () => { throw new Error("unused"); },
    },
    () => { throw new Error("unused"); },
  );
  await sixStarted.promise;
  expect(peak).toBe(6);
  gates.get("w1")!.resolve(listingFor("r1", "w1", "w7"));
  for (const id of ["w2", "w3", "w4", "w5", "w6"]) gates.get(id)!.resolve(listingFor(`r${id.slice(1)}`, id));
  const response = await pending;
  expect(response?.status).toBe(200);
  const body = await response!.json() as { entries: { workspace_id: string; listing?: { source: { source_checkout_path: string; repo_key: string } } }[] };
  expect(body.entries.map((entry) => entry.workspace_id)).toEqual(ids);
  expect(called).toEqual(["w1", "w2", "w3", "w4", "w5", "w6"]);
  expect(body.entries[6]!.listing?.source).toMatchObject({ repo_key: "rk-r1", source_checkout_path: "/repos/r1-wt" });
});

describe("agent.account on a create request", () => {
  const saved = { HOME: process.env["HOME"], USERPROFILE: process.env["USERPROFILE"], CLAUDE_CONFIG_DIR: process.env["CLAUDE_CONFIG_DIR"] };
  let home = "";

  /** a fake sign-in in `dir`: the account its config names and a token of its own */
  const signIn = (dir: string, id: string, email: string, config = join(dir, ".claude.json")) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(config, JSON.stringify({ oauthAccount: { accountUuid: id, emailAddress: email } }));
    writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: `token-${id}`, expiresAt: 9_999_999_999_999 } }));
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ovis-accounts-"));
    process.env["HOME"] = home;
    process.env["USERPROFILE"] = home;
    delete process.env["CLAUDE_CONFIG_DIR"];
    signIn(join(home, ".claude-a"), "uuid-a", "a@example.test");
    signIn(join(home, ".claude-b"), "uuid-b", "b@example.test");
    signIn(join(home, ".claude"), "uuid-default", "default@example.test", join(home, ".claude.json"));
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  async function call(path: string, body: object | null, localFolders = true) {
    const sessions = new SessionManager(() => "live");
    const agents = new AgentController({}, sessions);
    const create = spyOn(sessions, "create").mockResolvedValue({ workspace_id: "w1", pane_id: "p1", terminal_id: "t1" });
    const launch = spyOn(agents, "launch").mockResolvedValue({ agent_started: true });
    const url = new URL(path, "http://test.invalid");
    const unexpected = (): never => { throw new Error("unexpected"); };
    const response = await handleWorkspaceRequest(
      new Request(url, body === null ? { method: "GET" } : { method: "POST", body: JSON.stringify(body) }), url, path, { timeout() {} },
      { sessions, agents, broadcastAll: () => undefined, askFirstMessage: unexpected, queueFirstMessage: unexpected }, unexpected, localFolders,
    );
    return { response: response!, create, launch };
  }

  it("lists this PC's Claude sign-ins, each once, by usage key and email", async () => {
    const { response } = await call("/api/workspace/agent-accounts", null);
    expect(response.status).toBe(200);
    const listed = (await response.json()) as { claude: { key: string; label: string }[] };
    expect(listed.claude).toEqual([
      { key: "claude:uuid-default", label: "default@example.test" },
      { key: "claude:uuid-a", label: "a@example.test" },
      { key: "claude:uuid-b", label: "b@example.test" },
    ]);
  });

  it("starts the pane with the account's config folder, over an env of the request's, and never hands the agent the key", async () => {
    const { response, create, launch } = await call("/api/tab/create", { workspace_id: "w1", agent: { kind: "claude", account: "claude:uuid-b" }, env: { KEEP: "1", CLAUDE_CONFIG_DIR: "/elsewhere" } });
    expect(response.status).toBe(200);
    expect(create.mock.calls[0]![0]).toMatchObject({ workspaceId: "w1", env: { KEEP: "1", CLAUDE_CONFIG_DIR: join(home, ".claude-b") } });
    expect(launch.mock.calls[0]![1]).toEqual({ kind: "claude" });
  });

  it.each(["/api/workspace/create", "/api/tab/create"])("%s clears an inherited CLAUDE_CONFIG_DIR for the default home, and sets nothing without an account", async (path) => {
    const defaultHome = await call(path, { workspace_id: "w1", agent: { kind: "claude", account: "claude:uuid-default" } });
    expect(defaultHome.response.status).toBe(200);
    // nothing here names one: herdr's or the terminal's own environment may, which this server cannot see
    expect(defaultHome.create.mock.calls[0]![0]).toMatchObject({ env: { CLAUDE_CONFIG_DIR: "" } });
    const bare = await call(path, { workspace_id: "w1", agent: { kind: "claude" } });
    expect(bare.create.mock.calls[0]![0]).not.toHaveProperty("env");
    const none = await call("/api/workspace/create", { agent: { kind: "claude" }, env: { KEEP: "1" } });
    expect(none.create.mock.calls[0]![0]).toMatchObject({ env: { KEEP: "1" } });
  });

  it.each([
    ["a key no sign-in has", { kind: "claude", account: "claude:nobody" }],
    ["a key of another agent", { kind: "claude", account: "codex:uuid-a" }],
    ["an account of another agent kind", { kind: "codex", account: "claude:uuid-a" }],
    ["an account that is no text", { kind: "claude", account: 7 }],
  ])("refuses %s with 400 unknown_account and starts nothing", async (_name, agent) => {
    const { response, create, launch } = await call("/api/workspace/create", { agent });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "unknown_account" } });
    expect(create).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("refuses an account on a worktree, whose creation takes no environment", async () => {
    const { response } = await call("/api/worktree/create", { workspace_id: "w1", branch: "x", agent: { kind: "claude", account: "claude:uuid-a" } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "account_unsupported" } });
  });

  it("leaves out an account signed in in two homes: which one is meant cannot be told", async () => {
    signIn(join(home, ".claude-c"), "uuid-a", "a@example.test");
    writeFileSync(join(home, ".claude-c", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "token-other", expiresAt: 9_999_999_999_999 } }));
    const { response } = await call("/api/workspace/agent-accounts", null);
    const listed = (await response.json()) as { claude: { key: string }[] };
    expect(listed.claude.map((account) => account.key)).toEqual(["claude:uuid-default", "claude:uuid-b"]);
  });

  it("counts a locked sign-in as a home of its account, as the resolver does", async () => {
    signIn(join(home, ".claude"), "uuid-a", "a@example.test", join(home, ".claude.json"));
    // the default home keeps its sign-in in the keychain alone
    rmSync(join(home, ".claude", ".credentials.json"));
    const ctx = {
      ...systemUsageContext(), home, platform: "darwin" as const, env: { USER: "me" },
      keychain: async (service: string) => ({ status: service === "Claude Code-credentials" ? "locked" as const : "missing" as const }),
    };
    expect((await localClaudeAccounts(ctx)).map((account) => account.key)).toEqual(["claude:uuid-b"]);
    expect(await claudeAccountEnv(ctx, "claude:uuid-a")).toBe("unknown");
  });

  it("lists nothing and refuses an account where the folders are another PC's", async () => {
    const list = await call("/api/workspace/agent-accounts", null, false);
    expect(await list.response.json()).toEqual({ claude: [] });
    const { response, create } = await call("/api/workspace/create", { agent: { kind: "claude", account: "claude:uuid-a" } }, false);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "account_unsupported" } });
    expect(create).not.toHaveBeenCalled();
  });

  it("sets an empty CLAUDE_CONFIG_DIR for the default home when the request or the server names one", async () => {
    const asked = await call("/api/workspace/create", { agent: { kind: "claude", account: "claude:uuid-default" }, env: { CLAUDE_CONFIG_DIR: "/elsewhere", KEEP: "1" } });
    expect(asked.create.mock.calls[0]![0]).toMatchObject({ env: { CLAUDE_CONFIG_DIR: "", KEEP: "1" } });
    process.env["CLAUDE_CONFIG_DIR"] = join(home, ".claude-a");
    const inherited = await call("/api/workspace/create", { agent: { kind: "claude", account: "claude:uuid-default" } });
    expect(inherited.create.mock.calls[0]![0]).toMatchObject({ env: { CLAUDE_CONFIG_DIR: "" } });
  });
});
