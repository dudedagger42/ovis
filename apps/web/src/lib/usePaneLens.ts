import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from "react";
import type { HerdrPane } from "../../../../packages/protocol/protocol.ts";
import { paneStorageId } from "../../../../packages/protocol/machines.ts";
import { loadChatView } from "../components/chatViewLoader.ts";
import { prefetchPaneConversation } from "./api.ts";
import { holdChatForAgentOnly, PaneLenses } from "./paneLens.ts";
import { paneLifetimes } from "./paneLifetime.ts";
import { clearViewStorageCache, readStoredView, writeStoredView } from "./viewStorageCache.ts";
import type { PaneView } from "./actions.ts";
import { notificationViewForPane, type NotificationTarget } from "./notificationTarget.ts";
import type { TerminalPeek } from "./terminalPeek.ts";
import { HISTORY_PROMPTS } from "./settings.ts";
import type { Settings } from "./settings-model.ts";
import type { TelemetryViewSource } from "../../../../packages/protocol/telemetry.ts";
import { tally, usageCounters, type UsageCounters } from "./usageCounters.ts";
import { currentWaitingSends, subscribeWaitingSends, waitingKey, WAITING_SEND_MS } from "./sentWaiting.ts";

/** How long the pane's youngest unanswered send still counts as waiting, in ms (0 when none does) */
function waitingSendLeft(machineId: string, paneId: string): number {
  const now = Date.now();
  let left = 0;
  for (const send of currentWaitingSends(waitingKey(machineId, paneId))) if (send.unanswered !== true) left = Math.max(left, send.at + WAITING_SEND_MS - now);
  return left;
}

/**
 * The lens a pane opens in: the one picked for it by hand, remembered per pane, else its default
 * (lib/paneLens.ts), kept for the page once the pane is known so an agent starting or exiting in
 * it does not switch the lens under the user. A PC whose herdr has no terminal attach and no
 * mirror either (an older Windows bridge) always opens its chat: its terminal lens is only a
 * notice, so a remembered choice there is not worth keeping. A mirrored PC counts as having a
 * terminal.
 */
/**
 * Whose a lens is in this page: the pane under the herdr its PC is drawn under (lib/paneLifetime.ts),
 * so a pane ID a new herdr gave out again keeps no lens picked or settled for the last one's pane.
 */
export function lensOwner(machineId: string, paneId: string): string {
  const lifetime = paneLifetimes.effective(machineId);
  const pane = paneStorageId(machineId, paneId);
  return typeof lifetime === "string" ? `${lifetime}\u0000${pane}` : pane;
}

/** `hasAgent`: herdr leaves `agent` out for a shell, so callers compare with `!= null`; `keep` false only asks (a press, not a pick) */
export function storedView(lenses: PaneLenses, picks: ReadonlyMap<string, PaneView>, paneId: string, machineId: string, hasAgent: boolean | null, terminalAttach: boolean, keep = true): PaneView {
  if (!terminalAttach) return "chat";
  const key = lensOwner(machineId, paneId);
  const picked = picks.get(key);
  if (picked !== undefined) return picked;
  const stored = readStoredView(machineId, paneId);
  if (stored !== null) return stored;
  const coarse = window.matchMedia?.("(pointer: coarse)").matches === true;
  return keep ? lenses.of(key, hasAgent, coarse) : lenses.peek(key, hasAgent, coarse);
}

/** How long a chat stays one while herdr reads no agent in its pane (a test sets it) */
export const AGENT_GONE_GRACE = { ms: 4_000 };

/** Whether two lens keys are the same pane under the same herdr: a lifetime never named before matches, another one never does */
function sameLensPane(previous: string, next: string): boolean {
  try {
    const before = JSON.parse(previous) as unknown[], after = JSON.parse(next) as unknown[];
    if (!Array.isArray(before) || !Array.isArray(after) || before[0] === null) return false;
    const lifetimes = before[2] === null || before[2] === after[2];
    return before[0] === after[0] && before[1] === after[1] && lifetimes && before[6] === after[6];
  } catch { return false; }
}

export function usePaneLensState() {
  const [lens, setLens] = useState<{ key: string; view: PaneView }>({ key: "", view: "terminal" });
  const [viewPicks, setViewPicks] = useState<ReadonlyMap<string, PaneView>>(() => new Map());
  return { lens, setLens, viewPicks, setViewPicks };
}

