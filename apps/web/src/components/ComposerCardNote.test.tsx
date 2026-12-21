import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import { act } from "react";
import type { Page } from "../lib/page.fixture.ts";
import { openComposerPage } from "./Composer.fixture.ts";
import { Composer, type ComposerProps } from "./Composer.tsx";
import { composerDrafts } from "../lib/composerDraft.ts";
import * as usageModule from "../lib/usage.ts";
import { paneLifetimes } from "../lib/paneLifetime.ts";
import { MachineContext } from "../lib/machineContext.tsx";
import { chatAgentOnly, shellSendsAllowed } from "../lib/shellSends.ts";
import { paneStorageId } from "../../../../packages/protocol/machines.ts";

const pane = "card-note-pane", draftKey = `ovis:composer-draft:${pane}`;
const CARD = "Type 1–2 to choose…";
const REFUSAL = "Choose one of the options above: type 1–2.";
let page: Page;

beforeEach(() => {
  page = openComposerPage();
  composerDrafts.set(draftKey, "", "replace");
});

afterEach(async () => {
  await page.close();
  composerDrafts.set(draftKey, "", "replace");
  mock.restore();
});

const props = (card: string | null, result: ReturnType<ComposerProps["onSend"]>): ComposerProps =>
  ({ paneId: pane, agent: "claude", agentStatus: "blocked", connected: true, autoFocus: false, answerHint: card === null ? null : CARD, card: card === null ? null : { id: card, refusal: REFUSAL }, onSend: () => result, onAbort() {}, onUploadImage: async () => "" });
const shownNote = () => page.container.querySelector(".composer-note-text")?.textContent ?? null;

async function send(value: string): Promise<void> {
  const box = page.one<HTMLTextAreaElement>("textarea.composer-text");
  await page.type(box, value);
  await act(async () => {
    const event = new page.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, keyCode: 13 });
    Reflect.apply(box.dispatchEvent, box, [event]);
  });
}

it("drops the refusal of a reply that was none of a card's options once the card is answered", async () => {
  await page.render(<Composer {...props("card-1", REFUSAL)} />);
  await send("maybe");
  expect(shownNote()).toBe(REFUSAL);
  // the card was answered by pressing it: none is open any more
  await page.render(<Composer {...props(null, REFUSAL)} />);
  expect(shownNote()).toBeNull();
});

it("drops it when another card takes the place of the one it was about, with the same options to type", async () => {
  await page.render(<Composer {...props("card-1", REFUSAL)} />);
  await send("maybe");
  await page.render(<Composer {...props("card-2", REFUSAL)} />);
  expect(shownNote()).toBeNull();
});

it("keeps a refusal that is not the card's own, and its Send it, when the card is answered", async () => {
  const held = { note: "Not sent: Claude Code's input box in the terminal already holds “draft”.", draft: "draft" };
  await page.render(<Composer {...props("card-1", held)} />);
  await send("maybe");
  await page.render(<Composer {...props(null, held)} />);
  expect(shownNote()).toBe(held.note);
  expect(page.container.querySelector(".composer-note-action")?.textContent).toBe("Send it");
});

it("keeps another word of a send while a card was open, such as an answer the agent did not confirm", async () => {
  const unconfirmed = "OpenCode did not confirm the answer. Check the question before sending again.";
  await page.render(<Composer {...props("card-1", unconfirmed)} />);
  await send("1");
  await page.render(<Composer {...props(null, unconfirmed)} />);
  expect(shownNote()).toBe(unconfirmed);
});

it("shows no refusal that comes back after its card was answered", async () => {
  let answer: (result: string) => void = () => {};
  const later = new Promise<string>((done) => { answer = done; });
  await page.render(<Composer {...props("card-1", later)} />);
  await send("maybe");
  await page.render(<Composer {...props(null, later)} />);
  await act(async () => { answer(REFUSAL); await later; });
  expect(shownNote()).toBeNull();
});

it("drops the refusal in the card's language of now, after the page's language changed", async () => {
  const translated = "위 선택지 중 하나를 고르세요: 1–2 입력.";
  const card = (refusal: string | null): ComposerProps => ({ ...props(refusal === null ? null : "card-1", translated), card: refusal === null ? null : { id: "card-1", refusal } });
  await page.render(<Composer {...card(REFUSAL)} />);
  await page.render(<Composer {...card(translated)} />);
  await send("maybe");
  expect(shownNote()).toBe(translated);
  await page.render(<Composer {...card(null)} />);
  expect(shownNote()).toBeNull();
});

