/**
 * Which program starts Claude Code: its name `claude` wherever the PATH a pane's shell has finds it (an npm global or any other
 * install wins), else the native installer's own file, `<home>/.local/bin/claude(.exe)`, which that PATH often lacks on Windows.
 * The one place both the launch (agent-launch.ts) and Ovis's own `claude -p` (pane-models/claude-model.ts) read it from.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { userHome } from "../../../../packages/protocol/user-home.ts";
import { coreConnection, hcEnv, hcMachine } from "../../herdr-core/runtime.ts";
import { userTerminalEnv } from "../../herdr-core/terminal-env.ts";
import type { HcConnection } from "../../../../packages/hc/connection.ts";

/** how long what herdr-core said about its PATH is kept: an install or a PATH change shows within it */
const KEPT_MS = 60_000;

/** The native installer's file for `home`, where it exists; null elsewhere. */
export function nativeClaude(home: string = userHome() || homedir(), platform: string = process.platform, exists: (path: string) => boolean = existsSync): string | null {
  if (home === "") return null;
  const file = join(home, ".local", "bin", platform === "win32" ? "claude.exe" : "claude");
  return exists(file) ? file : null;
}

/**
 * Whether `claude` is on the PATH of herdr-core: asked of the core itself (`where` or `command -v`), as Ovis's own PATH may
 * differ. `core`: the one asked, by default the one this server is on. Null where the core did not answer.
 */
export async function onCorePath(platform: string = process.platform, core?: Pick<HcConnection, "call">): Promise<boolean | null> {
  const argv = platform === "win32" ? ["where.exe", "claude"] : ["/bin/sh", "-c", "command -v claude"];
  const ran = await Promise.resolve().then(() => (core ?? coreConnection()).call("machine.exec", { argv, cwd: userHome() || homedir(), timeout: 5 }, 10_000)).catch(() => null);
  return ran && !ran.timed_out ? ran.code === 0 : null;
}

export interface ClaudeProgramOptions {
  platform?: string;
  home?: string;
  exists?: (path: string) => boolean;
  /** whether `claude` is on the PATH the command runs with; null where that is not known */
  onPath?: () => Promise<boolean | null>;
  /** the command is typed into a pane's shell, whose PATH also has the login shell's folders (terminal-env.ts forCore) */
  pane?: boolean;
  /** the PATH of the login shell; undefined where none is read (Windows) */
  loginPath?: () => Promise<string | undefined>;
}

const userLoginPath = async (): Promise<string | undefined> => (await userTerminalEnv(hcEnv() ?? process.env).catch(() => undefined))?.["PATH"];

let kept: { at: number; platform: string; found: Promise<boolean | null> } | null = null;

/**
 * The native installer's file to start Claude Code with, or null to start it by its name. Null whenever the name is found
 * on the PATH it will run with, where the file does not exist, and for another machine of the core (its home is not this PC's).
 */
export async function claudeProgram(options: ClaudeProgramOptions = {}): Promise<string | null> {
  if (hcMachine() !== null) return null;
  const platform = options.platform ?? process.platform;
  const file = nativeClaude(options.home, platform, options.exists);
  if (file === null) return null;
  let found: boolean | null;
  if (options.onPath) found = await options.onPath();
  else {
    const now = Date.now();
    if (kept === null || kept.platform !== platform || now - kept.at >= KEPT_MS) kept = { at: now, platform, found: onCorePath(platform) };
    found = await kept.found;
  }
  // the core gave no answer: this server's own PATH is the next best
  if (found === null) found = Bun.which("claude") !== null;
  if (!found && options.pane) {
    const path = await (options.loginPath ?? userLoginPath)();
    found = path !== undefined && path !== "" && Bun.which("claude", { PATH: path }) !== null;
  }
  return found ? null : file;
}

/** Forgets what herdr-core said about its PATH (tests). */
export function forgetClaudePath(): void { kept = null; }

/** Whether Claude Code is installed here: on a PATH, or by the native installer. */
export function claudeInstalled(onPath: boolean, options: Pick<ClaudeProgramOptions, "platform" | "home" | "exists"> = {}): boolean {
  return onPath || (hcMachine() === null && nativeClaude(options.home, options.platform, options.exists) !== null);
}
