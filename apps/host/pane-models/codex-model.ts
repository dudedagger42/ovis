/**
 * The model and reasoning effort of a Codex TUI that Ovis did not start a server for (every Codex on Windows, where
 * approvals/codex.ts serves none). Codex takes no change as data there, so a change is its own `/model`, typed safely
 * into the pane at rest (type-command.ts), then answered in the two lists it opens, with keys: the list of models
 * (`Select Model and Effort`), and the levels of the model picked (`Select Reasoning Level for <model>`). The levels
 * are answered with `s`, which applies a level to this session; Enter in that list would save it as the default of
 * every new session. A change counts once the status line under Codex's composer names it (`GPT-6.3-Astra low · <folder>`),
 * and a dialog that did not end that way is closed with Esc, never left open. Recorded on Codex 0.179.
 *
 * What it offers is Codex's own list: the `model/list` answer of its app server (approvals/codex-models.ts modelPage),
 * asked of a short-lived `codex app-server` that a node script runs, in the home folder, through hc as Ovis starts every
 * agent (an npm shim cannot be started by hc itself). Each model is named by the slug the status line shows, and offers
 * the levels of its main list; the levels Codex files under `More reasoning…` (max, ultra) are left to its terminal.
 */
import type { ModelChange, PaneModelSelection } from "../../../packages/protocol/pane-model.ts";
import { codexOwnScreenOpen } from "../dialogs/codex.ts";
import { modelPage } from "../approvals/codex-models.ts";
import { ModelChangeFailed, type ModelControl } from "../agents/common/model-control.ts";
import { askCli, keptList, typedModelControl, type TypedChoice, type TypedModelSources } from "./typed-model.ts";

/** the levels of a model's main list, from the least reasoning to the most */
const LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh"];

/** one page is enough for a list this size; a longer answer's later pages are asked on */
const PROBE = `const{spawn}=require("node:child_process");const c=spawn("codex",["app-server"],{shell:process.platform==="win32",stdio:["pipe","pipe","ignore"],windowsHide:true});let b="",d=false,n=0;const rows=[];const fin=(x)=>{if(d)return;d=true;try{c.kill()}catch{}process.exit(x)};const s=(m)=>c.stdin.write(JSON.stringify(m)+"\\n");c.stdout.on("data",(t)=>{b+=t;let i;while((i=b.indexOf("\\n"))>=0){const l=b.slice(0,i);b=b.slice(i+1);let m;try{m=JSON.parse(l)}catch{continue}if(m.id===1){s({method:"initialized"});s({id:2,method:"model/list",params:{}})}else if(m.id===2){process.stdout.write(JSON.stringify(m)+"\\n");fin(0)}}});c.on("exit",()=>fin(1));s({id:1,method:"initialize",params:{clientInfo:{name:"ovis",title:"Ovis",version:"0"},capabilities:{experimentalApi:true}}});setTimeout(()=>fin(1),15000)`;

/** The choices of Codex's `model/list` answer on `stdout`, each by the slug the status line shows, with its main levels. */
export function codexChoices(stdout: string): Map<string, TypedChoice> | null {
  for (const line of stdout.split("\n")) {
    let message: { id?: unknown; result?: unknown };
    try { message = JSON.parse(line); } catch { continue; }
    if (message?.id !== 2) continue;
    const page = modelPage(message.result);
    if (page === null) return null;
    const choices = new Map<string, TypedChoice>();
    for (const { id, label, efforts } of page.models) {
      if (!choices.has(id)) choices.set(id, { choice: { id, label }, levels: LEVELS.filter((level) => efforts.some((effort) => effort.id === level)) });
    }
    return choices.size > 0 ? choices : null;
  }
  return null;
}

async function askCodex(): Promise<Map<string, TypedChoice> | null> {
  const answer = await askCli(["node", "-e", PROBE]);
  return answer === null ? null : codexChoices(answer);
}

const kept = keptList(askCodex);
/** Codex's list, asked once and kept a while (typed-model.ts keptList). */
export function codexModelList(now?: number, ask?: typeof askCodex): Promise<Map<string, TypedChoice> | null> {
  return kept(now, ask);
}

