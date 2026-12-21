import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { fetchPaneConversation, peekPaneConversation, restorePaneConversation } from "./api.ts";
import { loadStoredConversation, resetConversationStore, setStoreClock, storeConversationAnswer, STORED_PANES_KEPT, STORE_WRITE_MS } from "./conversationStore.ts";
import { observePaneSessions, paneKey, paneSessionEvents, sessionNow } from "./liveSessions.ts";
import { conversationUrl } from "../../../../packages/sdk/session-requests.ts";
import type { ConversationResponse } from "../../../../packages/protocol/protocol.ts";

/** Just enough IndexedDB for the store: keyed object stores with put, get, getAll, delete in one transaction. */
function fakeIndexedDb(): { stores: Map<string, Map<string, unknown>> } {
  const stores = new Map<string, Map<string, unknown>>();
  const request = <T>(run: () => T): IDBRequest<T> => {
    const made = {} as { result: T; onsuccess?: () => void };
    queueMicrotask(() => { made.result = run(); made.onsuccess?.(); });
    return made as unknown as IDBRequest<T>;
  };
  const database = {
    transaction(names: string | string[]) {
      const tx = { oncomplete: null as null | (() => void), objectStore(name: string) {
        const rows = stores.get(name)!;
        return {
          put: (row: { url: string }) => request(() => { rows.set(row.url, structuredClone(row)); }),
          get: (key: string) => request(() => rows.get(key)),
          getAll: () => request(() => [...rows.values()]),
          delete: (key: string) => request(() => { rows.delete(key); }),
        };
      } };
      void names;
      setTimeout(() => tx.oncomplete?.(), 0);
      return tx;
    },
  };
  (globalThis as unknown as { indexedDB: unknown }).indexedDB = { open: () => {
    const made = {} as { result: unknown; onupgradeneeded?: () => void; onsuccess?: () => void };
    made.result = { ...database, createObjectStore: (name: string) => { if (!stores.has(name)) stores.set(name, new Map()); } };
    setTimeout(() => { made.onupgradeneeded?.(); made.onsuccess?.(); }, 0);
    return made;
  } };
  return { stores };
}

const realFetch = globalThis.fetch;
let now = 1_000_000;
beforeEach(() => { resetConversationStore(); now = 1_000_000; setStoreClock(() => now); });
afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as unknown as { indexedDB?: unknown }).indexedDB;
  observePaneSessions([{ id: "local", snapshot: { panes: [] } }], paneSessionEvents());
});

const body = (history: string, text = "hi"): ConversationResponse => ({ source: "claude-transcript", history_id: history, turns: [{ role: "user", text }] }) as unknown as ConversationResponse;
const observe = (lifetime: string, ...panes: [string, string][]) => observePaneSessions([{ id: "local", snapshot: { herdr_lifetime: lifetime, panes: panes.map(([pane_id, value]) => ({ pane_id, agent: "claude", agent_session: { agent: "claude", kind: "id", source: "herdr:claude", value } })) } }], paneSessionEvents());
const entry = (pane: string, session: string, history = "h1") => ({ url: `local/${pane}`, pane, session, etag: `"${history}"`, body: body(history), bytes: 10 });

describe("stored conversations", () => {
  it("keeps a page for its session only", async () => {
    fakeIndexedDb();
    storeConversationAnswer(entry("p1", "life1\u0000s1"));
    now += STORE_WRITE_MS + 1;
    await new Promise((done) => setTimeout(done, 20));
    resetConversationStore();
    expect((await loadStoredConversation("local/p1", "life1\u0000s1"))?.body.history_id).toBe("h1");
    expect(await loadStoredConversation("local/p1", "life2\u0000s1")).toBeUndefined();
    // another herdr lifetime dropped it for good
    expect(await loadStoredConversation("local/p1", "life1\u0000s1")).toBeUndefined();
  });

  it("holds at most STORED_PANES_KEPT panes, the least recently written going first", async () => {
    const { stores } = fakeIndexedDb();
    for (let n = 0; n < STORED_PANES_KEPT + 3; n++) {
      now += STORE_WRITE_MS + 1;
      storeConversationAnswer(entry(`p${n}`, "s"));
      await new Promise((done) => setTimeout(done, 15));
    }
    const kept = [...stores.get("answers")!.keys()];
    expect(kept).toHaveLength(STORED_PANES_KEPT);
    expect(kept).not.toContain("local/p0");
    expect(kept).toContain(`local/p${STORED_PANES_KEPT + 2}`);
  });

  it("paints a reloaded chat from the store and sends its ETag, so an unchanged page costs a 304", async () => {
    fakeIndexedDb();
    observe("life1", ["rp1", "s1"]);
    expect(peekPaneConversation("rp1", "local", 10)).toBeUndefined();
    // a page written by an earlier load of the app (nothing of it is in memory now)
    storeConversationAnswer({ url: conversationUrl("rp1", "local", { prompts: 10 }), pane: paneKey("rp1", "local"), session: sessionNow(paneKey("rp1", "local"))!, etag: "\"h1\"", body: body("h1"), bytes: 10 });
    await new Promise((done) => setTimeout(done, 20));
    resetConversationStore();
    const restored = await restorePaneConversation("rp1", "local", 10);
    expect(restored?.history_id).toBe("h1");
    expect(peekPaneConversation("rp1", "local", 10)?.history_id).toBe("h1");
    let sent = null as string | null;
    globalThis.fetch = ((input: Request | string, init?: RequestInit) => {
      sent = new Headers(init?.headers).get("if-none-match") ?? (input instanceof Request ? input.headers.get("if-none-match") : null);
      return Promise.resolve(new Response(null, { status: 304, headers: { etag: "\"h1\"" } }));
    }) as unknown as typeof fetch;
    expect((await fetchPaneConversation("rp1", "local", { prompts: 10 })).history_id).toBe("h1");
    expect(sent).toBe("\"h1\"");
  });

  it("does not show a stored page under another herdr lifetime", async () => {
    fakeIndexedDb();
    observe("life1", ["rp2", "s1"]);
    storeConversationAnswer({ url: conversationUrl("rp2", "local", { prompts: 10 }), pane: paneKey("rp2", "local"), session: sessionNow(paneKey("rp2", "local"))!, etag: "\"h1\"", body: body("h1"), bytes: 10 });
    await new Promise((done) => setTimeout(done, 20));
    resetConversationStore();
    observe("life2", ["rp2", "s1"]);
    expect(await restorePaneConversation("rp2", "local", 10)).toBeUndefined();
  });
});
