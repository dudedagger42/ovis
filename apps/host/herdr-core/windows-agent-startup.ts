import { firstOperand } from "../agents/claude/claude-argv.ts";
import { processAgent } from "../../../packages/hc/agent-identity.ts";
import { windowsArgv, type ProcessRow } from "../platform/windows-processes.ts";

/** The agents whose first-run screens (sign-in, folder trust) are drawn before they report any status. */
const STARTUP_AGENTS: ReadonlySet<string> = new Set(["codex", "claude"]);

// Codex 0.177.4's commands other than the chat TUI, resume and fork.
export const NON_INTERACTIVE_CODEX = new Set(["agents", "exec", "e", "review", "login", "logout", "mcp", "plugin", "app-server", "remote-control",
  "completion", "update", "doctor", "sandbox", "debug", "queue", "archive", "delete", "migrate-rollouts", "migrate-nfs-db", "unarchive",
  "exec-server", "features", "help", "-h", "--help", "-V", "--version", "mcp-server", "apply", "a", "cloud", "proto", "responses-api-proxy", "stdio-to-uds", "generate-ts"]);

export const CODEX_VALUE_FLAGS = new Set(["-c", "--config", "--enable", "--disable", "--env", "-i", "--image", "-m", "--model",
  "--local-provider", "-p", "--profile", "-s", "--sandbox", "-C", "--cd", "--add-dir", "-a", "--ask-for-approval", "--remote-auth-token-env"]);

/** Claude Code's commands that open no chat: servers, setup and the management of its jobs (`attach` does open one). */
const NON_INTERACTIVE_CLAUDE = new Set(["agents", "auth", "auto-mode", "config", "daemon", "doctor", "gateway", "install", "kill", "logs",
  "mcp", "migrate-installer", "plugin", "plugins", "project", "remote-control", "rc", "respawn", "rm", "setup-token", "stop", "ultrareview",
  "update", "upgrade"]);

/** Options under which Claude answers a program, not a person at the terminal. */
const CLAUDE_PROGRAM_OPTIONS = new Set(["-p", "--print", "--input-format", "--output-format"]);

/** Programs a launcher runs through: the agent's own is their child (`node codex.js`, a `.cmd` shim). */
const SHIMS = new Set(["node", "node.exe", "cmd", "cmd.exe", "bun", "bun.exe"]);

const base = (word: string): string => (word.split(/[\\/]/).pop() ?? "").toLowerCase();

/** Whether `argv` is the agent's chat TUI: not Claude run by a program or for another job, not a Codex subcommand that is no TUI. */
function interactive(agent: string, argv: readonly string[]): boolean {
  const at = argv.findIndex((word) => /^(?:codex|claude)(?:-[a-z0-9_-]+)?(?:\.(?:exe|js|cmd))?$/i.test(base(word)));
  const args = argv.slice(at < 0 ? 1 : at + 1);
  if (agent === "claude") {
    // `-p` also stands joined to other short flags (`-cp`)
    if (args.some((word) => CLAUDE_PROGRAM_OPTIONS.has(word.split("=", 1)[0]!) || /^-[cv]*p/.test(word))) return false;
    const operand = firstOperand(args);
    // after `--` it is a prompt, whatever it says
    return operand < 0 || args[operand - 1] === "--" || !NON_INTERACTIVE_CLAUDE.has(args[operand]!);
  }
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (CODEX_VALUE_FLAGS.has(word)) { i++; continue; }
    if (word.startsWith("-") && word !== "-h" && word !== "--help" && word !== "-V" && word !== "--version") continue;
    return !NON_INTERACTIVE_CODEX.has(word);
  }
  return true;
}

/**
 * Display evidence only, the Windows counterpart of linuxCodexStartup: the agent a terminal's own program, or its shell's
 * direct child (through `node` and `cmd` launchers), names before the agent has reported a status, so a Codex waiting at
 * its sign-in or folder-trust menu is in the roster as Codex and not a shell. Anything further down (a script's workers,
 * a grandchild under python), Claude's `-p` runs and either agent's non-chat subcommands are no TUI and name none. Never a conversation or
 * input target. Exactly one agent must be running: two (or two kinds) name none.
 */
export function windowsStartupAgent(rows: readonly ProcessRow[], shellPid: number): string | null {
  const argvOf = (row: ProcessRow): string[] => { const words = windowsArgv(row.commandLine ?? ""); return row.path ? [row.path, ...words.slice(1)] : words; };
  const found: string[] = [];
  const named = (row: ProcessRow): boolean => {
    const argv = argvOf(row);
    const agent = processAgent(argv, "windows");
    if (agent === null || !STARTUP_AGENTS.has(agent)) return false;
    // no age limit: an agent that reported nothing is still at its startup screen, however long ago it started
    if (interactive(agent, argv)) found.push(agent);
    return true;
  };
  const own = rows.find((row) => row.pid === shellPid);
  if (own && named(own)) return found.length === 1 ? found[0]! : null;
  const started = new Map(rows.map((row) => [row.pid, row.started]));
  const seen = new Set<number>([shellPid]);
  let level = [shellPid];
  while (level.length > 0) {
    const next: number[] = [];
    for (const row of rows) {
      if (!level.includes(row.parent) || seen.has(row.pid)) continue;
      // Windows hands a finished parent's number on: an older process is no child of the one holding it now (descendantProcesses)
      const parentStarted = started.get(row.parent);
      if (row.started !== undefined && parentStarted !== undefined && row.started < parentStarted) continue;
      seen.add(row.pid);
      if (named(row)) continue;
      // only a launcher's own children count: a python or a shell below is a script's, not the pane's agent
      if (SHIMS.has(base(row.path ?? argvOf(row)[0] ?? ""))) next.push(row.pid);
    }
    level = next;
  }
  return new Set(found).size === 1 && found.length === 1 ? found[0]! : null;
}
