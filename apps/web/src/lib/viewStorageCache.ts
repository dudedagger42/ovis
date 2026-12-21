import { paneStorageId } from "../../../../packages/protocol/machines.ts";
import type { PaneView } from "./actions.ts";
import { paneLifetimes } from "./paneLifetime.ts";

const VIEW_PREFIX = "ovis:view:";
/** `chat@<terminal>`: a Chat picked while the pane ran no agent, with the terminal it was picked over (lib/shellSends.ts) */
const SHELL_PICK = "chat@";
const storageCaches = new WeakMap<Storage, Map<string, PaneView | null>>();
const fallbackCache = new Map<string, PaneView | null>();
const storageListeners = new WeakSet<Window>();

function currentStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function cacheFor(storage: Storage | null): Map<string, PaneView | null> {
  if (storage === null) return fallbackCache;
  let cache = storageCaches.get(storage);
  if (cache === undefined) {
    cache = new Map();
    storageCaches.set(storage, cache);
  }
  return cache;
}

function watchStorage(): void {
  if (typeof window === "undefined" || storageListeners.has(window)) return;
  storageListeners.add(window);
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key.startsWith(VIEW_PREFIX) || event.key.startsWith("ovis:pane-lifetime:")) {
      clearViewStorageCache();
    }
  });
}

export function clearViewStorageCache(): void {
  const storage = currentStorage();
  if (storage !== null) storageCaches.get(storage)?.clear();
  fallbackCache.clear();
}

paneLifetimes.subscribe(clearViewStorageCache);
paneLifetimes.onRetire(() => clearViewStorageCache());

function cacheKey(machineId: string, paneId: string): string {
  const lifetime = paneLifetimes.effective(machineId) ?? "";
  return `${lifetime}\u0000${paneStorageId(machineId, paneId)}`;
}

export function readStoredView(machineId: string, paneId: string): PaneView | null {
  watchStorage();
  const storage = currentStorage();
  const cache = cacheFor(storage);
  const key = cacheKey(machineId, paneId);
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let value: PaneView | null = null;
  try {
    const stored = paneLifetimes.paneStorage.getItem(`${VIEW_PREFIX}${paneStorageId(machineId, paneId)}`);
    if (stored === "chat" || stored === "terminal") value = stored;
    else if (stored?.startsWith(SHELL_PICK)) value = "chat";
  } catch {
  }
  cache.set(key, value);
  return value;
}

/** The terminal a stored Chat pick was made over with no agent in it, else null */
export function storedShellPick(machineId: string, paneId: string): string | null {
  try {
    const stored = paneLifetimes.paneStorage.getItem(`${VIEW_PREFIX}${paneStorageId(machineId, paneId)}`);
    return stored?.startsWith(SHELL_PICK) ? stored.slice(SHELL_PICK.length) : null;
  } catch {
    return null;
  }
}

/** An agent was seen in the pane: its Chat pick now counts as one made over an agent */
export function forgetShellPick(machineId: string, paneId: string): void {
  if (storedShellPick(machineId, paneId) !== null) writeStoredView(machineId, paneId, "chat", null);
}

/** `shell`: the terminal of a Chat picked over no agent, null for one over an agent; left out, a stored one stays */
export function writeStoredView(machineId: string, paneId: string, next: PaneView, shell?: string | null): void {
  watchStorage();
  const storage = currentStorage();
  const cache = cacheFor(storage);
  cache.set(cacheKey(machineId, paneId), next);
  const over = next !== "chat" ? null : shell === undefined ? storedShellPick(machineId, paneId) : shell;
  try {
    paneLifetimes.paneStorage.setItem(`${VIEW_PREFIX}${paneStorageId(machineId, paneId)}`, over === null ? next : `${SHELL_PICK}${over}`);
  } catch {
  }
}
