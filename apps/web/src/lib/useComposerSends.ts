import { isAgentAtRest } from "../../../../packages/protocol/agent-status.ts";
import { paneLifetimes } from "./paneLifetime.ts";
import { useCallback, useMemo, useRef, type MutableRefObject } from "react";
import { ApiError } from "@ovis/sdk/host";
import { answerFromText, answerRefusal, needsConfirmation, type TypedAnswer } from "./promptAnswer.ts";
import { composerDelivery, composerMessage, pendingActionUncertain, submitNote, submitNotTyped, submitRefusal, withheldRefusal, type DraftRefusal } from "./compose.ts";
import type { PaneSubmitRetention } from "./paneSubmitRetention.ts";
import { pendingMessages, UNCONFIRMED_SEND } from "./pendingMessages.ts";
import { paneStorageId } from "../../../../packages/protocol/machines.ts";
import { FALLBACK_ENTER_WITHHELD_MESSAGE } from "../../../../packages/protocol/submit-outcome.ts";
import { dismissWaitingSend, rememberWaitingSend, restampWaitingSend, stampedBaseline, waitingBaseline, waitingKey } from "./sentWaiting.ts";
import { composerDraftKey, composerDrafts } from "./composerDraft.ts";
import type { AgentStatus, InteractivePrompt, PromptAnswer } from "../../../../packages/protocol/protocol.ts";
import type { HerdrSocket, SubmitDelivery, SubmitResult, SubmitSelection } from "./ws.ts";
import { plainError } from "./paneTerminalShared.ts";
import type { Translate } from "./i18n.ts";
import type { MachineSession } from "./machineSession.ts";
import { currentComposerTarget } from "./liveSessions.ts";
import { canQueueText, checkQueueEditor, isPlainCodexText } from "../../../../packages/protocol/submit.ts";
import { timingPaint } from "./deviceTimings.ts";
import { CONFIRM_SETTLE_MS } from "./confirmSettle.ts";

export interface ComposerSendsDeps {
  /** a typed answer whose sending could not be confirmed after its text may have been typed (`answer_typed`): the PC
   * and pane it was sent to */
  onAnswerMayRemain?: (machine: string, pane: string) => void;
  agent: string | null;
  agentStatus: AgentStatus | undefined;
  codexTarget?: string | null;
  claudeTarget?: string | null;
  openCodeTarget?: string | null;
  answerPanePrompt: (answer: { pane_id: string; prompt_id: string }) => Promise<unknown>;
  answering: InteractivePrompt | null;
  answerPending: boolean;
  draftHeldForRef: MutableRefObject<string | null>;
  dropSecondEscape: () => void;
  ended: boolean;
  heldByOpenQueue: boolean;
  heldRef: MutableRefObject<boolean>;
  inputAtRest?: () => boolean;
  observeRef: MutableRefObject<boolean>;
  paneId: string | null;
  paneRef: MutableRefObject<string | null>;
  pendingAnswer: { pane: string; promptId: string; answer: TypedAnswer } | null;
  pendingScopeRef: MutableRefObject<string | null>;
  chatNavigation: MutableRefObject<number>;
  setChatLocalSend: (update: (current: { key: number; navigationGeneration: number }) => { key: number; navigationGeneration: number }) => void;
  sessionRef: MutableRefObject<MachineSession | null>;
  queueOwner: string | null;
  queueStore: unknown;
  machineId: string;
  secretRef: MutableRefObject<string | null>;
  setPendingAnswer: (answer: { pane: string; promptId: string; answer: Pick<PromptAnswer, "option_index" | "option_indices" | "custom_text"> } | null) => void;
  setPromptRefresh: (update: (key: number) => number) => void;
  settings: { autoSendQueued: boolean };
  /** a message was typed into `pane` now */
  noteSent: (pane: string, text: string) => void;
  socketRef: MutableRefObject<HerdrSocket | null>;
  stillOpenNote: (open: { pane: string; agent: string; command: string; named: boolean; history: string | undefined }) => string;
  stillOpenNotedRef: MutableRefObject<boolean>;
  stillOpenRef: MutableRefObject<{ pane: string; agent: string; command: string; named: boolean; history: string | undefined } | null>;
  submitComposerMessage: (text: string, delivery: SubmitDelivery, clearDraft?: string, sendAnyway?: boolean, pendingId?: string, resendGeneration?: number, agentOnly?: boolean, holdOnly?: boolean, commandKey?: string, selection?: SubmitSelection, withheld?: "send" | "take_back", extra?: { overHeld?: boolean; tappedAt?: number }) => Promise<SubmitResult> | null;
  submitRetention: PaneSubmitRetention | null;
  t: Translate;
}

