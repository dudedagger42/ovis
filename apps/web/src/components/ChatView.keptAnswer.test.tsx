import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { act, createElement, type ComponentProps } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import type { InteractivePrompt } from "../../../../packages/protocol/protocol.ts";
import { composerDraftKey, composerDrafts } from "../lib/composerDraft.ts";
import { ChatView } from "./ChatView.tsx";

const descriptors = new Map<string, PropertyDescriptor | undefined>();
let page: Page;
let shown: InteractivePrompt;
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

const question = (id: string, words: string): InteractivePrompt => ({
  id, agent: "codex", kind: "question", title: "Question", question: words, body: null,
  options: [{ label: "Red", description: null }, { label: "Other", description: null }],
  custom_option_index: 1, default_option_index: null, multi_select: false,
} as InteractivePrompt);

beforeEach(() => {
  page = openPage();
  const values = {
    Node: page.window.Node, Element: page.window.Element, HTMLElement: page.window.HTMLElement, HTMLDivElement: page.window.HTMLDivElement,
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    CSS: page.window.CSS,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: page.window.MutationObserver,
  };
  for (const [key, value] of Object.entries(values)) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("prompt/answer")) return Response.json({ error: "failed", message: "it failed" }, { status: 500 });
    if (url.includes("pane/conversation?")) return Response.json({ source: "codex-transcript", activity: "idle", turns: [] });
    return Response.json({ commands: [], prompt: url.includes("pane/prompt") ? shown : null });
  }, { preconnect: globalThis.fetch.preconnect }));
});

afterEach(async () => {
  await page.close();
  fetchSpy.mockRestore();
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  descriptors.clear();
});

async function until(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 300 && !done(); turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2)); });
  if (!done()) throw new Error("what the test waits for never came");
}

test("unsent card text keeps the old question named beside it through later renders", async () => {
  const dock = document.createElement("div");
  document.body.append(dock);
  const view = (refresh: number, promptRefreshKey: number) => {
    const props: ComponentProps<typeof ChatView> = { paneId: "kept-pane", refreshKey: refresh, promptRefreshKey, connected: true, ended: false, agent: "codex", agentStatus: "blocked", promptDock: dock };
    return page.render(createElement(SettingsProvider, null, createElement(ChatView, props)));
  };
  const box = () => dock.querySelector<HTMLInputElement>(".prompt-card-custom input");
  const card = () => dock.textContent ?? "";
  shown = question("q1", "Which color?");
  await view(0, 0);
  await until(() => box() !== null);
  await page.type(box()!, "teal");
  shown = question("q2", "Which size?");
  await view(0, 1);
  await until(() => card().includes("Which size?"));
  expect(box()?.value).toBe("teal");
  expect(card()).toContain("You wrote this for: Which color?");
  await view(1, 1);
  await view(2, 1);
  expect(card()).toContain("You wrote this for: Which color?");
  // untouched, it goes no further than one replacement: a third question gets an empty box, the message box the words
  shown = question("q3", "Which shape?");
  await view(2, 2);
  await until(() => card().includes("Which shape?"));
  expect(box()?.value).toBe("");
  expect(composerDrafts.read(composerDraftKey("kept-pane")).text).toContain("teal");
  // written as an answer to an agent: the message box never sends it to a bare shell
  expect(composerDrafts.isAgentOnly(composerDraftKey("kept-pane"))).toBe(true);
});

test("a send that fails keeps the old question named beside the text", async () => {
  const dock = document.createElement("div");
  document.body.append(dock);
  const view = (refresh: number, promptRefreshKey: number) => {
    const props: ComponentProps<typeof ChatView> = { paneId: "failed-pane", refreshKey: refresh, promptRefreshKey, connected: true, ended: false, agent: "codex", agentStatus: "blocked", promptDock: dock };
    return page.render(createElement(SettingsProvider, null, createElement(ChatView, props)));
  };
  const box = () => dock.querySelector<HTMLInputElement>(".prompt-card-custom input");
  const card = () => dock.textContent ?? "";
  shown = question("q1", "Which color?");
  await view(0, 0);
  await until(() => box() !== null);
  await page.type(box()!, "teal");
  shown = question("q2", "Which size?");
  await view(0, 1);
  await until(() => card().includes("You wrote this for: Which color?"));
  await act(async () => { dock.querySelector<HTMLButtonElement>(".prompt-card-custom-row button")!.click(); });
  await until(() => box()?.value === "teal" && !box()!.disabled);
  await view(1, 1);
  await view(2, 1);
  expect(card()).toContain("You wrote this for: Which color?");
});
