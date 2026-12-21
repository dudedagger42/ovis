import { describe, expect, it } from "bun:test";
import type { HerdrIdentity } from "../../../../packages/protocol/machines.ts";
import { appLayoutOf } from "./machineContext.tsx";

const core = (layout: Record<string, boolean>): HerdrIdentity => ({ runtime: "herdr-core", layout } as unknown as HerdrIdentity);
const none = { rename: false, split: false, move: false, arrange: false, worktrees: false };

describe("appLayoutOf", () => {
  it("maps a core's pane_name to paneName, and leaves it out of a core that does not say it", () => {
    expect(appLayoutOf(core({ ...none, pane_name: true }))).toMatchObject({ arrange: false, paneName: true });
    expect(appLayoutOf(core(none)).paneName).toBeUndefined();
  });
  it("offers a herdr TUI server's pane names as it does the rest", () => {
    expect(appLayoutOf({ version: "1" } as unknown as HerdrIdentity).paneName).toBe(true);
    expect(appLayoutOf(undefined).paneName).toBeUndefined();
  });
});