/** One row of a Codex list, as drawn. */
export interface CodexRow { number: number; label: string; cursor: boolean; current: boolean; default: boolean }
/** One of Codex's `/model` lists on screen: the models, or the levels of one model. */
export interface CodexList { kind: "models" | "levels"; rows: CodexRow[]; model: string | null;
  /** what Enter and `s` do under the cursor: open the row, or apply it to this session (Enter saves a default where the footer offers `s`) */
  applies: "open" | "enter" | "s" | null }

const FOOTER_RE = /^\s*enter (select|default|apply|session)\b.*esc back\s*$/i;
const ROW_RE = /^\s*([›❯>])?\s*(\d+)\.\s+(\S.*?)\s*$/u;
/** `enter select · esc back` opens a row; `enter session · esc back` (the cursor on the level in force) applies it to this session; `enter default · s session · esc back` saves with Enter and applies with `s` */
const applies = (footer: string): CodexList["applies"] => /\bs session\b/i.test(footer) ? "s" : /^\s*enter session\b/i.test(footer) ? "enter" : /^\s*enter select\b/i.test(footer) ? "open" : null;
const TITLE_RE = /^\s*(?:(Select Model and Effort)|Select Reasoning Level for (\S.*?))\s*$/;

/**
 * The `/model` list that ends the screen, or null: its footer last, rows right over it (the `↓` and `↑` of a window
 * that scrolls stand between them), the cursor on one, and over those the title of the models or of a model's levels.
 * A list further up the screen, or one an answer quotes, is none.
 */
export function codexListScreen(screen: string): CodexList | null {
  const lines = screen.split("\n").map((line) => line.trimEnd());
  let footer = lines.length - 1;
  while (footer >= 0 && lines[footer]!.trim() === "") footer -= 1;
  const hint = FOOTER_RE.exec(lines[footer] ?? "");
  if (hint === null) return null;
  const rows: CodexRow[] = [];
  let at = footer - 1;
  for (; at >= 0; at -= 1) {
    const text = lines[at]!;
    if (text.trim() === "" || /^\s*[↑↓]\s*$/u.test(text)) continue;
    const row = ROW_RE.exec(text);
    if (row === null) {
      // what a narrow pane wrapped under a row's description
      if (/^\s{4,}\S/.test(text)) continue;
      break;
    }
    const name = row[3]!.split(/\s{2,}/)[0]!.trim();
    rows.unshift({
      number: Number(row[2]), label: name.replace(/\s*\((?:current|default)\)/gi, "").trim(), cursor: row[1] !== undefined,
      current: /\(current\)/i.test(name), default: /\(default\)/i.test(name),
    });
  }
  if (rows.length < 2 || rows.filter((row) => row.cursor).length !== 1) return null;
  for (let seen = 0; at >= 0 && seen < 5; at -= 1) {
    if (lines[at]!.trim() === "") continue;
    seen += 1;
    let heading = lines[at]!;
    // a narrow pane wraps the model's name under the levels' title, and the two are read as one (dialogs/codex.ts)
    if (/^\s*Select Reasoning Level for\b/.test(heading)) {
      for (let next = at + 1; lines[next]?.trim(); next += 1) heading += ` ${lines[next]!.trim()}`;
    }
    const title = TITLE_RE.exec(heading);
    if (title) return { kind: title[1] ? "models" : "levels", rows, model: title[2] ?? null, applies: applies(hint[0]) };
  }
  return null;
}

/** The level a row of Codex's levels list stands for (`Extra high` is xhigh); null for the row that opens `More reasoning…`. */
export function codexRowLevel(label: string): string | null {
  const level = label.toLowerCase().replace(/\s+/g, "");
  return level === "extrahigh" ? "xhigh" : /^more/.test(level) ? null : level;
}

/**
 * The model and level the status line under the composer names: `GPT-6.3-Astra low · folder`, the model as its slug
 * (`gpt-6.3-astra`; a name Codex draws with a space is joined by a dash). Null where a list or a popup hides that line.
 */
