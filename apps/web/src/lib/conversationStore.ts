import { useSyncExternalStore } from "react";
import { ACCOUNT_SIGN_OUT_EVENT } from "../../../../packages/account/service.ts";
import { signInIdOf } from "../../../../packages/account/service-wire.ts";
import { ACCOUNT_SESSION_EVENT, indexedAccountStore, watchAccountWrites, type AccountSession } from "../../../../packages/account/store.ts";
import type { ConversationResponse } from "../../../../packages/protocol/protocol.ts";

/**
 * The newest-page conversation answers, kept in IndexedDB so a reloaded or restarted page (a phone's browser
 * drops a background tab) paints a pane's conversation at once and then asks the host only for what changed
 * (the stored ETag turns an unchanged page into a bodyless 304).
 *
 * An entry belongs to one machine + pane + page size (its URL), and to the `session` the web app observed it under:
 * the herdr lifetime plus the pane's conversation binding. It is never shown under another one. Bounded by pane
 * count and bytes, least recently written first out.
 */
export interface StoredAnswer {
  url: string;
  pane: string;
  session: string;
  etag: string;
  body: ConversationResponse;
  bytes: number;
}

export const STORED_PANES_KEPT = 20;
export const STORED_BYTES_KEPT = 48 * 1024 * 1024;
/** One write per entry per this long: a working agent changes its page every couple of seconds. */
export const STORE_WRITE_MS = 3000;
const DB_NAME = "ovis-conversation-cache";
/**
 * The format of what is stored, the shape of a ConversationResponse included: raise it when a page made by the
 * older app must not be painted by this one (an unchanged ETag would keep that page). An upgrade drops every row;
 * a tab still on an older version cannot open the newer database, so it neither reads nor overwrites it.
 */
export const STORED_FORMAT = 2;

interface Meta { url: string; pane: string; bytes: number; at: number }

let opened: Promise<IDBDatabase | null> | undefined;
let database: IDBDatabase | null = null;
/** Set by a purge: nothing is stored or read until the next sign-in (or a reload), so a read in flight cannot reopen a purged store. */
let purged = false;
/** Counts purges. Work that began before one keeps and shows nothing after it, a new sign-in's lift included. */
let purges = 0;
export function conversationPurges(): number { return purges; }
/** The last purge's database deletion, once asked for: a store opened after it is a new one. */
let erasing: Promise<void> = Promise.resolve();
/**
 * The sign-in the stored pages are kept under: null when nobody is signed in, undefined until it was read. While
 * purged it is the one that ended, and only another one lifts the purge.
 */
let signIn: string | null | undefined;
const signInOf = (session: AccountSession | undefined): string | null => session === undefined ? null : `${session.account}\u0000${signInIdOf(session)}`;
let readSession: () => Promise<AccountSession | undefined> = () => indexedAccountStore.get("session");
/** For tests. */
export function setSessionReader(read: typeof readSession): void { readSession = read; }
const purgeHooks = new Set<() => void>();
/** The memory cache of api.ts goes with the store on a purge. */
export function onConversationPurge(hook: () => void): void { purgeHooks.add(hook); }
/** A browser that never answers the open (a blocked upgrade, a locked profile) costs only the warm start. */
let openMs = 2000;
/** For tests. */
export function setStoreOpenMs(ms: number): void { openMs = ms; }

