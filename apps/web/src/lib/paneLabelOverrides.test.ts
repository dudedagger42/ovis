import { describe, expect, it } from "bun:test";
import type { Machine } from "../../../../packages/protocol/machines.ts";
import { applyPaneLabels, paneLabelKey, settledPaneLabels } from "./paneLabelOverrides.ts";

const machine = (label?: string): Machine => ({ id: "m", snapshot: { panes: [{ pane_id: "p1", ...(label === undefined ? {} : { label }) }] } }) as unknown as Machine;
const labelOf = (machines: Machine[]) => (machines[0]!.snapshot!.panes[0] as { label?: string }).label;

describe("pane label overrides", () => {
  it("shows the new name, drops the label for an empty one, and keeps the same list when none applies", () => {
    const list = [machine("old")];
    expect(applyPaneLabels(list, new Map())).toBe(list);
    expect(labelOf(applyPaneLabels(list, new Map([[paneLabelKey("m", "p1"), "new"]])))).toBe("new");
    expect(labelOf(applyPaneLabels(list, new Map([[paneLabelKey("m", "p1"), null]])))).toBeUndefined();
    expect(applyPaneLabels(list, new Map([[paneLabelKey("m", "p1"), "old"]]))).toBe(list);
  });
  it("lets go once the roster says the name, or the pane is gone", () => {
    const overrides = new Map([[paneLabelKey("m", "p1"), "new"]]);
    expect(settledPaneLabels([machine("old")], overrides)).toBe(overrides);
    expect(settledPaneLabels([machine("new")], overrides).size).toBe(0);
    expect(settledPaneLabels([{ id: "m", snapshot: { panes: [] } } as unknown as Machine], overrides).size).toBe(0);
    expect(settledPaneLabels([machine()], new Map([[paneLabelKey("m", "p1"), null]])).size).toBe(0);
  });
});
