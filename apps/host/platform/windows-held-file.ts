import { lstatSync, opendirSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { windowsFileUsersAsync } from "./windows-restart-manager.ts";
import type { windowsFileUsers } from "./windows-restart-manager.ts";

/**
 * The one transcript a pane's agent holds open on Windows, proved through the Restart Manager: Windows has no /proc to
 * list a process's open files. Used for omp (omp.ts) and Codex (codex.ts), whose stores keep one `.jsonl` per session
 * `depth` folders below `sessions`.
 */
export type HeldLayout = { readonly sessions: string; readonly depth: number };
/** `spawned`: the transcripts `skip` names (threads the pane's agent spawned) that its processes held beside `name`. */
export type HeldFile = { readonly name: string; readonly id: string; readonly pids: readonly number[]; readonly spawned?: readonly string[] };
/** How many of the newest transcripts `skip` is asked of before the search: spawned threads are recent, and are left out of it. */
const SPAWNED_LOOK = 256;

/** How long the Restart Manager may take for one pane: a query takes 0.2 to 1 s on a busy PC and a search needs a dozen. */
const HELD_FILE_MS = 12_000;

/**
 * Recency bounds where RM looks for the pane's file (the newest 1024); it never identifies a holder. The
 * rest are only checked to hold nothing of the pane's. Don't use a partial directory walk.
 */
function candidates({ sessions, depth }: HeldLayout): { recent: string[]; rest: string[] } | null {
  const files: { path: string; mtime: number }[] = [];
  let entries = 0;
  function walk(path: string, levels: number): boolean {
    const dir = opendirSync(path);
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (++entries > 8192) return false;
        if (levels > 1 && entry.isDirectory() && !walk(join(path, entry.name), levels - 1)) return false;
        if (levels === 1 && entry.isFile() && entry.name.endsWith(".jsonl")) {
          const file = join(path, entry.name);
          const stat = lstatSync(file);
          if (stat.isFile()) files.push({ path: file, mtime: stat.mtimeMs });
        }
      }
      return true;
    } finally { dir.closeSync(); }
  }
  if (!walk(realpathSync(sessions), depth)) return null;
  const sorted = files.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : 1)).map(file => file.path);
  return { recent: sorted.slice(0, 1024), rest: sorted.slice(1024) };
}

function fileId(path: string): string | null {
  const stat = lstatSync(path, { bigint: true });
  return stat.isFile() ? `${stat.dev}:${stat.ino}` : null;
}

type Holder = NonNullable<ReturnType<typeof windowsFileUsers>>[number];
/** Who holds these files: from the file threads, or (tests) a function that answers at once. */
export type HolderQuery = (paths: readonly string[]) => ReturnType<typeof windowsFileUsers> | Promise<ReturnType<typeof windowsFileUsers>>;
type Proof = { readonly name: string; readonly id: string; readonly users: readonly Holder[] };
function sameHolders(expected: readonly Holder[], current: readonly Holder[] | null): boolean {
  return current !== null && current.length === expected.length && expected.every(user =>
    current.some(other => user.pid === other.pid && user.started === other.started));
}

/**
 * Whether every transcript of `batch` that the pane's processes hold is one `skip` names (a thread the pane's Codex spawned,
 * which it holds beside the one it shows): the batch is split only where it holds one. Null query answers refuse.
 */
async function onlySkippedHeld(batch: string[], query: (paths: string[]) => Promise<readonly unknown[] | null>, skip: (path: string) => boolean): Promise<boolean> {
  const held = await query(batch);
  if (held === null) return false;
  if (held.length === 0) return true;
  if (batch.length === 1) return skip(batch[0]!);
  const half = Math.ceil(batch.length / 2);
  return await onlySkippedHeld(batch.slice(0, half), query, skip) && await onlySkippedHeld(batch.slice(half), query, skip);
}

// Per-pane search hints, never authorization. Replacing a slot also prevents an older scan from
// putting its hint back after a newer refresh or after the pane is forgotten.
const proofHints = new Map<string, { proof?: Proof }>();
const MAX_PROOF_HINTS = 128;

