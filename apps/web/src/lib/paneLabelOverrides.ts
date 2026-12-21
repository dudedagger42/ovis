import type { Machine } from "../../../../packages/protocol/machines.ts";

/**
 * A pane name just typed in the Agents list, shown at once and until the PC's roster says it too
 * (key: sidebarPinKey, value: the new label, null for the default name restored).
 */
export type PaneLabelOverrides = ReadonlyMap<string, string | null>;

const keyOf = (machineId: string, paneId: string): string => `${machineId}\u0000${paneId}`;
export const paneLabelKey = keyOf;
const same = (label: string | null | undefined, wanted: string | null): boolean => ((label ?? "").trim() || null) === wanted;

/** the machines with the overridden labels; the same array while none applies, so memoised rows hold */
export function applyPaneLabels(machines: Machine[], overrides: PaneLabelOverrides): Machine[] {
  if (overrides.size === 0) return machines;
  let changed = false;
  const next = machines.map((machine) => {
    const snapshot = machine.snapshot;
    if (snapshot === null || !snapshot.panes.some((pane) => overrides.has(keyOf(machine.id, pane.pane_id)) && !same(pane.label, overrides.get(keyOf(machine.id, pane.pane_id)) ?? null))) return machine;
    changed = true;
    const panes = snapshot.panes.map((pane) => {
      const key = keyOf(machine.id, pane.pane_id);
      if (!overrides.has(key)) return pane;
      const { label: _label, ...rest } = pane;
      const label = overrides.get(key) ?? null;
      return (label === null ? rest : { ...rest, label }) as typeof pane;
    });
    return { ...machine, snapshot: { ...snapshot, panes } };
  });
  return changed ? next : machines;
}

/** the overrides the roster has caught up with, or whose pane is gone, left out; the same map when none is */
export function settledPaneLabels(machines: readonly Machine[], overrides: PaneLabelOverrides): PaneLabelOverrides {
  let next: Map<string, string | null> | null = null;
  for (const [key, wanted] of overrides) {
    const [machineId, paneId] = key.split("\u0000");
    const pane = machines.find((machine) => machine.id === machineId)?.snapshot?.panes.find((item) => item.pane_id === paneId);
    if (pane === undefined ? machines.some((machine) => machine.id === machineId && machine.snapshot !== null) : same(pane.label, wanted)) (next ??= new Map(overrides)).delete(key);
  }
  return next ?? overrides;
}
