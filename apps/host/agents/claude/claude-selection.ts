import { readFileSync } from "node:fs";
import { OVIS_CLAUDE_SOURCE } from "../../../../packages/protocol/live-session.ts";
import type { AgentSessionInfo, PaneInfo } from "../../../../packages/protocol/runtime-api.ts";
import { paneGet, snapshotProcessInfo, type ProcessInfo } from "../../herdr/client.ts";
import { claudeGeneration, observeClaude } from "./claude-generation.ts";
import { claudeForegroundSession } from "./claude-sessions.ts";
import { claudeProcesses } from "./transcript-claude.ts";

export { claudeGeneration, claudeObservationEpoch, forgetAbsentClaudePanes } from "./claude-generation.ts";

/** Hooks and runtime reads share one generation. A late read cannot undo a newer observed switch. */
export async function foregroundChoice(paneId: string, known?: ProcessInfo | null, capture?: (unchanged: () => boolean) => void) {
  const observe = observeClaude(paneId);
  const front = await claudeProcesses(paneId, known);
  const only = front.length === 1 ? front[0] : undefined;
  const value = only ? await claudeForegroundSession(front, undefined, capture) : null;
  return observe(only?.pid, value);
}

export async function selectedPane(paneId: string): Promise<PaneInfo> {
  return selectedClaudePane(await paneGet(paneId));
}

export function claudeSelectionCurrent(pane: Pick<PaneInfo, "pane_id" | "agent_session">): boolean {
  const session = pane.agent_session;
  if (session?.source !== OVIS_CLAUDE_SOURCE) return true;
  return session.selection !== undefined && claudeGeneration(pane.pane_id, session.value) === session.selection;
}

export function localClaude(agent: string | null | undefined): boolean {
  return agent === "claude" && !process.env["OVIS_HC_MACHINE"];
}

export async function selectedClaudePane(pane: PaneInfo, known?: ProcessInfo | null): Promise<PaneInfo> {
  if (!localClaude(pane.agent)) return pane;
  const current = await foregroundChoice(pane.pane_id, known === undefined ? snapshotProcessInfo(pane) : known);
  if (!current) return pane;
  const { value, selection } = current;
  const session: AgentSessionInfo = { agent: "claude", kind: "id", source: OVIS_CLAUDE_SOURCE, value, selection };
  return { ...pane, agent_session: session };
}

/** On Linux the terminal can change hands during the last screen read without changing either PID file. */
function foregroundStamp(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    const group = fields[2], tty = fields[4], foreground = fields[5], birth = fields[19];
    if (!birth || (tty !== "0" && group !== foreground)) return null;
    return [birth, tty, group, foreground].join("/");
  } catch { return null; }
}

/** The generation belongs to the caller, never to the later read that authorizes a write. */
export function claudeWriteTarget(paneId: string, selection: string | undefined) {
  const selected = () => selection !== undefined && claudeGeneration(paneId) === selection;
  let unchanged: (() => boolean) | undefined;
  const current = () => selected() && unchanged?.() !== false;
  const confirm = async (dialog?: () => Promise<boolean>): Promise<boolean> => {
    if (!selected()) return false;
    const live = await foregroundChoice(paneId, undefined, check => { unchanged = check; }).catch(() => null);
    if (!live || live.selection !== selection) return false;
    if (process.platform === "linux" && unchanged) {
      const record = unchanged;
      const stamp = foregroundStamp(live.pid);
      if (stamp === null) return false;
      unchanged = () => record() && foregroundStamp(live.pid) === stamp;
    }
    if (!dialog) return current();
    if (!await dialog() || !current()) return false;
    const after = await foregroundChoice(paneId).catch(() => null);
    return after?.pid === live.pid && after.selection === selection && current() && await dialog() && current();
  };
  return { current, confirm };
}

/** The one Claude process each pane's pre-session dialog was last confirmed against (claudePendingTarget). */
const pendingPins = new Map<string, number>();

/**
 * A key target for a dialog Claude draws before it has a session: the folder-trust check on a new folder. Claude
 * writes its PID record (the only way a session is named, claudeForegroundSession) after that dialog, so until then no
 * session can be pinned and claudeWriteTarget refuses every answer. The pane's one Claude process stands in: each
 * confirm re-reads the foreground, refuses when it is not exactly that process, and refuses once the process has
 * named a session (the session's own target takes over then).
 */
export function claudePendingTarget(paneId: string) {
  const current = (): boolean => pendingPins.has(paneId);
  const confirm = async (dialog?: () => Promise<boolean>): Promise<boolean> => {
    const only = async (): Promise<number | null> => {
      const front = await claudeProcesses(paneId).catch(() => []);
      // strict: a record that cannot be opened is no proof that Claude has named no session
      if (front.length !== 1 || await claudeForegroundSession(front, undefined, undefined, true).catch(() => "unknown") !== null) return null;
      return front[0]!.pid;
    };
    const pid = await only();
    const pinned = pendingPins.get(paneId);
    if (pid === null || (pinned !== undefined && pinned !== pid)) {
      pendingPins.delete(paneId);
      return false;
    }
    pendingPins.set(paneId, pid);
    if (!dialog) return true;
    if (!await dialog() || !current()) return false;
    // the pid is read again last: another Claude can take the pane while the dialog is read
    return await only() === pid && current() && await dialog() && current() && await only() === pid;
  };
  return { current, confirm };
}

export function claudePaneTarget(pane: Pick<PaneInfo, "pane_id" | "agent" | "agent_session">, preSession = false) {
  if (!localClaude(pane.agent)) return undefined;
  const session = pane.agent_session;
  if (preSession && session?.source !== OVIS_CLAUDE_SOURCE) return claudePendingTarget(pane.pane_id);
  return claudeWriteTarget(pane.pane_id, session?.source === OVIS_CLAUDE_SOURCE ? session.selection : undefined);
}