it("drops the refusal of a send that waited while the page's language changed", async () => {
  const translated = "위 선택지 중 하나를 고르세요: 1–2 입력.";
  let answer: (result: string) => void = () => {};
  const later = new Promise<string>((done) => { answer = done; });
  const card = (refusal: string | null): ComposerProps => ({ ...props(refusal === null ? null : "card-1", later), card: refusal === null ? null : { id: "card-1", refusal } });
  await page.render(<Composer {...card(REFUSAL)} />);
  await send("maybe");
  await page.render(<Composer {...card(translated)} />);
  await act(async () => { answer(translated); await later; });
  expect(shownNote()).toBe(translated);
  await page.render(<Composer {...card(null)} />);
  expect(shownNote()).toBeNull();
});

it("keeps a note that was there before the card opened when the card goes", async () => {
  await page.render(<Composer {...props(null, "The agent is busy.")} />);
  await send("hello");
  expect(shownNote()).toBe("The agent is busy.");
  await page.render(<Composer {...props("card-1", "The agent is busy.")} />);
  await page.render(<Composer {...props(null, "The agent is busy.")} />);
  expect(shownNote()).toBe("The agent is busy.");
});

/** a composer on a pane of its own PC, whose snapshot reads `agent` there; its first send is refused for want of one */
async function refusedComposer(pc: string, agent: string | null) {
  // the pane is on another PC than this one, whose usage source the plan meter reads
  spyOn(usageModule, "useUsage").mockReturnValue({ report: null, sourceStatus: { kind: "local" } } as unknown as ReturnType<typeof usageModule.useUsage>);
  const sent: string[] = [];
  const refused = { note: "Not sent: no agent is running in this pane. Your message stayed here.", shell: "ls", unchecked: true };
  const draw = (running: string | null) => paneLifetimes.observe([{ id: pc, snapshot: { herdr_lifetime: pc, panes: [{ pane_id: pane, terminal_id: "t1", ...(running ? { agent: running } : {}) }] } }] as unknown as Parameters<typeof paneLifetimes.observe>[0]);
  const render = (running: string | null) => page.render(<MachineContext.Provider value={pc}>
    <Composer {...props(null, true)} agent={running} agentStatus="idle" onSend={(text) => { sent.push(text); return sent.length === 1 ? refused : true; }} />
  </MachineContext.Provider>);
  composerDrafts.set(`ovis:composer-draft:${paneStorageId(pc, pane)}`, "", "replace");
  draw(agent);
  await render(agent);
  await send("ls");
  return { sent, refused, draw, render };
}
const click = async (): Promise<void> => { await act(async () => { page.one<HTMLButtonElement>(".composer-note-actions > .composer-note-action").click(); }); };
const boxValue = () => page.one<HTMLTextAreaElement>("textarea.composer-text").value;

it("keeps a message refused by a pane with no agent, and sends it to the shell once from its button", async () => {
  const { sent, refused } = await refusedComposer("note-shell-pc", null);
  expect(shownNote()).toBe(refused.note);
  expect(boxValue()).toBe("ls");
  expect(page.one(".composer-note-action").textContent).toBe("Send to the shell");
  expect(shellSendsAllowed("note-shell-pc", pane)).toBe(false);
  await click();
  expect(shellSendsAllowed("note-shell-pc", pane)).toBe(true);
  expect(sent).toEqual(["ls", "ls"]);
  expect(boxValue()).toBe("");
});

it("offers Send anyway over an agent the PC could not confirm, and Send to the shell once the page sees it gone", async () => {
  const { sent, draw, render } = await refusedComposer("note-anyway-pc", "kiro");
  expect(shownNote()).toContain("could not confirm an agent");
  expect(page.one(".composer-note-action").textContent).toBe("Send anyway");
  draw(null);
  await render(null);
  expect(shownNote()).toStartWith("Not sent: no agent is running");
  expect(page.one(".composer-note-action").textContent).toBe("Send to the shell");
  draw("kiro");
  await render("kiro");
  await click();
  expect(chatAgentOnly("note-anyway-pc", pane, "ls")).toBe(false);
  expect(sent).toEqual(["ls", "ls"]);
});