/** how long a send that waited for the herdr's name waits for the pane's session to follow it */
const TARGET_WAIT_MS = 3_000;

/** What composerSend tells the send it hands over to: when it was clicked, and what the wait or the button asks of it */
interface Clicked { wall: number; perf: number; waited?: boolean; agentOnly?: boolean; overHeld?: boolean }

export function useComposerSends(deps: ComposerSendsDeps) {
  const { agent, agentStatus, codexTarget = null, answerPanePrompt, answering, answerPending, chatNavigation, draftHeldForRef, dropSecondEscape, ended, heldByOpenQueue, heldRef, inputAtRest, observeRef, paneId, paneRef, pendingAnswer, pendingScopeRef, queueOwner, queueStore, machineId, secretRef, sessionRef, setChatLocalSend, setPendingAnswer, setPromptRefresh, settings, noteSent, socketRef, stillOpenNote, stillOpenNotedRef, stillOpenRef, submitComposerMessage, submitRetention, t } = deps;

  const claudeTarget = agent === "claude" ? deps.claudeTarget ?? null : null;
  const { onAnswerMayRemain } = deps;
  const openCodeTarget = agent === "opencode" ? deps.openCodeTarget ?? null : null;
  const sendAnswer = useCallback((pane: string, prompt: InteractivePrompt, choice: TypedAnswer): Promise<boolean | string> => {
    setPendingAnswer(null);
    // the PC it goes to, as it goes: a refusal coming after a switch to another PC is still this one's
    const machine = machineId;
    return answerPanePrompt({ pane_id: pane, prompt_id: prompt.id, ...choice }).then(
      () => { setPromptRefresh((key) => key + 1); return true; },
      (cause: unknown) => {
        setPromptRefresh((key) => key + 1);
        if (cause instanceof ApiError && cause.code === "reply_unconfirmed") return t("OpenCode did not confirm the answer. Check the question before sending again.");
        if (cause instanceof ApiError && cause.status === 409 && cause.code === "prompt_changed" && cause.answerTyped) {
          if (onAnswerMayRemain) { onAnswerMayRemain(machine, pane); return t("The answer could not be confirmed as sent."); }
          return t("The answer could not be confirmed as sent. A draft may be left in Codex's input: check it before you send anything next.");
        }
        // a Codex queued question that cannot take this answer as written: nothing was typed
        if (cause instanceof ApiError && cause.status === 400 && cause.code === "invalid_answer" && prompt.agent === "codex" && prompt.queued !== undefined) {
          return `${t("This answer cannot be sent from here as written. Change it, or answer in the terminal.")} ${cause.detail}`;
        }
        return cause instanceof ApiError && cause.status === 409 ? t("The question on screen changed; check it and answer again.") : plainError(cause);
      },
    );
  }, [answerPanePrompt, machineId, onAnswerMayRemain, setPendingAnswer, setPromptRefresh, t]);

  // when a typed pick was set to wait: a Confirm within CONFIRM_SETTLE_MS of it is two fast Enters or a keyboard firing twice
  const pendingSetAt = useRef(0);
  const waitingAnswer = useMemo(() => {
    if (answerPending || paneId === null || answering === null || pendingAnswer === null || pendingAnswer.pane !== paneId || pendingAnswer.promptId !== answering.id) return null;
    const pane = paneId, choice = pendingAnswer.answer;
    return {
      confirm: (): Promise<boolean | string> => Date.now() - pendingSetAt.current < CONFIRM_SETTLE_MS ? Promise.resolve(false) : sendAnswer(pane, answering, choice),
      cancel: (): void => setPendingAnswer(null),
    };
  }, [answering, answerPending, paneId, pendingAnswer, sendAnswer, setPendingAnswer]);

  const sendNowRef = useRef<(id: string) => Promise<void>>(async () => {});

  const sendWhenNamed = useCallback(
    // `hold`: Alt+Enter, kept in the queued list for its Send now alone, whatever automatic sending or the agent's state says
    // `withheld`: Send it or Take it back on `text`, whose Enter into Claude Code the PC withheld (withheldRefusal)
    (text: string, clearDraft?: string, sendAnyway = false, agentOnly = false, now = false, hold = false, withheld?: "send" | "take_back", clicked?: Clicked): boolean | string | DraftRefusal | Promise<boolean | string | DraftRefusal> => {
      // a send that waited for the herdr's name times from the click, not from the end of the wait
      const started = clicked?.perf ?? performance.now();
      const pane = paneRef.current;
      const selected = agent === "codex" || agent === "claude" || agent === "opencode";
      const current = () => pane !== null && currentComposerTarget(pane, machineId) === (claudeTarget ?? codexTarget ?? openCodeTarget);
      if (agent === "claude" && !claudeTarget) return submitNote("session_target_unsupported", "", agent);
      if (selected && !current()) return submitNote("pending_target_changed", "");
      if (pane !== null && answerPending) return false;
      // Codex's queue open in the terminal holds the input, and a message typed into it would become its answer:
      // the open question is answered from here (below), so only a message that is not an answer is held back
      if (pane !== null && heldByOpenQueue && (answering === null || hold || withheld !== undefined)) {
        return t("Codex has a question open in the terminal: answer it above, or close it there (alt+↓) to message Codex.");
      }
      // Send it: the draft a refusal named goes as the message, over itself (the server clears it, then
      // sends the same text). A menu opened since would take it as a choice, so it is never an answer
      const asDraft = clearDraft !== undefined && text === clearDraft;
      if (pane !== null && asDraft && answering !== null) return submitNote("agent_blocked", "");
      // a hold is typed into nothing now: it is never an answer, and its Send now checks the menu then
      // Send it and Take it back are never an answer: the PC refuses them while a menu is open
      if (pane !== null && answering !== null && !hold && withheld === undefined) {
        // never typed into the agent's menu: only as one of its options, or its own reply row
        const choice = answerFromText(answering, text);
        if (choice === null) return answerRefusal(answering);
        // a typed option is never sent on a word: a "2" or a "yes" picks it for good, so the card's Confirm asks first
        if (needsConfirmation(answering, choice) || (choice.option_index !== undefined && answering.kind === "question")) {
          pendingSetAt.current = Date.now();
          setPendingAnswer({ pane, promptId: answering.id, answer: choice });
          return true;
        }
        return sendAnswer(pane, answering, choice);
      }
      if (heldRef.current || secretRef.current !== null) return false;
      // never a silent nothing: a connection that is neither up nor coming back says so, and the draft stays
      if (!(socketRef.current?.connected || socketRef.current?.reconnecting)) return t("Not sent: the terminal is disconnected.");
      // the PC checks Claude's box holds exactly this paste, and that it is the same Claude, before it presses anything
      if (withheld !== undefined) {
        const sentAt = Date.now(), sentAfter = pane === null ? null : waitingBaseline(waitingKey(machineId, pane));
        const result = submitComposerMessage(text, "immediate", undefined, false, undefined, undefined, false, false, undefined, { expectedTarget: undefined, current }, withheld);
        return result === null ? false : result.then((answer) => {
          if (!answer.ok) {
            // the paste stays in Claude's box after any other refusal, and so does the way out of it, unless the Claude it went to is gone
            if (answer.code === "pending_target_changed") return submitRefusal(answer.code, answer.message, answer.draft, answer.box, agent);
            return withheldRefusal(text, answer.code === "input_changed" ? undefined : submitNote(answer.code, answer.message, agent), answer.code === "input_changed");
          }
          if (withheld === "send" && pane !== null && current()) {
            setChatLocalSend((now) => ({ key: now.key + 1, navigationGeneration: chatNavigation.current }));
            rememberWaitingSend(waitingKey(machineId, pane), text, sentAt, stampedBaseline(sentAfter, answer.sendingAt, sentAt), timingPaint("send", started));
            noteSent(pane, text);
          }
          return true;
        });
      }
      // A screen a peek left open in the terminal would take the message: Send says so and keeps it,
      // and the note's Send anyway sends it once (the recognizer may be wrong), as a plain send: it
      // answers this guard, never a box the server showed
      const notedStillOpen = stillOpenNotedRef.current;
      stillOpenNotedRef.current = false;
      const open = stillOpenRef.current;
      if (sendAnyway && notedStillOpen) sendAnyway = false;
      else if (!sendAnyway && !hold && open !== null && open.pane === pane) {
        stillOpenNotedRef.current = true;
        return { note: stillOpenNote(open), anyway: true, plain: true };
      }
      // herdr reads an idle Claude with a live subagent as working (a braille title spinner, and
      // "Waiting for N background agents to finish"); its own box at rest says it can take the message
      // a herdr-core server (`terminal-modes`) also shows a pane blocked while it reads a card its agent did not report.
      // Until this connection's features are known that cannot be told apart: a blocked pane is then taken as one
      const listening = socketRef.current;
      const cardWaits = listening?.featuresListed?.() === true ? listening.typesArrows() : true;
      const settled = composerDelivery(agent, agentStatus, cardWaits);
      const checkEditor = isAgentAtRest(agentStatus) && checkQueueEditor(agent);
      let delivery: SubmitDelivery = settled;
      if (hold) delivery = "hold";
      else if ((agentStatus === "working" || checkEditor)
        && settings.autoSendQueued && !now && !sendAnyway && clearDraft === undefined
        && canQueueText(agent, composerMessage(text))) delivery = { queueAgent: agent };
      else if (settled === "queue" && agentStatus === "working" && inputAtRest?.() === true) delivery = "immediate";
      else if (settled === "queue" && !settings.autoSendQueued) delivery = "hold";
      // Send anyway answered a box seen at once: an agent that started working since would queue it unchecked.
      // Send it too: queued, the draft's text could go again after the draft itself was sent in the terminal
      if ((sendAnyway || asDraft) && delivery !== "immediate") return t("Not sent: the agent started working since. Check the terminal, then send again.");
      const navigation = chatNavigation.current;
      const socket = socketRef.current, session = sessionRef.current;
      const sentAt = clicked?.wall ?? Date.now();
      const sentAfter = pane === null ? null : waitingBaseline(waitingKey(machineId, pane));
      // a PC that cannot hold refuses a hold rather than queuing it to go on its own (HerdrSocket `holdOnly`)
      const draftKey = pane === null ? null : composerDraftKey(paneStorageId(machineId, pane));
      const command = draftKey === null ? undefined : composerDrafts.commandKey(draftKey, text);
      // sent while the connection is down, after a wait, ungated, or while the PC names no herdr: the agent may have exited,
      // or another herdr's shell may hold the pane ID, though this chat still shows an agent, so it goes to an agent alone
      if (clicked?.agentOnly || (agent !== null && (!socket?.connected || paneLifetimes.generation(machineId) === null))) agentOnly = true;
      let expectedTarget = clearDraft === undefined && !sendAnyway ? claudeTarget ?? undefined : undefined;
      if (agent === "opencode" && delivery !== "immediate") {
        if (!openCodeTarget) return submitNote("session_target_unsupported", "", agent);
        expectedTarget = openCodeTarget;
      }
      if (codexTarget !== null) {
        const message = composerMessage(text);
        if (delivery !== "immediate" || (clearDraft === undefined && !sendAnyway && (isPlainCodexText(message) || /^\/plan\s*$/u.test(message)))) {
          expectedTarget = codexTarget;
        }
      }
      const selection = selected ? { expectedTarget, current, openCode: agent === "opencode" } : undefined;
      // `overHeld`: the user chose to discard the held input, which goes once this is accepted; `tappedAt`: the wait for a
      // connection is counted from the click, not from the end of the wait for the herdr's name
      const extra: [withheld?: undefined, options?: { overHeld?: boolean; tappedAt?: number }] = clicked?.overHeld || clicked?.waited ? [undefined, { overHeld: clicked.overHeld === true, ...(clicked.waited ? { tappedAt: clicked.wall } : {}) }] : [];
      const result = submitComposerMessage(text, delivery, delivery === "immediate" ? clearDraft : undefined, sendAnyway, undefined, undefined, agentOnly, hold, command, selection, ...extra);
      // The bubble shows as sent the moment the frame leaves, before the PC's receipt (about a second on Windows, with its
      // checks of the agent's box): the receipt settles it, and a refusal, a queued or an unconfirmed message takes it back.
      // The composer's own text is untouched until then, so a refusal still returns the draft.
      const asked = result !== null && delivery === "immediate" && pane !== null && !hold && clearDraft === undefined && !sendAnyway
        && (!selected || current());
      const askedKey = asked ? waitingKey(machineId, pane) : null;
      const askedId = askedKey === null ? null : rememberWaitingSend(askedKey, text, sentAt, sentAfter, timingPaint("send", started));
      if (askedId !== null) setChatLocalSend((current) => ({ key: current.key + 1, navigationGeneration: navigation }));
      const takeBack = (): void => { if (askedKey !== null && askedId !== null) dismissWaitingSend(askedKey, askedId); };
      // a queue or a hold needs the connection up (it is not held for it): say so rather than do nothing
      if (result === null && !socket?.connected) return t("Not sent: the terminal is disconnected.");
      return result === null ? false : result.then((answer) => {
        // Neither a dropped connection nor a cleared old draft proves this message was typed.
        // Without a receipt, leave the retryable composer text and report the uncertainty.
        if (!answer.ok) {
          takeBack();
          if (draftKey !== null && command !== undefined && answer.code === "submit_partial" && answer.message === FALLBACK_ENTER_WITHHELD_MESSAGE) {
            composerDrafts.forgetCommand(draftKey, command);
          }
          if (agent === "claude" && answer.code === "submit_partial" && answer.message === FALLBACK_ENTER_WITHHELD_MESSAGE && socket?.withheldEnter()) return withheldRefusal(text);
          return submitRefusal(answer.code, answer.message, answer.draft, answer.box, agent);
        }
        if (selection && !selection.current()) { takeBack(); return true; }
        if (answer.unconfirmed && pane !== null) pendingMessages.keepUnconfirmed(paneStorageId(machineId, pane), text);
        // A queued follow-up was typed now only when its receipt says so: an ok with no `pending` also
        // answers a replayed id, or a row sent or discarded since
        const typedNow = answer.pending === undefined && !answer.unconfirmed && !answer.replayed && (delivery === "immediate" || answer.typedNow === true);
        if (!typedNow) takeBack();
        if (typedNow) {
          if (askedKey !== null && askedId !== null) restampWaitingSend(askedKey, askedId, stampedBaseline(sentAfter, answer.sendingAt, sentAt));
          else {
            if (paneRef.current === pane && socketRef.current === socket && sessionRef.current === session) {
              setChatLocalSend((current) => ({ key: current.key + 1, navigationGeneration: navigation }));
            }
            if (pane !== null) rememberWaitingSend(waitingKey(machineId, pane), text, sentAt, stampedBaseline(sentAfter, answer.sendingAt, sentAt), timingPaint("send", started));
          }
        }
        if (pane !== null && typedNow) noteSent(pane, text);
        if (now && !answer.replayed && answer.pending !== undefined) void sendNowRef.current(answer.pending.id);
        return true;
      }, (error: unknown) => { takeBack(); throw error; });
    },
    [agent, agentStatus, codexTarget, claudeTarget, openCodeTarget, answering, answerPending, heldByOpenQueue, sendAnswer, submitComposerMessage, queueStore, machineId, settings.autoSendQueued, noteSent, inputAtRest, stillOpenNote],
  );

  // a send that waited goes through the newest render's closure: the pane's session, agent and state follow the herdr's name
  const latest = useRef({ send: sendWhenNamed, agent, card: answering?.id ?? null, ready: (_pane: string | null): boolean => true });
  latest.current = {
    send: sendWhenNamed, agent, card: answering?.id ?? null,
    ready: (pane) => {
      if (pane === null || (agent !== "claude" && agent !== "codex" && agent !== "opencode")) return true;
      const target = claudeTarget ?? codexTarget ?? openCodeTarget;
      return target !== null && currentComposerTarget(pane, machineId) === target;
    },
  };

  /**
   * A draft shown from storage before the PC names its herdr (lib/paneLifetime.ts awaiting) may be for another herdr's pane under
   * the same ID: the send waits for the name. The stored herdr named: it goes, once the pane's session is read. Another named, or
   * none in time: nothing is sent and the text stays in the box.
   */
  const composerSend = useCallback((text: string, clearDraft?: string, sendAnyway = false, agentOnly = false, now = false, hold = false, withheld?: "send" | "take_back", ungated = false, overHeld = false): ReturnType<typeof sendWhenNamed> => {
    const clicked: Clicked = { wall: Date.now(), perf: performance.now(), ...(overHeld ? { overHeld } : {}) };
    const showedAgent = latest.current.agent !== null;
    // the question open at the click: what was typed answers that one, or none
    const askedAtClick = latest.current.card;
    // Send anyway, on the note of a wait that timed out: this message only, the stored state left as it is
    if (ungated || !paneLifetimes.awaiting(machineId)) {
      return latest.current.send(text, clearDraft, sendAnyway, agentOnly, now, hold, withheld, ungated && showedAgent ? { ...clicked, agentOnly: true } : clicked);
    }
    const pane = paneRef.current;
    const key = pane === null ? null : waitingKey(machineId, pane);
    const boxAction = clearDraft === undefined && !sendAnyway && !now && !hold && withheld === undefined;
    // the plain send of the box shows as sent while it waits, as it does while the connection comes back; the wait's end settles it
    const bubble = key !== null && boxAction && !agentOnly ? rememberWaitingSend(key, text, clicked.wall, waitingBaseline(key)) : null;
    if (bubble !== null) setChatLocalSend((current) => ({ key: current.key + 1, navigationGeneration: chatNavigation.current }));
    const takeBack = (): void => { if (key !== null && bubble !== null) dismissWaitingSend(key, bubble); };
    const norm = (value: string): string => value.replace(/[\s\u00a0]+/gu, " ").trim();
    const boxText = (): string => pane === null ? "" : norm(composerDrafts.read(composerDraftKey(paneStorageId(machineId, pane))).text);
    // a quick reply was never in the box: only what was in it at the click is compared with it afterwards
    const fromBox = pane !== null && clearDraft === undefined && withheld === undefined && !agentOnly && boxText() === norm(text);
    const sessionRead = (): Promise<void> => new Promise((resolve) => {
      const until = Date.now() + TARGET_WAIT_MS;
      // the first look is a moment later: the render that follows the name has not happened yet
      const look = (): void => { if (latest.current.ready(pane) || Date.now() >= until) resolve(); else setTimeout(look, 50); };
      setTimeout(look, 50);
    });
    return paneLifetimes.whenNamed(machineId).then(async (named) => {
      if (named === "same") await sessionRead();
      takeBack();
      if (named === "different") return t("Not sent: the PC runs a different herdr now, so this message was moved to Recover unsent text.");
      if (named === "timeout") {
        const note = t("Not sent: this PC has not confirmed which terminals it holds. Your message stayed here. If this PC's terminals were restarted, it may reach a different one.");
        // Send anyway sends what the box holds, so only the box's own send offers it; Claude has no session to send to unnamed
        return boxAction && latest.current.agent !== "claude" ? { note, unnamed: true as const } : note;
      }
      // the pane gone, or the box emptied or edited since the click: what was asked for is not what is in front of the user
      if (paneRef.current !== pane) return t("Not sent: the pane changed while the send waited. Your message stayed here.");
      // a hold, Send it and Take it back are never an answer
      if (!hold && withheld === undefined && latest.current.card !== askedAtClick) return t("Not sent: the question changed while it waited. Check it and send again.");
      if (fromBox && boxText() !== norm(text)) return t("Not sent: the message changed while it waited. Check it and send again.");
      return latest.current.send(text, clearDraft, sendAnyway, agentOnly, now, hold, withheld, { ...clicked, waited: true, ...(showedAgent ? { agentOnly: true } : {}) });
    });
  }, [machineId, t, chatNavigation, setChatLocalSend]);

  const actOnPending = useCallback(async (id: string, action: "steer" | "discard" | "edit" | "dismiss"): Promise<void> => {
    const perform = async (): Promise<void> => {
      const owner = queueOwner, pane = paneId;
      const socket = socketRef.current, scope = pendingScopeRef.current;
      if (owner === null || pane === null || paneRef.current !== pane) return;
      pendingMessages.refresh(owner);
      const message = pendingMessages.read(owner).find((item) => item.id === id);
      if (!message || message.state === "sending") return;
      // The X on an uncertain row dismisses only that copy, even offline, and never
      // turns into a queue discard if a later publish changed the row to queued/held.
      const dismiss = action === "dismiss" || action === "discard" && message.state === "uncertain";
      if (dismiss && message.state !== "uncertain") return;
      // This connection's own record goes to the bridge: its discard of an uncertain record is a "dismissed"
      // outcome (no withdrawal, no draft restore) and lifts that record's hold on the pane's queue. A copy no
      // live connection here owns, or one the bridge cannot dismiss, is hidden on this page alone.
      if (dismiss && !(message.serverOwned && socket?.connected && pendingMessages.isOwned(owner, id, scope))) {
        pendingMessages.dismissCopy(owner, id);
        return;
      }
      let hideLocally = false;
      // Editing needs this connection's withdrawal authority, not just a saved held copy.
      if (action === "edit" && (!message.serverOwned || message.state !== "queued" && message.state !== "held" || message.resendInFlight)) return;
      if (action === "steer" && (message.state === "uncertain" || !socket?.connected || heldRef.current || secretRef.current !== null || observeRef.current || ended)) return;
      // a question open in the terminal takes what is typed as its answer: said on the row, never a silent nothing. A
      // collapsed Codex question leaves the input alone, so Send now is left to the PC
      if (action === "steer" && (heldByOpenQueue || (answering !== null && answering.queued !== "collapsed"))) {
        pendingMessages.fail(owner, id, { code: "question_open", message: t("Answer the open question first, then send this.") }, false);
        return;
      }
      if (message.serverOwned && !pendingMessages.isOwned(owner, id, scope)) return;
      // keys held back in the terminal draft would run in front of the message: the server pastes a
      // server-owned row's text and sends Enter without looking for a partial line (only Claude's box
      // is checked there). The row stays as it is, so Send now after the draft is settled, or Discard, still works.
      if (action === "steer" && draftHeldForRef.current === pane) {
        pendingMessages.fail(owner, id, { code: "held_input", message: "send or discard the held input first" }, false);
        return;
      }
      const open = stillOpenRef.current;
      if (action === "steer" && open !== null && open.pane === pane) {
        pendingMessages.fail(owner, id, { code: "still_open", message: stillOpenNote(open) }, false);
        return;
      }
      if (!pendingMessages.begin(owner, id)) return;
      try {
        if (message.serverOwned) {
          // A successful action can replay a prior discard. Only the matching sent removal,
          // published before the action result, proves that this explicit Send now ran anything.
          let delivered = false, edited = false;
          const off = socket?.on((frame) => {
            if (frame.type !== "pending-messages" || frame.pane_id !== pane) return;
            if (frame.removed?.some((item) => item.id === id && item.outcome === "sent")) delivered = true;
            // The serialized discard receipt, not an ok result (which can replay a send),
            // is the atomic withdrawal authority. Restore immediately even if WS closes
            // before pending-result arrives. A concurrent delivery never restores text.
            if (action === "edit" && !edited && frame.removed?.some((item) => item.id === id && item.outcome === "discarded")) {
              edited = true;
              composerDrafts.restorePending(`ovis:composer-draft:${owner}`, message.text, message.agent_only === true);
            }
          });
          try {
            const generation = message.resendGeneration ?? 0;
            const result = action === "steer"
              ? socket?.pendingAction(pane, id, "steer", generation, false, () => {
                if (paneRef.current === pane && socketRef.current === socket) dropSecondEscape();
              })
              : socket?.pendingAction(pane, id, "discard", generation, action === "edit");
            if (!result && dismiss) { hideLocally = true; return; }
            if (!result) {
              pendingMessages.fail(owner, id, { code: "not_transmitted", message: "the connection dropped before this message was sent" }, pendingActionUncertain("not_transmitted", message.state));
              return;
            }
            const releaseSubmit = submitRetention?.retain(pane);
            const answer = await result.finally(() => releaseSubmit?.());
            if (answer.ok && action === "steer" && delivered) noteSent(pane, message.text);
            // still in flight on the bridge, no longer there, or its connection ended (the bridge settles that one's
            // records itself): the copy goes from this page only
            if (!answer.ok && dismiss && ["pending_uncertain", "pending_not_found", "disconnected", "not_transmitted"].includes(answer.code)) hideLocally = true;
            else if (!answer.ok) pendingMessages.fail(owner, id, { code: answer.code, message: answer.message }, pendingActionUncertain(answer.code, message.state),
              action === "steer" ? message.resendGeneration ?? 0 : undefined);
          } finally {
            off?.();
          }
          // Only the matching server removal receipt removes an authoritative item.
        } else if (action === "discard") {
          pendingMessages.removeCopy(owner, id);
        } else if (message.state === "held") {
          if ((agent === "claude" || agent === "opencode") && (!message.pending_target || message.pending_target !== (claudeTarget ?? openCodeTarget))) {
            pendingMessages.fail(owner, id, { code: "pending_target_changed", message: submitNote("session_target_unsupported", "") }, false);
            return;
          }
          if (!pendingMessages.unconfirm(owner, id)) {
            return;
          }
          const sentAt = Date.now(), sentAfter = waitingBaseline(waitingKey(machineId, pane));
          const target = message.pending_target;
          const result = submitComposerMessage(message.text, "immediate", undefined, false, id, message.resendGeneration ?? 0, message.agent_only === true,
            false, undefined, target === undefined ? undefined : { expectedTarget: target, openCode: agent === "opencode", current: () => currentComposerTarget(pane, machineId) === target });
          if (!result) {
            pendingMessages.fail(owner, id, { code: "not_transmitted", message: "the connection dropped before this message was sent" }, false);
            return;
          }
          const answer = await result;
          // an older bridge's raw input has no receipt: the copy stays, not confirmed, rather than going as sent
          if (answer.ok && answer.unconfirmed) pendingMessages.fail(owner, id, UNCONFIRMED_SEND, true, message.resendGeneration ?? 0);
          else if (answer.ok) {
            pendingMessages.removeCopy(owner, id);
            if (answer.pending === undefined) {
              if (answer.typedNow === true) rememberWaitingSend(waitingKey(machineId, pane), message.text, sentAt, stampedBaseline(sentAfter, answer.sendingAt, sentAt));
              noteSent(pane, message.text);
            }
          }
          // A concurrent Edit can remove storage while this copy is busy. Its exact
          // withdrawal refusal settles that copy instead of recreating a held row.
          else if (answer.code === "pending_discarded") pendingMessages.removeCopy(owner, id);
          else pendingMessages.fail(owner, id, { code: answer.code, message: answer.message }, !submitNotTyped(answer.code), message.resendGeneration ?? 0);
        }
      } catch {
        if (dismiss) hideLocally = true;
        else pendingMessages.fail(owner, id, { code: "disconnected", message: t("Not confirmed. Check the terminal before sending again.") }, true);
      } finally {
        const now = pendingMessages.end(owner, id);
        if (hideLocally) pendingMessages.dismissCopy(now, id);
      }
    };
    // Web Locks reduce contention where supported; the bridge's stable resend ID is the
    // authority on LAN HTTP and when two tabs have already read the same held copy.
    if (navigator.locks) await navigator.locks.request(`pending:${queueOwner}:${id}`, perform);
    else await perform();
  }, [agent, claudeTarget, openCodeTarget, answering, dropSecondEscape, ended, heldByOpenQueue, machineId, paneId, queueOwner, submitComposerMessage, submitRetention, noteSent, stillOpenNote]);

  sendNowRef.current = (id) => actOnPending(id, "steer");

  return { composerSend, actOnPending, waitingAnswer };
}
