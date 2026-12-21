import { describe, expect, it, spyOn } from "bun:test";
import type { Machine } from "../../../../packages/protocol/machines.ts";
import { applyPaneLabels, PANE_LABEL_SETTLE_MS, paneLabelKey, settledPaneLabels, type PaneLabelOverride } from "./paneLabelOverrides.ts";
import { paneLifetimes } from "./paneLifetime.ts";

const machine = (label?: string): Machine => ({ id: "m", snapshot: { panes: [{ pane_id: "p1", ...(label === undefined ? {} : { label }) }] } }) as unknown as Machine;
const labelOf = (machines: Machine[]) => (machines[0]!.snapshot!.panes[0] as { label?: string }).label;
const held = (label: string | null, was: string | null, settledAt: number | null = null): PaneLabelOverride => ({ label, was, settledAt });
const one = (value: PaneLabelOverride) => new Map([[paneLabelKey("m", "p1"), value]]);

describe("pane label overrides", () => {
  it("shows the new name, drops the label for an empty one, and keeps the same list when none applies", () => {
    const list = [machine("old")];
    expect(applyPaneLabels(list, new Map())).toBe(list);
    expect(labelOf(applyPaneLabels(list, one(held("new", "old"))))).toBe("new");
    expect(labelOf(applyPaneLabels(list, one(held(null, "old"))))).toBeUndefined();
    expect(applyPaneLabels(list, one(held("old", "x")))).toBe(list);
  });

  it("lets go when the roster's label is no longer the one it was when typed, also after a cleared name", () => {
    const typed = one(held("new", "old"));
    expect(settledPaneLabels([machine("old")], typed, 0)).toBe(typed);
    expect(settledPaneLabels([machine("new")], typed, 0).size).toBe(0);
    // another's rename shows through, as does the roster that took a name away
    expect(settledPaneLabels([machine("elsewhere")], typed, 0).size).toBe(0);
    // a cleared name over a terminal's own name: the roster's label is that name, not the cleared one, until it moves
    const cleared = one(held(null, "mine"));
    expect(settledPaneLabels([machine("mine")], cleared, 0)).toBe(cleared);
    expect(settledPaneLabels([machine("term-name")], cleared, 0).size).toBe(0);
    expect(settledPaneLabels([{ id: "m", snapshot: { panes: [] } } as unknown as Machine], typed, 0).size).toBe(0);
  });

  it("lets go a few seconds after the host answered, whatever the roster says", () => {
    const answered = one(held("new", "old", 1000));
    expect(settledPaneLabels([machine("old")], answered, 1000 + PANE_LABEL_SETTLE_MS - 1)).toBe(answered);
    expect(settledPaneLabels([machine("old")], answered, 1000 + PANE_LABEL_SETTLE_MS).size).toBe(0);
  });

  it("keeps a name to its herdr: a restarted herdr's pane with the same id does not inherit it", () => {
    const generation = spyOn(paneLifetimes, "generation").mockReturnValue("herdr-1");
    try {
      const typed = one(held("new", "old"));
      expect(labelOf(applyPaneLabels([machine("old")], typed))).toBe("new");
      generation.mockReturnValue("herdr-2");
      expect(applyPaneLabels([machine("old")], typed)[0]!.snapshot).toEqual(machine("old").snapshot);
      expect(settledPaneLabels([machine("old")], typed, 0).size).toBe(0);
    } finally { generation.mockRestore(); }
  });
});