export function usePaneLens({ settings, selectedPaneId, selectedMachineId, selectedPane, selectedAgent, terminalAttach, attachOn, notificationViewTarget, setNotificationViewTarget, lens, setLens, viewPicks, terminalPeek, setTerminalPeek }: {
  settings: Settings;
  selectedPaneId: string | null;
  selectedMachineId: string;
  selectedPane: HerdrPane | null;
  selectedAgent: HerdrPane["agent"] | null;
  terminalAttach: boolean;
  attachOn: (machineId: string) => boolean;
  notificationViewTarget: NotificationTarget | null;
  setNotificationViewTarget: Dispatch<SetStateAction<NotificationTarget | null>>;
  lens: { key: string; view: PaneView };
  setLens: Dispatch<SetStateAction<{ key: string; view: PaneView }>>;
  viewPicks: ReadonlyMap<string, PaneView>;
  terminalPeek: TerminalPeek | null;
  setTerminalPeek: Dispatch<SetStateAction<TerminalPeek | null>>;
}) {
  // the lens follows the selected pane: each pane remembers its own. It is derived directly in
  // the render that selects the pane, not in an effect or via setState-during-render: the pane's
  // terminal attaches in that render's layout effect, and deriving avoids a discarded double render.
  const prevDefaultView = useRef(settings.defaultView);
  const lenses = useMemo(() => {
    if (prevDefaultView.current !== settings.defaultView) {
      prevDefaultView.current = settings.defaultView;
      clearViewStorageCache();
    }
    return new PaneLenses(settings.defaultView);
  }, [settings.defaultView]);
  const lifetime = useSyncExternalStore(paneLifetimes.subscribe, () => paneLifetimes.effective(selectedMachineId));
  // A pane whose agent reads as gone keeps the chat only for a moment (herdr's detection blips while Codex starts a turn): an
  // agent that has really exited leaves a shell, where a chat's text would run as a command
  const agentless = selectedPane !== null && selectedAgent === null;
  const agentlessPane = agentless ? `${selectedMachineId}\u0000${selectedPaneId}` : null;
  const [graceOver, setGraceOver] = useState<string | null>(null);
  useEffect(() => {
    if (agentlessPane === null) { setGraceOver(null); return; }
    const timer = setTimeout(() => setGraceOver(agentlessPane), AGENT_GONE_GRACE.ms);
    return () => clearTimeout(timer);
  }, [agentlessPane]);
  // A message the user sent from this chat and the agent has not answered yet keeps the chat as well: a slow agent start on a
  // phone's link or a Windows host reads as "no agent" for longer than the grace, and a send must never move the user
  // out of the chat they sent it from. Should the agent really be gone, the next message is kept from the shell below
  const sendWaiting = useSyncExternalStore(subscribeWaitingSends, () => selectedPaneId !== null && waitingSendLeft(selectedMachineId, selectedPaneId) > 0);
  // a send that waits longer than its own timeout (WAITING_SEND_MS) no longer holds the chat: re-read when it runs out
  const [ranOut, runOut] = useState(0);
  useEffect(() => {
    if (!sendWaiting || selectedPaneId === null) return;
    const timer = setTimeout(() => runOut((n) => n + 1), waitingSendLeft(selectedMachineId, selectedPaneId) + 20);
    return () => clearTimeout(timer);
  }, [sendWaiting, selectedMachineId, selectedPaneId, ranOut]); // a younger send may still wait: time it too
  const agentGone = agentlessPane !== null && graceOver === agentlessPane && !sendWaiting;
  const lensKey = JSON.stringify([selectedPaneId, selectedMachineId, lifetime ?? null, selectedPane !== null, selectedAgent !== null, terminalAttach, settings.defaultView, agentGone]);
  // a link's or an alert's lens was for the pane it named under the herdr then: a pane ID another
  // herdr gave out again is not that pane, so the lens it named goes with that herdr
  const drawnUnder = useRef({ machineId: selectedMachineId, lifetime });
  const replaced = drawnUnder.current.machineId === selectedMachineId && typeof drawnUnder.current.lifetime === "string"
    && typeof lifetime === "string" && drawnUnder.current.lifetime !== lifetime;
  useEffect(() => {
    if (replaced) setNotificationViewTarget(null);
    if (drawnUnder.current.machineId !== selectedMachineId || typeof lifetime === "string") drawnUnder.current = { machineId: selectedMachineId, lifetime };
  }, [replaced, selectedMachineId, lifetime, setNotificationViewTarget]);
  const notificationView = replaced ? null : notificationViewForPane(notificationViewTarget, selectedMachineId, selectedPaneId);
  const chatPane = useRef<string | null>(null);
  const keyChanged = lens.key !== lensKey;
  let view = lens.view;
  if (keyChanged) {
    if (selectedPaneId !== null) {
      view = storedView(lenses, viewPicks, selectedPaneId, selectedMachineId, selectedPane ? selectedAgent !== null : null, terminalAttach);
      // A chat stays a chat while the same pane's agent or roster entry blips (herdr's detection while Codex starts a turn, a
      // refreshed snapshot, a herdr that named no lifetime for one read): only another pane, another herdr or the user's pick moves it
      if (view === "terminal" && lens.view === "chat" && !agentGone && chatPane.current !== null && sameLensPane(chatPane.current, lensKey)) view = "chat";
    }
  }
  let shown = view;
  if (notificationView !== null && !(notificationView === "chat" && selectedPane !== null && selectedAgent === null)) shown = notificationView;
  // A lens a link or an alert named is the pane's lens for this page from then on: the target ends on a roster refresh, a
  // follow of herdr's focus or a click on the same pane, and that must not turn the chat the user is typing in into the terminal
  if (keyChanged || (shown !== lens.view && selectedPaneId !== null)) {
    setLens({ key: lensKey, view: shown });
    if (keyChanged && terminalPeek !== null) setTerminalPeek(null);
  }
  view = shown;
  // A chat this pane would not open on its own with no agent is up only because it was kept, and a send from it may
  // reach the shell the agent left: it goes to an agent alone (useTerminalSends.ts). A chat the user picked, or the
  // pane's own default, sends as it always did
  const agentOnlyPane = agentless && selectedPaneId !== null && view === "chat"
    && storedView(lenses, viewPicks, selectedPaneId, selectedMachineId, false, terminalAttach, false) === "terminal"
    ? paneStorageId(selectedMachineId, selectedPaneId) : null;
  useLayoutEffect(() => agentOnlyPane === null ? undefined : holdChatForAgentOnly(agentOnlyPane), [agentOnlyPane]);
  // the key of the last render that drew this pane as a chat with the pane in the roster
  if (selectedPane !== null && selectedPaneId !== null) chatPane.current = shown === "chat" ? lensKey : null;
  const pressDepsRef = useRef({ lenses, viewPicks, attachOn });
  pressDepsRef.current = { lenses, viewPicks, attachOn };
  const pressPane = useCallback((machineId: string, paneId: string): void => {
    const { lenses: currentLenses, viewPicks: currentPicks, attachOn: currentAttachOn } = pressDepsRef.current;
    if (storedView(currentLenses, currentPicks, paneId, machineId, true, currentAttachOn(machineId), false) === "chat") {
      prefetchPaneConversation(paneId, machineId, HISTORY_PROMPTS);
    }
  }, []);
  return { lenses, view, pressPane };
}

