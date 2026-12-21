import type { DialogReader } from "./registry.ts";
import { type CardWords, type ParsedPrompt, SELECTED_RE, cleanLine, englishOf, finishPrompt, isDivider, normalizeText, own } from "./shared.ts";

/**
 * Claude Code's first-run screens, which a fresh config directory shows before any session exists (2.1.x):
 *
 *   Choose the text style that looks best with your terminal      (theme: rows, `❯` on one, `✔` on the one in force)
 *   Select login method:                                          (numbered rows, `❯` on one, no hint)
 *   Security notes: ... Press Enter to continue                   (no rows: one Continue)
 *
 * Each is answered with the arrows from the highlighted row and Enter (answerKeys), only when someone taps a row.
 * The folder trust and the API-key check are plain unnumbered menus under an `enter to confirm` hint (claude-confirm).
 */
export const CLAUDE_SETUP_THEME_HINT_RE = /(?:^|·\s*)enter to continue\b/i;
export const CLAUDE_SETUP_LOGIN_ROW_RE = /^[❯›>]?\s*\d+\.\s+\S/;
export const CLAUDE_SETUP_CONTINUE_RE = /^Press Enter to continue$/i;

function setupPrompt(
  title: string, body: string | null, labels: CardWords[], selectedIndex: number,
): ParsedPrompt {
  return finishPrompt("claude", {
    kind: "menu", title, question: title, body,
    options: labels.map((label) => ({ label, description: null })), multi_select: false, custom_option_index: null,
  }, {
    responder: "claude-setup", menuLabels: labels.map(englishOf), selectedIndex,
    checkedOptionIndices: [], customMenuIndex: null, rejectWithEscapeIndex: null,
  });
}

/** The rows from `from` down to the first blank line or rule: the label with its `❯` and `✔` marks and its number off. */
function rowsFrom(lines: string[], from: number, numbered: boolean): { labels: string[]; selected: number } | null {
  const labels: string[] = [];
  let selected = -1;
  for (let index = from; index < lines.length; index += 1) {
    const raw = cleanLine(lines[index]!);
    if (!raw || isDivider(raw)) break;
    const isSelected = SELECTED_RE.test(raw);
    let label = raw.replace(SELECTED_RE, "").replace(/^✔\s*/, "");
    if (numbered) {
      const match = /^\d+\.\s+(.+)$/.exec(label);
      if (!match) return null;
      label = match[1]!;
    }
    if (isSelected) selected = labels.length;
    labels.push(normalizeText(label));
  }
  return labels.length >= 2 && labels.length <= 9 && selected >= 0 ? { labels, selected } : null;
}

export function parseClaudeSetup(screen: string): ParsedPrompt | null {
  const lines = screen.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").split(/\r?\n/);
  const last = lines.map(cleanLine).filter(Boolean).at(-1) ?? "";
  const theme = lines.findIndex((line) => /^Choose the text style\b/i.test(cleanLine(line)));
  if (theme >= 0 && CLAUDE_SETUP_THEME_HINT_RE.test(last)) {
    let from = theme + 1;
    while (from < lines.length && (!cleanLine(lines[from]!) || /^To change this later\b/i.test(cleanLine(lines[from]!)))) from += 1;
    const rows = rowsFrom(lines, from, false);
    return rows ? setupPrompt("Choose the text style that looks best with your terminal", null, rows.labels, rows.selected) : null;
  }
  const login = lines.findIndex((line) => /^Select login method:?$/i.test(cleanLine(line)));
  if (login >= 0 && CLAUDE_SETUP_LOGIN_ROW_RE.test(last)) {
    let from = login + 1;
    while (from < lines.length && !cleanLine(lines[from]!)) from += 1;
    const rows = rowsFrom(lines, from, true);
    const intro = lines.slice(0, login).map(cleanLine).filter((line) => /^Claude Code can be used\b/i.test(line)).at(-1) ?? null;
    return rows ? setupPrompt("Select login method", intro, rows.labels, rows.selected) : null;
  }
  const notes = lines.findIndex((line) => /^Security notes:?$/i.test(cleanLine(line)));
  if (notes >= 0 && CLAUDE_SETUP_CONTINUE_RE.test(last)) {
    const body = lines.slice(notes + 1).map(cleanLine).filter((line) => line && !CLAUDE_SETUP_CONTINUE_RE.test(line)).join("\n");
    return setupPrompt("Security notes", body || null, [own("Continue")], 0);
  }
  return null;
}

/** Whether the screen still ends in the first-run screen `prompt` was read from (live.ts promptTailIsActive). */
export function claudeSetupTailLive(last: string): boolean {
  return CLAUDE_SETUP_THEME_HINT_RE.test(last) || CLAUDE_SETUP_LOGIN_ROW_RE.test(last) || CLAUDE_SETUP_CONTINUE_RE.test(last);
}

export const readers: readonly DialogReader[] = [
  {
    id: "claude-setup", agents: ["claude"], priority: 45,
    reread: "each-move", list: "none",
    parse: (screen) => parseClaudeSetup(screen),
  },
];
