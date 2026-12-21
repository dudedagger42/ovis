import { paneStorageId, type Machine } from "../../../../packages/protocol/machines.ts";
import { paneLifetimes } from "./paneLifetime.ts";
import { forgetShellPick, storedShellPick } from "./viewStorageCache.ts";
import type { AgentOnly } from "./wsSubmit.ts";

/**
 * Whether a chat message may be typed into a pane that runs no agent: a shell would run it as a command. It goes to an
 * agent alone (`agent_only`, which the PC checks as it types) unless one of these holds for the pane:
 * - its chat is its only view (a PC without terminal attach) and no agent was ever seen in it here;
 * - the user picked Chat for it while it ran no agent (lib/viewStorageCache.ts), and no agent has been seen in it since;
 * - the user pressed Send to the shell for it, and no agent has been seen since (never stored: a reload asks again).
 * Over a live agent the PC is asked to check, unless the user pressed Send anyway for a PC that cannot recognise it
 * (kiro-cli, an agent over ssh or tmux, a wrapper), which holds until that agent goes or changes.
 * Each is tied to the pane's terminal, which herdr keeps as a pane moves and never gives to another pane.
 */

/** the terminals an agent was seen in, newest last: kept past a reload, and only ever makes a send stricter */
const SEEN_KEY = "ovis:agent-seen";
const SEEN_KEPT = 500;
/** an OpenCode `@skill` is attached only by typing it, which a send for an agent alone never does: the host's own test
 * for one (openCodeSkillsToType), which a file mention passes too */
const MAY_NAME_SKILL = /(?:^|\s)@\S/u;

const panes = new Map<string, { machineId: string; terminal: string; agent: string | null }>();
const seen = new Set<string>();
const optedIn = new Map<string, string>();
const uncheckedIn = new Map<string, string>();
const attached = new Map<string, boolean>();

const seenEntry = (machineId: string, terminal: string): string => `${machineId}\u0000${terminal}`;

function storedSeen(): string[] {
  try {
    const list: unknown = JSON.parse(window.localStorage.getItem(SEEN_KEY) ?? "[]");
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
  } catch { return []; }
}

const seenIn = (machineId: string, terminal: string): boolean => {
  const entry = seenEntry(machineId, terminal);
  return seen.has(entry) || storedSeen().includes(entry);
};

function noteSeen(machineId: string, terminal: string): void {
  const entry = seenEntry(machineId, terminal);
  seen.add(entry);
  try { window.localStorage.setItem(SEEN_KEY, JSON.stringify([...storedSeen().filter((item) => item !== entry), entry].slice(-SEEN_KEPT))); } catch {}
}

/** drops what the user allowed a pane: its opt-in to the shell, and its unchecked sends */
function forbid(key: string): void { optedIn.delete(key); uncheckedIn.delete(key); }

export function noteAgents(machines: readonly Pick<Machine, "id" | "snapshot">[]): void {
  for (const { id, snapshot } of machines) {
    if (!snapshot) continue;
    const here = new Set<string>();
    for (const pane of snapshot.panes) {
      const key = paneStorageId(id, pane.pane_id);
      const before = panes.get(key);
      const agent = pane.agent ?? null;
      here.add(key);
      panes.set(key, { machineId: id, terminal: pane.terminal_id, agent });
      const same = before !== undefined && before.terminal === pane.terminal_id;
      if (!same || before.agent !== agent) uncheckedIn.delete(key);
      if (agent === null) continue;
      optedIn.delete(key);
      if (same && before.agent !== null) continue;
      noteSeen(id, pane.terminal_id);
      forgetShellPick(id, pane.pane_id);
    }
    for (const [key, pane] of panes) if (pane.machineId === id && !here.has(key)) { panes.delete(key); forbid(key); }
  }
}
paneLifetimes.onSnapshots(noteAgents);

/** A PC's herdr without terminal attach shows a pane's chat alone (usePaneLens.ts); unknown counts as attached */
export function noteTerminalAttach(machineId: string, attach: boolean): void { attached.set(machineId, attach); }

/** The pane's terminal while it runs no agent and none was ever seen in it, for a Chat pick made now; null over an agent,
 * after one (the chat reopened to reread it is no pick of the shell it left) or for a pane not known */
export function shellTerminal(machineId: string, paneId: string): string | null {
  const pane = panes.get(paneStorageId(machineId, paneId));
  return pane !== undefined && pane.agent === null && !seenIn(machineId, pane.terminal) ? pane.terminal : null;
}

const optInStamp = (machineId: string, terminal: string): string => `${paneLifetimes.effective(machineId) ?? ""}\u0000${terminal}`;

/** Send to the shell: this pane alone, under this herdr, until an agent is seen in it */
export function allowShellSends(machineId: string, paneId: string): void {
  const key = paneStorageId(machineId, paneId);
  const pane = panes.get(key);
  if (pane !== undefined && pane.agent === null) optedIn.set(key, optInStamp(machineId, pane.terminal));
}

const uncheckedStamp = (machineId: string, terminal: string, agent: string): string => `${optInStamp(machineId, terminal)}\u0000${agent}`;

/** Send anyway over an agent the PC could not confirm: this pane, terminal and agent, until that agent goes or changes */
export function allowUncheckedSends(machineId: string, paneId: string): void {
  const key = paneStorageId(machineId, paneId);
  const pane = panes.get(key);
  if (pane !== undefined && pane.agent !== null) uncheckedIn.set(key, uncheckedStamp(machineId, pane.terminal, pane.agent));
}

export function shellSendsAllowed(machineId: string, paneId: string): boolean {
  const key = paneStorageId(machineId, paneId);
  const pane = panes.get(key);
  return pane !== undefined && optedIn.get(key) === optInStamp(machineId, pane.terminal);
}

/** How a chat message to this pane goes: `if-supported` over a live agent, which may exit before the PC types it */
export function chatAgentOnly(machineId: string, paneId: string, text: string): AgentOnly {
  const key = paneStorageId(machineId, paneId);
  const pane = panes.get(key);
  if (pane === undefined) return true;
  if (pane.agent !== null) {
    if (uncheckedIn.get(key) === uncheckedStamp(machineId, pane.terminal, pane.agent)) return false;
    return pane.agent === "opencode" && MAY_NAME_SKILL.test(text) ? false : "if-supported";
  }
  if (shellSendsAllowed(machineId, paneId) || storedShellPick(machineId, paneId) === pane.terminal) return false;
  return !(attached.get(machineId) === false && !seenIn(machineId, pane.terminal));
}