export function forgetWindowsHeldFile(key?: string): void {
  if (key === undefined) proofHints.clear();
  else proofHints.delete(key);
}

/**
 * RM reports a union, so split only positive batches until a single file names its holders.
 * Start with recent candidates; once a file is found one negative batch must exclude every other.
 * RM's start time is in 100ns ticks since 1601; a holder born since herdr was asked is a reused
 * PID, not the pane's process. Only an exclusive, unambiguous session can be returned.
 */
export async function windowsHeldFile(layout: HeldLayout, pids: readonly number[], askedAt: number | undefined, key: string | undefined,
  holders: HolderQuery = windowsFileUsersAsync, expectedStarts?: ReadonlyMap<number, number>, skip?: (path: string) => boolean): Promise<HeldFile | null> {
  const hint = key === undefined ? undefined : proofHints.get(key)?.proof;
  const slot: { proof?: Proof } = {};
  if (key !== undefined) {
    proofHints.delete(key);
    proofHints.set(key, slot);
    for (const oldest of proofHints.keys()) {
      if (proofHints.size <= MAX_PROOF_HINTS) break;
      proofHints.delete(oldest);
    }
  }
  if (askedAt === undefined) return null;
  const before = BigInt(askedAt + 11_644_473_600_000) * 10_000n;
  const births = new Map<number, bigint>();
  const found = new Map<string, { id: string; pids: number[] }>();
  const deadline = performance.now() + HELD_FILE_MS;
  let queries = 0;
  async function owners(paths: string[], exclusive = false) {
    if (++queries > 64 || performance.now() >= deadline) return null;
    const raw = await holders(paths);
    if (!raw) return null;
    if (exclusive && raw.some(user => user.pid !== process.pid && !pids.includes(user.pid))) return [];
    const matched = raw.filter(user => pids.includes(user.pid));
    for (const { pid, started } of matched) {
      const sampled = births.get(pid);
      if (started <= 0n || started >= before || (sampled !== undefined && sampled !== started)) return null;
      const expected = expectedStarts?.get(pid);
      if (expected !== undefined && Number(started / 10_000n - 11_644_473_600_000n) !== expected) return null;
      births.set(pid, started);
    }
    return matched;
  }
  // Whether the paths hold nothing of the pane's (`none`) is told by the query that asked, so the half of a positive batch
  // its other half did not hold is known to hold it without a query. A second holder, or a file shared with another process, does
  // not stop the search: the final check of every other file (below) refuses what it finds.
  async function scan(paths: string[], known = false): Promise<{ ok: boolean; none: boolean }> {
    if (!paths.length) return { ok: true, none: true };
    await setImmediate();
    const one = paths.length === 1 ? paths[0] : undefined;
    const id = one === undefined ? null : fileId(one);
    const held = known && one === undefined ? [{}] : await owners(paths, one !== undefined);
    if (held === null) return { ok: false, none: false };
    if (!held.length) return { ok: true, none: true };
    if (one !== undefined) {
      if (id === null || fileId(one) !== id) return { ok: false, none: false };
      if (skip?.(one)) return { ok: true, none: true };
      found.set(one, { id, pids: (held as { pid: number }[]).map(user => user.pid) });
      return { ok: true, none: false };
    }
    const half = Math.ceil(paths.length / 2);
    const first = await scan(paths.slice(0, half));
    if (!first.ok) return first;
    if (found.size > 0) return { ok: true, none: false };
    return await scan(paths.slice(half), first.none);
  }
  try {
    const store = candidates(layout);
    if (!store) return null;
    const paths = store.recent;
    let proof: Proof | undefined;
    // Recompute the candidate universe and newest-1024 membership: opening an existing
    // transcript need not change any directory mtime, and a file write can change the ranking.
    if (hint && paths.includes(hint.name) && hint.users.every(user => pids.includes(user.pid)) && fileId(hint.name) === hint.id) {
      const confirmed = await owners([hint.name], true);
      // A failed hint lookup is not a failed proof: the full scan may find a different file.
      if (confirmed !== null && fileId(hint.name) !== hint.id) return null;
      if (sameHolders(hint.users, confirmed)) proof = hint;
    }
    // Spawned threads are known by their first record, not found by the Restart Manager: they are left out of the search and
    // of the exclusion, which would otherwise bisect to each of them
    const spawnedNames = skip === undefined ? new Set<string>() : new Set(paths.slice(0, SPAWNED_LOOK).filter(skip));
    const searched = paths.filter(path => !spawnedNames.has(path));
    if (!proof) {
      if (!(await scan(searched.slice(0, 32))).ok) return null;
      if (!found.size && !(await scan(searched.slice(32))).ok) return null;
      const match = found.entries().next().value;
      if (!match) return null;
      const [name, { id, pids: heldBy }] = match;
      const confirmed = await owners([name], true);
      if (!confirmed || !heldBy.every(pid => confirmed.some(user => user.pid === pid)) || fileId(name) !== id) return null;
      proof = { name, id, users: confirmed.filter(user => heldBy.includes(user.pid)) };
    }
    const { name, id, users } = proof;
    // Even a single remaining file is a union query here: any pane holder, shared or not, is ambiguous,
    // also of a file older than the newest 1024 (asked in batches of that size).
    const others = [...searched.filter(path => path !== name), ...store.rest];
    for (let at = 0; at < others.length; at += 1024) {
      const batch = others.slice(at, at + 1024);
      const held = await owners(batch);
      if (held?.length === 0) continue;
      if (held === null || skip === undefined || !await onlySkippedHeld(batch, (paths) => owners(paths), skip)) return null;
    }
    // The positive probe, warm or cold, preceded exclusion; the file may no longer have its exclusive holder (a /new or
    // a resume let go of it meanwhile).
    if (!sameHolders(users, await owners([name], true))) return null;
    if (fileId(name) !== id) return null;
    if (key !== undefined && proofHints.get(key) === slot) slot.proof = proof;
    // which of the spawned threads it holds beside this one: the caller must then see the screen show this one
    async function heldOf(batch: string[]): Promise<string[] | null> {
      if (!batch.length) return [];
      const some = await owners(batch);
      if (some === null) return null;
      if (!some.length) return [];
      if (batch.length === 1) return batch;
      const half = Math.ceil(batch.length / 2);
      const left = await heldOf(batch.slice(0, half));
      const right = left === null ? null : await heldOf(batch.slice(half));
      return left === null || right === null ? null : [...left, ...right];
    }
    const spawned = spawnedNames.size > 0 ? await heldOf([...spawnedNames]) : [];
    if (spawned === null) return null;
    return { name, id, pids: users.map(user => user.pid), ...spawned.length > 0 ? { spawned } : {} };
  } catch { return null; } // Missing directory, vanished file, or unavailable Restart Manager.
}