function open(): Promise<IDBDatabase | null> {
  opened ??= new Promise<IDBDatabase | null>((resolveOpen) => {
    let resolve: (value: IDBDatabase | null) => void = resolveOpen;
    if (typeof indexedDB === "undefined" || purged) { resolve(null); return; }
    const gaveUp = setTimeout(() => { resolve(null); pending.clear(); }, openMs);
    const settle = resolve;
    resolve = (value) => { clearTimeout(gaveUp); if (value !== null) database = value; settle(value); };
    try {
      const request = indexedDB.open(DB_NAME, STORED_FORMAT);
      request.onupgradeneeded = () => {
        for (const name of ["answers", "meta"]) {
          if (request.result.objectStoreNames.contains(name)) request.result.deleteObjectStore(name);
          request.result.createObjectStore(name, { keyPath: "url" });
        }
      };
      request.onsuccess = () => {
        // another tab's purge (deleteDatabase) must not wait on this connection
        request.result.onversionchange = () => { request.result.close(); if (database === request.result) database = null; opened = undefined; };
        resolve(request.result);
      };
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch { resolve(null); }
  });
  return opened;
}

function done(transaction: IDBTransaction): Promise<boolean> {
  return new Promise((resolve) => {
    transaction.oncomplete = () => resolve(true);
    transaction.onerror = () => resolve(false);
    transaction.onabort = () => resolve(false);
  });
}

function requested<T>(request: IDBRequest<T>): Promise<T | undefined> {
  return new Promise((resolve) => { request.onsuccess = () => resolve(request.result); request.onerror = () => resolve(undefined); });
}

const pending = new Map<string, StoredAnswer>();
const lastWritten = new Map<string, number>();
let timer: ReturnType<typeof setTimeout> | undefined;
let clock: () => number = () => Date.now();
/** For tests. */
export function setStoreClock(now: () => number): void { clock = now; }

async function write(answers: StoredAnswer[]): Promise<void> {
  const began = purges;
  const db = await open();
  if (db === null || answers.length === 0 || purged || began !== purges) return;
  try {
    const transaction = db.transaction(["answers", "meta"], "readwrite");
    const completed = done(transaction);
    const now = clock();
    for (const answer of answers) {
      transaction.objectStore("answers").put(answer);
      transaction.objectStore("meta").put({ url: answer.url, pane: answer.pane, bytes: answer.bytes, at: now } satisfies Meta);
    }
    await completed;
    await trim(db);
  } catch { /* a full or private-mode store only costs the warm start */ }
}

async function trim(db: IDBDatabase): Promise<void> {
  const all = (await requested(db.transaction("meta").objectStore("meta").getAll())) as Meta[] | undefined;
  if (all === undefined) return;
  const panes = new Map<string, { at: number; bytes: number; urls: string[] }>();
  for (const meta of all) {
    const pane = panes.get(meta.pane) ?? { at: 0, bytes: 0, urls: [] };
    pane.at = Math.max(pane.at, meta.at); pane.bytes += meta.bytes; pane.urls.push(meta.url);
    panes.set(meta.pane, pane);
  }
  let bytes = 0;
  for (const pane of panes.values()) bytes += pane.bytes;
  const oldest = [...panes.entries()].sort((a, b) => a[1].at - b[1].at);
  const drop: string[] = [];
  for (const [name, pane] of oldest) {
    if (panes.size - drop.length <= 1 || (panes.size - drop.length <= STORED_PANES_KEPT && bytes <= STORED_BYTES_KEPT)) break;
    drop.push(name); bytes -= pane.bytes;
  }
  if (drop.length === 0) return;
  const transaction = db.transaction(["answers", "meta"], "readwrite");
  for (const name of drop) for (const url of panes.get(name)!.urls) { transaction.objectStore("answers").delete(url); transaction.objectStore("meta").delete(url); lastWritten.delete(url); }
  await done(transaction);
}

function flushNow(): void {
  if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
  const batch = [...pending.values()];
  pending.clear();
  const at = clock();
  for (const answer of batch) lastWritten.set(answer.url, at);
  void write(batch);
}

/** Keeps the latest answer for a URL, written at most once per STORE_WRITE_MS. */
export function storeConversationAnswer(answer: StoredAnswer): void {
  if (purged) return;
  pending.set(answer.url, answer);
  const wait = Math.max(0, STORE_WRITE_MS - (clock() - (lastWritten.get(answer.url) ?? 0)));
  if (wait === 0) { flushNow(); return; }
  timer ??= setTimeout(flushNow, wait);
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushNow(); });
  addEventListener("pagehide", flushNow);
}

/** The stored answer for a URL when it was made under this session, else nothing (and a stale one is dropped). */
export async function loadStoredConversation(url: string, session: string | undefined): Promise<StoredAnswer | undefined> {
  if (purged) return undefined;
  const queued = pending.get(url);
  if (queued !== undefined) return queued.session === session ? queued : undefined;
  if (session === undefined) return undefined;
  const began = purges;
  const db = await open();
  if (db === null || began !== purges) return undefined;
  try {
    const found = (await requested(db.transaction("answers").objectStore("answers").get(url))) as StoredAnswer | undefined;
    if (found === undefined || began !== purges) return undefined;
    if (found.session !== session || typeof found.etag !== "string" || found.body === undefined) {
      forgetStoredUrl(url);
      return undefined;
    }
    return found;
  } catch { return undefined; }
}

