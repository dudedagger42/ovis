import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import { act } from "react";
import type { Page } from "../lib/page.fixture.ts";
import { openComposerPage } from "./Composer.fixture.ts";
import { Composer, type ComposerProps } from "./Composer.tsx";
import { composerDrafts } from "../lib/composerDraft.ts";
import { paneLifetimes } from "../lib/paneLifetime.ts";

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

async function enter(box: HTMLTextAreaElement): Promise<void> {
  await act(async () => {
    const event = new page.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, keyCode: 13 });
    Reflect.apply(box.dispatchEvent, box, [event]);
  });
}

async function send(value: string): Promise<void> {
  const box = page.one<HTMLTextAreaElement>("textarea.composer-text");
  await page.type(box, value);
  await enter(box);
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

it("offers Discard held input and send on a held-input refusal: it drops the held text, then sends the same message", async () => {
  const held = { note: "Not sent: send or discard the held input first.", held: true as const };
  const sends: string[] = [];
  const discarded: string[] = [];
  let first = true;
  const onSend: ComposerProps["onSend"] = (text) => { sends.push(text); if (!first) return true; first = false; return held; };
  await page.render(<Composer {...props(null, held)} onSend={onSend} onDiscardHeld={() => discarded.push("held")} />);
  await send("hello agent");
  expect(shownNote()).toBe(held.note);
  const action = page.container.querySelector<HTMLButtonElement>(".composer-note-action");
  expect(action?.textContent).toBe("Discard held input and send");
  await act(async () => { action?.click(); });
  expect(discarded).toEqual(["held"]);
  expect(sends).toEqual(["hello agent", "hello agent"]);
});

it("sends exactly the refused input-draft when Discard held input and send follows a Send it, and keeps the Draft line", async () => {
  const agentDraft = { note: "Not sent: Claude Code's input box in the terminal already holds “old words”.", draft: "old words" };
  const held = { note: "Not sent: send or discard the held input first.", held: true as const };
  const sends: unknown[][] = [];
  const discarded: string[] = [];
  const onSend: ComposerProps["onSend"] = (...args) => { sends.push(args); return sends.length === 1 ? agentDraft : sends.length === 2 ? held : true; };
  await page.render(<Composer {...props(null, held)} onSend={onSend} onDiscardHeld={() => discarded.push("held")} />);
  await send("typed message");
  const button = (): HTMLButtonElement | undefined => [...page.container.querySelectorAll<HTMLButtonElement>(".composer-note-action")].find((item) => item.textContent === "Send it");
  await act(async () => { button()?.click(); });
  expect(shownNote()).toContain("Draft: “old words”");
  const discard = [...page.container.querySelectorAll<HTMLButtonElement>(".composer-note-action")].find((item) => item.textContent === "Discard held input and send");
  await act(async () => { discard?.click(); });
  expect(discarded).toEqual(["held"]);
  expect(sends[2]?.slice(0, 2)).toEqual(["old words", "old words"]);
});

it("offers Send anyway on a refusal for an unnamed herdr: this one message goes ungated, and the stored state is left alone", async () => {
  const unnamed = { note: "Not sent: this PC has not confirmed which terminals it holds. Your message stayed here. If this PC's terminals were restarted, it may reach a different one.", unnamed: true as const };
  const sends: unknown[][] = [];
  const cannot = spyOn(paneLifetimes, "cannotName").mockImplementation(() => {});
  const other = "ovis:composer-draft:another-pane";
  composerDrafts.set(other, "another pane's draft", "replace");
  try {
    await page.render(<Composer {...props(null, unnamed)} onSend={(...args) => { sends.push(args); return sends.length === 1 ? unnamed : true; }} />);
    await send("hello agent");
    const action = page.container.querySelector<HTMLButtonElement>(".composer-note-action");
    expect(action?.textContent).toBe("Send anyway");
    await act(async () => { action?.click(); });
    expect(cannot).not.toHaveBeenCalled();
    expect(sends.map((args) => args[0])).toEqual(["hello agent", "hello agent"]);
    expect(sends[0]?.[7]).toBeUndefined();
    expect(sends[1]?.[7]).toBe(true);
    expect(composerDrafts.read(other).text).toBe("another pane's draft");
  } finally { cannot.mockRestore(); composerDrafts.set(other, "", "replace"); }
});

const action = (label: string): HTMLButtonElement | undefined => [...page.container.querySelectorAll<HTMLButtonElement>(".composer-note-action")].find((item) => item.textContent === label);

it("keeps the held input until the send over it is accepted, through a refusal and that note's own button", async () => {
  const held = { note: "Not sent: send or discard the held input first.", held: true as const };
  const box = { note: "Not sent: Claude Code's input box may not be empty.", anyway: true as const };
  const sends: unknown[][] = [];
  const discarded: string[] = [];
  const answers = [held, box, true] as const;
  const onSend: ComposerProps["onSend"] = (...args) => { sends.push(args); return answers[sends.length - 1]!; };
  await page.render(<Composer {...props(null, held)} onSend={onSend} onDiscardHeld={() => discarded.push("held")} />);
  await send("hello agent");
  await act(async () => { action("Discard held input and send")?.click(); });
  expect(discarded).toEqual([]);
  await act(async () => { action("Send anyway")?.click(); });
  expect(sends.map((args) => args[8])).toEqual([undefined, true, true]);
  expect(discarded).toEqual(["held"]);
});

it("gives a Take it back that timed out on an unnamed herdr no Send anyway", async () => {
  const withheld = { note: "Not sent: Enter was withheld.", withheld: "hello agent" };
  const unnamed = { note: "Not sent: this PC has not confirmed which terminals it holds.", unnamed: true as const };
  let count = 0;
  await page.render(<Composer {...props(null, withheld)} onSend={() => ++count === 1 ? withheld : unnamed} />);
  await send("hello agent");
  await act(async () => { action("Take it back")?.click(); });
  expect(shownNote()).toBe(unnamed.note);
  expect(action("Send anyway")).toBeUndefined();
});

it("gives a Take it back refused over held input no Discard held input and send, which would send the box", async () => {
  const withheld = { note: "Not sent: Enter was withheld.", withheld: "hello agent" };
  const held = { note: "Not sent: send or discard the held input first.", held: true as const };
  const discarded: string[] = [];
  let count = 0;
  await page.render(<Composer {...props(null, withheld)} onSend={() => ++count === 1 ? withheld : held} onDiscardHeld={() => discarded.push("held")} />);
  await send("hello agent");
  await act(async () => { action("Take it back")?.click(); });
  expect(count).toBe(2);
  expect(shownNote()).toBe(held.note);
  expect(action("Discard held input and send")).toBeUndefined();
  expect(discarded).toEqual([]);
});

it("does not send a draft as the answer to a question that appeared after it was written, until Send is pressed again", async () => {
  const sends: string[] = [];
  const onSend: ComposerProps["onSend"] = (text) => { sends.push(text); return true; };
  await page.render(<Composer {...props(null, true)} onSend={onSend} />);
  const box = page.one<HTMLTextAreaElement>("textarea.composer-text");
  await page.type(box, "stop, leave prod alone");
  await page.render(<Composer {...props(null, true)} onSend={onSend} card={{ id: "q1", refusal: REFUSAL, takesText: true }} />);
  await enter(box);
  expect(sends).toEqual([]);
  expect(shownNote()).toContain("A new question appeared");
  await enter(box);
  expect(sends).toEqual(["stop, leave prod alone"]);
});

it("still warns when the draft was edited after the question appeared, or the question was replaced, and not once the box was emptied", async () => {
  const sends: string[] = [];
  const onSend: ComposerProps["onSend"] = (text) => { sends.push(text); return true; };
  const asking = (id: string) => <Composer {...props(null, true)} onSend={onSend} card={{ id, refusal: REFUSAL, takesText: true }} />;
  await page.render(<Composer {...props(null, true)} onSend={onSend} />);
  const box = page.one<HTMLTextAreaElement>("textarea.composer-text");
  await page.type(box, "stop, don't dep");
  await page.render(asking("q1"));
  await page.type(box, "stop, don't deploy");
  await enter(box);
  expect(sends).toEqual([]);
  expect(shownNote()).toContain("A new question appeared");
  await page.render(asking("q2"));
  await page.type(box, "stop, don't deploy it");
  await enter(box);
  expect(sends).toEqual([]);
  await page.render(asking("q3"));
  await page.type(box, "");
  await page.type(box, "teal");
  await enter(box);
  expect(sends).toEqual(["teal"]);
});