/**
 * Every transcript of the newest 1024 that these processes hold open and no other process does, for a holder that serves
 * several clients (Codex's managed app server): which of them a pane shows is not the Restart Manager's to say.
 * Null when a holder cannot be proved (a reused PID, a start time other than `expectedStarts`'s, no Restart Manager) or there are over 16.
 */
export async function windowsHeldAmong(layout: HeldLayout, pids: readonly number[], askedAt: number | undefined,
  holders: HolderQuery = windowsFileUsersAsync, expectedStarts?: ReadonlyMap<number, number>): Promise<string[] | null> {
  if (askedAt === undefined || pids.length === 0) return null;
  const before = BigInt(askedAt + 11_644_473_600_000) * 10_000n;
  const births = new Map<number, bigint>();
  const found: string[] = [];
  const deadline = performance.now() + HELD_FILE_MS;
  let queries = 0;
  async function mine(paths: string[]): Promise<boolean | null> {
    if (++queries > 64 || performance.now() >= deadline) return null;
    const raw = await holders(paths);
    if (!raw) return null;
    for (const { pid, started } of raw.filter(user => pids.includes(user.pid))) {
      const sampled = births.get(pid);
      if (started <= 0n || started >= before || (sampled !== undefined && sampled !== started)) return null;
      const expected = expectedStarts?.get(pid);
      if (expected !== undefined && Number(started / 10_000n - 11_644_473_600_000n) !== expected) return null;
      births.set(pid, started);
    }
    if (paths.length === 1 && raw.some(user => user.pid !== process.pid && !pids.includes(user.pid))) return false;
    return raw.some(user => pids.includes(user.pid));
  }
  async function scan(paths: string[]): Promise<boolean> {
    if (!paths.length) return true;
    await setImmediate();
    const held = await mine(paths);
    if (held === null) return false;
    if (!held) return true;
    if (paths.length === 1) {
      const path = paths[0]!;
      const id = fileId(path);
      if (id === null) return false;
      found.push(path);
      return found.length <= 16;
    }
    const half = Math.ceil(paths.length / 2);
    return await scan(paths.slice(0, half)) && await scan(paths.slice(half));
  }
  try {
    const store = candidates(layout);
    if (!store || !await scan(store.recent)) return null;
    return found.sort();
  } catch { return null; }
}

