import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as claudeSessions from "../agents/claude/claude-sessions.ts";
import { answerKeys } from "../panes/prompt-answer-keys.ts";
import { parseInteractivePrompt } from "../panes/prompt-read.ts";
import { card, expectAnswer, type Pane, withPane } from "../panes/prompt.answers.fixture.ts";
import { promptTailIsActive } from "./live.ts";
import { parsedByPublicPrompt } from "./shared.ts";

/** Screens recorded from fresh panes started with an empty scratch CLAUDE_CONFIG_DIR / CODEX_HOME (nothing of an account on them) */
const screen = (name: string): string => readFileSync(new URL(`../fixtures/${name}.txt`, import.meta.url), "utf8");

const labels = (agent: string, name: string) => parseInteractivePrompt(agent, screen(name))?.options.map((option) => option.label);

describe("Claude Code's first-run screens", () => {
  test("the theme picker is a card with its seven rows, the highlighted one first", () => {
    const prompt = parseInteractivePrompt("claude", screen("claude-setup-theme"))!;
    expect(prompt.title).toBe("Choose the text style that looks best with your terminal");
    expect(prompt.options.map((option) => option.label)).toEqual([
      "Auto (match terminal)", "Dark mode", "Light mode", "Dark mode (colorblind-friendly)",
      "Light mode (colorblind-friendly)", "Dark mode (ANSI colors only)", "Light mode (ANSI colors only)",
    ]);
    expect(parsedByPublicPrompt.get(prompt)).toMatchObject({ responder: "claude-setup", selectedIndex: 0 });
    expect(promptTailIsActive(parsedByPublicPrompt.get(prompt)!, screen("claude-setup-theme"))).toBe(true);
  });

  test("the login method is a card of its three numbered rows", () => {
    expect(labels("claude", "claude-setup-login")).toEqual([
      "Claude account with subscription · Individual, Team, or Enterprise",
      "Anthropic Console account · API usage billing",
      "3rd-party platform · Bedrock, Microsoft Foundry, Google Vertex AI",
    ]);
  });

  test("the security notes are one Continue button", () => {
    const prompt = parseInteractivePrompt("claude", screen("claude-setup-security"))!;
    expect(prompt.title).toBe("Security notes");
    expect(prompt.options.map((option) => option.label)).toEqual(["Continue"]);
    // Ovis's own word, not one the screen shows as a row: the client says it in the reader's language
    expect(prompt.own_text?.labels).toEqual({ 0: { key: "Continue" } });
    expect(prompt.body).toContain("Claude can make mistakes.");
  });

  test("the folder trust and the API-key check keep their own reader", () => {
    expect(labels("claude", "claude-setup-trust")).toEqual(["No, exit", "Yes, I trust this folder"]);
    expect(parsedByPublicPrompt.get(parseInteractivePrompt("claude", screen("claude-setup-trust"))!)?.responder).toBe("claude-confirm");
    expect(labels("claude", "claude-setup-apikey")).toEqual(["Yes", "No (recommended)"]);
  });

  test("a tap sends the arrows from the highlighted row, then Enter, and nothing for a screen that is not read", () => {
    const theme = parseInteractivePrompt("claude", screen("claude-setup-theme"))!;
    expect(answerKeys(theme, { option_index: 0 })).toEqual([{ keys: ["enter"] }]);
    expect(answerKeys(theme, { option_index: 2 })).toEqual([{ keys: ["down"] }, { keys: ["down"] }, { keys: ["enter"] }]);
    const login = parseInteractivePrompt("claude", screen("claude-setup-login"))!;
    expect(answerKeys(login, { option_index: 1 })).toEqual([{ keys: ["down"] }, { keys: ["enter"] }]);
    const notes = parseInteractivePrompt("claude", screen("claude-setup-security"))!;
    expect(answerKeys(notes, { option_index: 0 })).toEqual([{ keys: ["enter"] }]);
    expect(() => answerKeys(notes, { option_index: 1 })).toThrow();
  });

  test("a screen that quotes a setup heading but is no longer at it is no card", () => {
    const moved = `${screen("claude-setup-login")}\n❯ Try "how do I log an error?"\n`;
    expect(parseInteractivePrompt("claude", moved)).toBeNull();
    expect(parseInteractivePrompt("claude", "Choose the text style that looks best with your terminal\n\n❯ hello\n")).toBeNull();
    // the theme picker's hint is not the security notes' last line
    const other = screen("claude-setup-theme").replace(/↑\/↓ to navigate.*/, "Press Enter to continue");
    expect(parseInteractivePrompt("claude", other)).toBeNull();
  });

  /** the theme picker with its highlight on row `at` */
  const themeAt = (at: number): string => {
    const lines = screen("claude-setup-theme").split("\n");
    const first = lines.findIndex((line) => line.includes("❯ ✔ Auto"));
    lines[first] = lines[first]!.replace("❯", " ");
    lines[first + at] = lines[first + at]!.replace(/^( *) {2}/, "$1❯ ");
    return lines.join("\n");
  };

  /** the theme picker's card on a pane with no session yet, as a first run has none; the fake herdr is a Unix socket */
  const onThemeCard = (run: (pane: Pane, id: string) => Promise<void>) => withPane("claude", "idle", screen("claude-setup-theme"), async (pane) => {
    using _session = spyOn(claudeSessions, "claudeForegroundSession").mockResolvedValue(null);
    await run(pane, (await card())!.id);
  });

  test.skipIf(process.platform === "win32")("a choice two rows away waits for a slow redraw between its moves", async () => {
    await onThemeCard(async (pane, id) => {
      let at = 0;
      pane.onSent = (sent) => {
        if (sent === "down") { const next = themeAt(++at); setTimeout(() => { pane.screen = next; }, 200); }
        if (sent === "enter") pane.screen = "";
      };
      await expectAnswer(pane, id, { option_index: 2 }, 200, ["down", "down", "enter"]);
    });
  });

  test.skipIf(process.platform === "win32")("a setup screen that has moved on gets no keys", async () => {
    await onThemeCard(async (pane, id) => {
      pane.screen = screen("claude-setup-login");
      await expectAnswer(pane, id, { option_index: 2 }, 409, []);
    });
  });
});

