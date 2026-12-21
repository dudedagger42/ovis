import type { Machine } from "../../../../packages/protocol/machines.ts";
import { paneLifetimes } from "./paneLifetime.ts";

/**
 * A pane name just typed in the Agents list, shown at once until the PC's roster moves on: `label` is the new name (null:
 * the default restored), `was` the roster's label when it was typed, `settledAt` when the host answered.
 */
export interface PaneLabelOverride { label: string | null; was: string | null; settledAt: number | null }
export type PaneLabelOverrides = ReadonlyMap<string, PaneLabelOverride>;

/** how long a name the host took stays drawn over a roster that has not caught up */
export const PANE_LABEL_SETTLE_MS = 5000;

const SEP = "\u0000";
/** keyed by the herdr lifetime too: a herdr that restarts may give a pane the same id */
export const paneLabelKey = (machineId: string, paneId: string): string => [machineId, paneLifetimes.generation(machineId) ?? "", paneId].join(SEP);
const normal = (label: string | null | undefined): string | null => (label ?? "").trim() || null;

/** the machines with the overridden labels; the same array while none applies, so memoised rows hold */
export function applyPaneLabels(machines: Machine[], overrides: PaneLabelOverrides): Machine[] {
  if (overrides.size === 0) return machines;
  let changed = false;
  const next = machines.map((machine) => {
    const snapshot = machine.snapshot;
    if (snapshot === null) return machine;
    const hit = (paneId: string, label: string | null | undefined): PaneLabelOverride | undefined => {
      const held = overrides.get(paneLabelKey(machine.id, paneId));
      return held !== undefined && normal(label) !== held.label ? held : undefined;
    };
    if (!snapshot.panes.some((pane) => hit(pane.pane_id, pane.label))) return machine;
    changed = true;
    const panes = snapshot.panes.map((pane) => {
      const held = hit(pane.pane_id, pane.label);
      if (held === undefined) return pane;
      const { label: _label, ...rest } = pane;
      return (held.label === null ? rest : { ...rest, label: held.label }) as typeof pane;
    });
    return { ...machine, snapshot: { ...snapshot, panes } };
  });
  return changed ? next : machines;
}

/**
 * The overrides still needed: one goes once the roster's label is no longer what it was when the name was typed (the roster
 * has the name, or another's), a few seconds after the host answered, or when its pane or herdr is gone. The same map when
 * none goes.
 */
export function settledPaneLabels(machines: readonly Machine[], overrides: PaneLabelOverrides, now: number): PaneLabelOverrides {
  let next: Map<string, PaneLabelOverride> | null = null;
  for (const [key, held] of overrides) {
    const [machineId, lifetime, paneId] = key.split(SEP);
    const machine = machines.find((item) => item.id === machineId);
    const pane = machine?.snapshot?.panes.find((item) => item.pane_id === paneId);
    const gone = machine !== undefined && machine.snapshot !== null && pane === undefined;
    const stale = lifetime !== (paneLifetimes.generation(machineId!) ?? "");
    const moved = pane !== undefined && normal(pane.label) !== held.was;
    const old = held.settledAt !== null && now - held.settledAt >= PANE_LABEL_SETTLE_MS;
    if (gone || stale || moved || old) (next ??= new Map(overrides)).delete(key);
  }
  return next ?? overrides;
}