/**
 * What changes when a rollout is created under `sessions`: the modification times of the folders from the file's own up to
 * `sessions` (a new file, the first of a day or of a month, moves the one it joins). A cheap reread's evidence that no
 * other file has taken the pane's place; "" when a folder cannot be read.
 */
export function heldSignature(name: string, sessions: string): string {
  try {
    const stops: number[] = [];
    for (let folder = dirname(name); ; folder = dirname(folder)) {
      stops.push(lstatSync(folder).mtimeMs);
      if (folder === sessions || dirname(folder) === folder || stops.length > 8) break;
    }
    return stops.join(",");
  } catch { return ""; }
}

/**
 * Whether `name`, proved held by `pids` (file id `id`) earlier, still is: the same file, now open in these processes (born when
 * `expectedStarts` says) and by no process besides them and this one, and that no other transcript is held by them. Two queries, no search.
 */
export async function windowsStillHeld(layout: HeldLayout, name: string, id: string, pids: readonly number[], askedAt: number | undefined,
  holders: HolderQuery = windowsFileUsersAsync, expectedStarts?: ReadonlyMap<number, number>, skip?: (path: string) => boolean, spawned: readonly string[] = []): Promise<boolean> {
  if (askedAt === undefined) return false;
  try {
    if (fileId(name) !== id) return false;
    await setImmediate();
    const users = await holders([name]);
    if (!users || users.some(user => user.pid !== process.pid && !pids.includes(user.pid))) return false;
    const mine = users.filter(user => pids.includes(user.pid));
    const before = BigInt(askedAt + 11_644_473_600_000) * 10_000n;
    if (mine.length === 0 || mine.some(({ pid, started }) => started <= 0n || started >= before
      || (expectedStarts?.has(pid) && Number(started / 10_000n - 11_644_473_600_000n) !== expectedStarts.get(pid)))) return false;
    // a conversation resumed in the same process leaves this file held and opens another: none of the others may be the pane's
    const store = candidates(layout);
    if (!store) return false;
    // (the spawned threads held beside it when it was proved are left out, as they were then)
    const others = [...store.recent, ...store.rest].filter(path => path !== name && !spawned.includes(path));
    for (let at = 0; at < others.length; at += 1024) {
      const batch = others.slice(at, at + 1024);
      const mineOf = async (paths: string[]) => { const raw = await holders(paths); return raw === null ? null : raw.filter(user => pids.includes(user.pid)); };
      const held = await mineOf(batch);
      if (held === null) return false;
      if (held.length > 0 && (skip === undefined || !await onlySkippedHeld(batch, mineOf, skip))) return false;
    }
    return fileId(name) === id;
  } catch { return false; }
}

/**
 * What changes when a rollout is created anywhere in `sessions`: the modification times of its newest year, month and day
 * folders (Codex files a rollout under the day it starts). "" when they cannot be read.
 */
export function storeSignature(sessions: string): string {
  try {
    const stops: number[] = [lstatSync(sessions).mtimeMs];
    let folder = sessions;
    for (let level = 0; level < 3; level++) {
      const newest = readdirSync(folder).filter(name => /^\d+$/.test(name)).sort().at(-1);
      if (newest === undefined) break;
      folder = join(folder, newest);
      stops.push(lstatSync(folder).mtimeMs);
    }
    return stops.join(",");
  } catch { return ""; }
}