function forgetStoredUrl(url: string): void {
  pending.delete(url); lastWritten.delete(url);
  void open().then((db) => {
    if (db === null) return;
    try {
      const transaction = db.transaction(["answers", "meta"], "readwrite");
      transaction.objectStore("answers").delete(url); transaction.objectStore("meta").delete(url);
    } catch { /* nothing to forget */ }
  });
}

/** Drops everything stored for a pane (its history changed under it). */
export function forgetStoredPane(pane: string): void {
  for (const [url, answer] of pending) if (answer.pane === pane) pending.delete(url);
  void open().then(async (db) => {
    if (db === null) return;
    try {
      const all = (await requested(db.transaction("meta").objectStore("meta").getAll())) as Meta[] | undefined;
      const mine = (all ?? []).filter((meta) => meta.pane === pane);
      if (mine.length === 0) return;
      const transaction = db.transaction(["answers", "meta"], "readwrite");
      for (const meta of mine) { transaction.objectStore("answers").delete(meta.url); transaction.objectStore("meta").delete(meta.url); lastWritten.delete(meta.url); }
    } catch { /* nothing to forget */ }
  });
}

/**
 * A stored conversation is the signed-in person's: it goes, with every queued write, when the sign-in ends (sign
 * out, sign out of every device, account deletion, here or elsewhere) or another one takes its place.
 */
export function purgeConversationStore(): void {
  purged = true;
  purges++;
  if (signIn === undefined || signIn === null) { signIn = undefined; void accountSessionChanged(); }
  for (const hook of purgeHooks) hook();
  pending.clear(); lastWritten.clear(); refreshing.clear(); failed.clear();
  if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
  const was = opened;
  opened = undefined;
  database?.close(); database = null;
  erasing = (was ?? Promise.resolve(null)).then((db) => { db?.close(); }, () => undefined).then(() => {
    try { if (typeof indexedDB !== "undefined") indexedDB.deleteDatabase(DB_NAME); } catch { /* nothing stored */ }
  });
  announce();
}

async function compareSignIn(): Promise<void> {
  let next: string | null;
  try { next = signInOf(await readSession()); } catch { return; }
  if (signIn === undefined) { signIn = next; return; }
  // a refreshed token is the same sign-in
  if (next === signIn) return;
  // pages kept while nobody was signed in stay through a sign-in
  if (signIn !== null && !purged) purgeConversationStore();
  if (next === null) return;
  if (purged) {
    const lifting = purges;
    await erasing;
    if (lifting !== purges) return;
    purged = false;
    opened = undefined;
  }
  signIn = next;
}

let comparing: Promise<void> = Promise.resolve();
/** The account's session record was written (here or in another tab): one reading at a time, in the order of the writes. */
export function accountSessionChanged(): Promise<void> {
  comparing = comparing.then(compareSignIn);
  return comparing;
}

if (typeof window !== "undefined") {
  window.addEventListener(ACCOUNT_SIGN_OUT_EVENT, purgeConversationStore);
  window.addEventListener(ACCOUNT_SESSION_EVENT, accountSessionChanged);
  // for as long as the page lives: a sign-out in another tab reaches this one's store
  watchAccountWrites();
  void accountSessionChanged();
}

/** For tests: forget the open database and every queued write. */
export function resetConversationStore(): void {
  purged = false; signIn = undefined;
  pending.clear(); lastWritten.clear();
  if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
  opened = undefined;
}

// A pane shown from the store (or the memory cache) says so until its first live read lands.
const refreshing = new Set<string>();
/** Panes whose first live read failed since they were entered: a page restored after that is not "refreshing". */
const failed = new Set<string>();
const listeners = new Set<() => void>();
function announce(): void { for (const listener of listeners) listener(); }
export function markRefreshing(pane: string): void { if (!failed.has(pane) && !refreshing.has(pane)) { refreshing.add(pane); announce(); } }
export function clearRefreshing(pane: string): void { failed.delete(pane); if (refreshing.delete(pane)) announce(); }
/** The first live read of an entered pane failed: nothing is refreshing, and a late restore must not say so. */
export function markReadFailed(pane: string): void { failed.add(pane); if (refreshing.delete(pane)) announce(); }
/** A pane is entered or left: what the last visit knew about its first read goes. */
export function leavePane(pane: string): void { failed.delete(pane); if (refreshing.delete(pane)) announce(); }
export function isRefreshing(pane: string): boolean { return refreshing.has(pane); }
export function useConversationRefreshing(pane: string): boolean {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => refreshing.has(pane), () => false);
}
