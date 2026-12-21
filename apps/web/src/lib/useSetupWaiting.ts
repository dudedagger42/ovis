import { useEffect, useRef, useState } from "react";
import { useMachineApi } from "./machineContext.tsx";

const SETUP_POLL_MS = 3000;
/** a pane that reports working, idle or done is past its startup screens after this long */
const SETUP_WINDOW_MS = 120_000;

/**
 * Whether the pane (an agent whose startup screens have a chat card) shows one of those screens now, read while the
 * terminal lens is up and the chat, which reads it otherwise, is not. One read every few seconds, none while hidden.
 */
export function useSetupWaiting({ paneId, agent, agentStatus, enabled }: { paneId: string | null; agent: string | null; agentStatus?: string | null | undefined; enabled: boolean }): boolean {
  const { fetchPanePromptState } = useMachineApi();
  const [waiting, setWaiting] = useState(false);
  const unreported = agentStatus === undefined || agentStatus === null || agentStatus === "unknown" || agentStatus === "blocked";
  const active = enabled && paneId !== null && (agent === "claude" || agent === "codex");
  const since = useRef({ pane: paneId, at: Date.now() });
  if (since.current.pane !== paneId) since.current = { pane: paneId, at: Date.now() };
  useEffect(() => {
    if (!active || paneId === null) { setWaiting(false); return; }
    let cancelled = false;
    const controller = new AbortController();
    let timer = 0;
    const read = async (): Promise<void> => {
      if (!unreported && Date.now() - since.current.at > SETUP_WINDOW_MS) { setWaiting(false); return; }
      if (typeof document === "undefined" || document.visibilityState !== "hidden") {
        try {
          const next = await fetchPanePromptState(paneId, controller.signal);
          if (!cancelled) setWaiting(next.prompt?.setup === true);
        } catch { if (!cancelled) setWaiting(false); }
      }
      if (!cancelled) timer = window.setTimeout(() => void read(), SETUP_POLL_MS);
    };
    void read();
    return () => { cancelled = true; controller.abort(); window.clearTimeout(timer); };
  }, [active, unreported, paneId, fetchPanePromptState]);
  return active && waiting;
}