export function codexStatusLine(screen: string, known: readonly { id: string; label: string }[] = []): PaneModelSelection | null {
  const lines = screen.split("\n").map((line) => line.trimEnd()).filter((line) => line.trim() !== "");
  const end = lines.at(-1) ?? "";
  if (!/^\s*[←?].*(?:for agents|shortcuts)/u.test(end) && !/^\s*\S.* · /u.test(end)) return null;
  for (let at = lines.length - 1; at >= Math.max(0, lines.length - 3); at -= 1) {
    const found = /^\s*(\S.*?) (none|minimal|low|medium|high|xhigh|max|ultra|persistent)(?: \w+)? · /u.exec(lines[at]!);
    if (found === null) continue;
    const name = found[1]!;
    const listed = known.find(({ label }) => label.toLowerCase() === name.toLowerCase());
    return { model: listed?.id ?? name.toLowerCase().replace(/\s+/g, "-"), effort: found[2]! };
  }
  return null;
}

/** The text in Codex's composer (its last `›` row), "" for the placeholder's own words or an empty row; null where no composer shows. */
export function codexBoxText(screen: string): string | null {
  const lines = screen.split("\n");
  for (let at = lines.length - 1; at >= 0; at -= 1) {
    const row = /^\s*[›»](?:\s+(.*?))?\s*$/u.exec(lines[at]!);
    if (row) return row[1] === undefined || row[1] === "Ask Codex to do anything" ? "" : row[1];
  }
  return null;
}

const CONFIRM_MS = 8_000;
const POLL_MS = 250;
const MOVES = 24;

/** What a Codex control is made of: the typed `/model`, the live screen, the keys, and whether the pane still shows the same Codex. */
export interface CodexModelSources extends Pick<TypedModelSources, "reported" | "type" | "confirmMs"> {
  offered(): Promise<ReadonlyMap<string, TypedChoice> | null>;
  /** the live screen's text */
  screen(): Promise<string>;
  /** presses `keys` in the pane (nothing where the pane no longer shows the Codex the control was made for) */
  press(keys: string[]): Promise<void>;
}