export function usePaneViewPicks({ setViewPicks, setNotificationViewTarget, setTerminalPeek, setLens, setAutoSelected, selectedPaneId, selectedMachineId, view, agentOf, counters = usageCounters }: {
  setViewPicks: Dispatch<SetStateAction<ReadonlyMap<string, PaneView>>>;
  setNotificationViewTarget: Dispatch<SetStateAction<NotificationTarget | null>>;
  setTerminalPeek: Dispatch<SetStateAction<TerminalPeek | null>>;
  setLens: Dispatch<SetStateAction<{ key: string; view: PaneView }>>;
  setAutoSelected: Dispatch<SetStateAction<boolean>>;
  selectedPaneId: string | null;
  selectedMachineId: string;
  view: PaneView;
  agentOf: (machineId: string, paneId: string) => string | null | undefined;
  counters?: Pick<UsageCounters, "viewSwitch">;
}) {
  const agentOfRef = useRef(agentOf);
  agentOfRef.current = agentOf;
  const remember = useCallback((machineId: string, paneId: string, next: PaneView) => {
    const key = lensOwner(machineId, paneId);
    setViewPicks((current) => current.get(key) === next ? current : new Map(current).set(key, next));
    writeStoredView(machineId, paneId, next);
  }, []);

  const pickView = useCallback((machineId: string, paneId: string, next: PaneView, source: TelemetryViewSource | null) => {
    if (next === "chat" && source !== null) {
      loadChatView();
      prefetchPaneConversation(paneId, machineId, HISTORY_PROMPTS);
    }
    tally(() => counters.viewSwitch(next, agentOfRef.current(machineId, paneId), source, machineId));
    remember(machineId, paneId, next);
  }, [counters, remember]);

  const setView = useCallback(
    (next: PaneView, source: TelemetryViewSource | null) => {
      setNotificationViewTarget(null); setTerminalPeek(null);
      setLens((current) => ({ ...current, view: next }));
      setAutoSelected(false);
      if (selectedPaneId === null) return;
      if (next === view) remember(selectedMachineId, selectedPaneId, next);
      else pickView(selectedMachineId, selectedPaneId, next, source);
    },
    [pickView, selectedPaneId, selectedMachineId, remember, view],
  );
  return { pickView, setView };
}
