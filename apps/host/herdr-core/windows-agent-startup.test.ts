import { describe, expect, test } from "bun:test";
import type { ProcessRow } from "../platform/windows-processes.ts";
import { windowsStartupAgent } from "./windows-agent-startup.ts";

const row = (pid: number, parent: number, path: string, commandLine = path): ProcessRow => ({ pid, parent, path, commandLine });
const CODEX = "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.exe";

describe("an agent read from a Windows terminal's process tree before it reports", () => {
  test("names Codex run by the terminal itself, under node, or under a shell", () => {
    expect(windowsStartupAgent([row(10, 1, CODEX)], 10)).toBe("codex");
    expect(windowsStartupAgent([row(10, 1, "C:\\Windows\\System32\\cmd.exe"), row(11, 10, "C:\\Program Files\\nodejs\\node.exe", `node "C:\\x\\node_modules\\@openai\\codex\\bin\\codex.js" --no-daemon`), row(12, 11, CODEX)], 10)).toBe("codex");
    expect(windowsStartupAgent([row(10, 1, "C:\\Windows\\System32\\cmd.exe"), row(11, 10, CODEX)], 10)).toBe("codex");
  });

  test("names Claude, and nothing for an idle shell, another program, or two agents", () => {
    expect(windowsStartupAgent([row(10, 1, "cmd.exe"), row(11, 10, "C:\\Users\\u\\.local\\bin\\claude.exe")], 10)).toBe("claude");
    expect(windowsStartupAgent([row(10, 1, "C:\\Windows\\System32\\cmd.exe")], 10)).toBeNull();
    expect(windowsStartupAgent([row(10, 1, "cmd.exe"), row(11, 10, "C:\\Windows\\notepad.exe")], 10)).toBeNull();
    expect(windowsStartupAgent([row(10, 1, "cmd.exe"), row(11, 10, CODEX), row(12, 10, "C:\\Users\\u\\.local\\bin\\claude.exe")], 10)).toBeNull();
    expect(windowsStartupAgent([row(10, 1, "cmd.exe"), row(11, 99, CODEX)], 10)).toBeNull();
  });

  test("names nothing for a script's workers, Claude's -p runs, Codex subcommands, or a grandchild under python", () => {
    const claude = "C:\\Users\\u\\.local\\bin\\claude.exe";
    expect(windowsStartupAgent([row(10, 1, "cmd.exe"), row(11, 10, claude, `${claude} -p "summarise"`)], 10)).toBeNull();
    expect(windowsStartupAgent([row(10, 1, "cmd.exe"), row(11, 10, claude, `${claude} --print --model x`)], 10)).toBeNull();
    expect(windowsStartupAgent([row(10, 1, "cmd.exe"), row(11, 10, CODEX, `${CODEX} exec "fix it"`)], 10)).toBeNull();
    expect(windowsStartupAgent([row(10, 1, "cmd.exe"), row(11, 10, CODEX, `${CODEX} -c model=x mcp-server`)], 10)).toBeNull();
    expect(windowsStartupAgent([row(10, 1, "cmd.exe"), row(11, 10, CODEX, `${CODEX} app-server`)], 10)).toBeNull();
    expect(windowsStartupAgent([row(10, 1, "cmd.exe"), row(11, 10, "C:\\Python312\\python.exe"), row(12, 11, claude)], 10)).toBeNull();
    expect(windowsStartupAgent([row(10, 1, "cmd.exe"), row(11, 10, "C:\\Windows\\System32\\WindowsPowerShell\\powershell.exe"), row(12, 11, CODEX)], 10)).toBeNull();
    expect(windowsStartupAgent([row(10, 1, "cmd.exe"), row(11, 10, CODEX, `${CODEX} --no-daemon -m gpt resume`)], 10)).toBe("codex");
  });

  test("names nothing for an orphan whose dead parent's number the shell or its launcher now holds", () => {
    const at = (pid: number, parent: number, path: string, started: number): ProcessRow => ({ ...row(pid, parent, path), started });
    expect(windowsStartupAgent([at(10, 1, "cmd.exe", 2_000), at(11, 10, CODEX, 1_000)], 10)).toBeNull();
    expect(windowsStartupAgent([at(10, 1, "cmd.exe", 1_000), at(11, 10, "node.exe", 3_000), at(12, 11, CODEX, 2_000)], 10)).toBeNull();
    expect(windowsStartupAgent([at(10, 1, "cmd.exe", 1_000), at(11, 10, CODEX, 2_000)], 10)).toBe("codex");
  });

  test("names nothing for Claude run by a program or for a job that is no chat", () => {
    const claude = "C:\\Users\\u\\.local\\bin\\claude.exe";
    const named = (rest: string) => windowsStartupAgent([row(10, 1, "cmd.exe"), row(11, 10, claude, `${claude} ${rest}`)], 10);
    for (const rest of ["-cp \"x\"", "-pc", "--input-format stream-json", "--output-format=stream-json", "mcp serve", "update", "doctor", "config list",
      "install", "setup-token", "plugin list", "--model x mcp list", "--verbose auth login"]) expect(named(rest), rest).toBeNull();
    for (const rest of ["--model mcp", "--resume", "\"update the readme\"", "-- update", "--continue"]) expect(named(rest), rest).toBe("claude");
  });
});