/** The model controls of the Codex in a terminal pane, from its sources: a pick is its `/model` answered in its lists. */
export function codexModelControl(sources: CodexModelSources): ModelControl {
  const base = typedModelControl({
    ...sources, via: "codex", agent: "Codex", reportsAtOnce: true,
    unread: "Codex's status line could not be read: pick again in a moment",
  });
  const sleep = (ms: number) => Bun.sleep(ms);
  const fail = (message: string): never => { throw new ModelChangeFailed(message); };

  /** the list on screen once it is the `kind` wanted, within `ms` */
  const listShown = async (kind: CodexList["kind"], ms = sources.confirmMs ?? 5_000): Promise<CodexList> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const list = codexListScreen(await sources.screen());
      if (list?.kind === kind) return list;
      if (Date.now() >= deadline) return fail(`Codex did not open its ${kind === "models" ? "model" : "reasoning"} list; check its terminal`);
      await sleep(POLL_MS);
    }
  };

  /** moves the cursor to the row `wanted` names, scrolling a list longer than its window, and returns the list with the cursor there */
  const moveTo = async (kind: CodexList["kind"], wanted: (row: CodexRow) => boolean, what: string): Promise<CodexList> => {
    let list = await listShown(kind);
    // a row out of the window is looked for downward first; a pass that moves the cursor no further has reached the end, and the way back is up
    let direction: "down" | "up" = "down";
    let seen: number | null = null;
    for (let moves = 0; moves < MOVES; moves += 1) {
      const target = list.rows.find(wanted);
      const cursor = list.rows.find((row) => row.cursor)!;
      if (target?.cursor) return list;
      if (target) {
        const by = target.number - cursor.number;
        await sources.press(Array<string>(Math.abs(by)).fill(by > 0 ? "down" : "up"));
      } else {
        if (direction === "down" && seen === cursor.number) direction = "up";
        seen = cursor.number;
        const steps = direction === "down" ? list.rows.at(-1)!.number - cursor.number + 1 : cursor.number - list.rows[0]!.number + 1;
        await sources.press(Array<string>(Math.max(1, steps)).fill(direction));
      }
      await sleep(POLL_MS);
      list = await listShown(kind);
    }
    return fail(`Codex's list does not show ${what}`);
  };

  const close = async () => {
    for (let at = 0; at < 4; at += 1) {
      if (!codexOwnScreenOpen(await sources.screen())) return;
      await sources.press(["esc"]).catch(() => undefined);
      await sleep(POLL_MS);
    }
  };

  /**
   * Codex did not open its list: the `/model` typed for it may still stand in its box. Only a box that reads exactly
   * `/model` is cleared (its six characters, no more); text a person added is theirs, and the error says where it stays.
   */
  const leftBehind = async (error: unknown): Promise<unknown> => {
    try {
      const box = codexBoxText(await sources.screen());
      if (box === "/model") {
        await sources.press(Array<string>("/model".length).fill("backspace"));
        await sleep(POLL_MS);
        if (codexBoxText(await sources.screen()) === "") return error;
      } else if (box === null || !box.includes("/model")) return error;
    } catch { /* the pane cannot be read or pressed: it is left as it is */ }
    const message = error instanceof Error ? error.message : "Codex did not take the change";
    return new ModelChangeFailed(`${message}. /model was typed into Codex's input box and is left there: clear it in its terminal`);
  };

  return {
    read: () => base.read(),
    change: async (change: ModelChange): Promise<void> => {
      const offered = await sources.offered();
      const before = await sources.reported().then((now) => now, () => null);
      if (before === null) return fail("Codex's status line could not be read: pick again in a moment");
      const model = "model" in change ? change.model : before.model;
      const choice = model === null ? undefined : offered?.get(model);
      if (choice === undefined) return fail("Codex does not offer that model now");
      if ("effort" in change && !choice.levels.includes(change.effort)) return fail("Codex does not offer that level for this model");
      const says = (now: PaneModelSelection | null) => now !== null && ("model" in change ? now.model === change.model : now.effort === change.effort);
      if (says(before)) return;
      const refused = await sources.type("/model", change);
      if (refused) {
        const words: Record<string, string> = {
          busy: "Codex is busy: pick again once it is at its prompt", waiting_human: "Codex waits for an answer in its terminal",
          taken_over: "Codex's input box holds text: send or clear it first",
        };
        return fail(words[refused.code] ?? refused.message);
      }
      let opened = false;
      try {
        await listShown("models");
        opened = true;
        // the model: an effort change opens the model in force again, for its levels
        const at = await moveTo("models", (row) => row.label.toLowerCase() === choice.choice.label.toLowerCase(), choice.choice.label);
        // Enter is pressed only on a footer that opens a row, and only where the model has levels to open: under any other
        // footer (`enter default`) it would save the row as the default of every new session
        if (at.applies !== "open") fail("Codex's model list does not open a model with Enter: pick it in its terminal");
        if (choice.levels.length < 2) fail("Codex has no levels to pick for this model: pick it in its terminal");
        await sources.press(["enter"]);
        const levels = await listShown("levels");
        if (levels.model !== null && levels.model.toLowerCase() !== choice.choice.label.toLowerCase()) fail("Codex opened the levels of another model");
        const asked = "effort" in change ? change.effort : before.effort;
        const wanted = (row: CodexRow) => codexRowLevel(row.label) === asked;
        // a model change keeps the level in force where the new model has it, else the model's own default
        const row = levels.rows.find(wanted) ?? (!("effort" in change) ? levels.rows.find((one) => one.default && codexRowLevel(one.label) !== null) : undefined);
        if (row === undefined) fail("Codex does not list that level for this model");
        await moveTo("levels", (one) => one.number === row!.number, row!.label);
        const picked = await listShown("levels");
        // the key goes to the row asked for, which the cursor is on right now
        if (picked.rows.find((one) => one.cursor)?.number !== row!.number) fail("Codex's cursor is not on the level asked for: pick it in its terminal");
        if (picked.applies !== "s" && picked.applies !== "enter") fail("Codex's level list does not apply a pick to this session only: pick it in its terminal");
        await sources.press([picked.applies === "s" ? "s" : "enter"]);
        const deadline = Date.now() + (sources.confirmMs ?? CONFIRM_MS);
        for (;;) {
          const now = await sources.reported().then((value) => value, () => null);
          if (says(now)) return;
          if (Date.now() >= deadline) return fail("Codex did not confirm the change; check its terminal");
          await sleep(POLL_MS);
        }
      } catch (error) {
        await close();
        throw opened ? error : await leftBehind(error);
      }
    },
  };
}