describe("Codex's sign-in screens", () => {
  test("the first choice and the sign-in another way sub-menu, with its second hint row", () => {
    expect(labels("codex", "codex-setup-signin")).toEqual(["Sign in with ChatGPT", "Sign in with Device Code", "Sign in another way"]);
    const other = parseInteractivePrompt("codex", screen("codex-setup-signin-other"))!;
    expect(other.options.map((option) => option.label)).toEqual(["Use an OpenAI API key", "Use Amazon Bedrock", "Use Google Cloud Vertex AI", "Use a custom provider or gateway"]);
    expect(answerKeys(other, { option_index: 3 })).toEqual([{ keys: ["down"] }, { keys: ["down"] }, { keys: ["down"] }, { keys: ["enter"] }]);
  });
});

describe("the setup flag the terminal lens points at", () => {
  test("is set on first-run, trust and sign-in cards and on no other", () => {
    for (const [agent, name] of [["claude", "claude-setup-theme"], ["claude", "claude-setup-trust"], ["claude", "claude-setup-security"], ["codex", "codex-setup-signin"]] as const) {
      expect(parseInteractivePrompt(agent, screen(name))?.setup, name).toBe(true);
    }
    expect(parseInteractivePrompt("claude", screen("claude-setup-apikey"))?.setup).toBe(true);
    // a menu of Codex's that is no sign-in is no setup screen
    expect(parseInteractivePrompt("codex", screen("codex-setup-signin").replace(/Sign in/g, "Pick"))?.setup).toBeUndefined();
  });
});

describe("Codex's sign-in sub-menu, which ends on a second hint row", () => {
  test("is live with its hint above `Press esc to go back`, and not once other output follows", () => {
    const other = screen("codex-setup-signin-other");
    const parsed = parsedByPublicPrompt.get(parseInteractivePrompt("codex", other)!)!;
    expect(promptTailIsActive(parsed, other)).toBe(true);
    expect(promptTailIsActive(parsed, `${other}\n  something else printed after\n`)).toBe(false);
  });
});
