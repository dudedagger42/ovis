/** GET /api/agents: one agent kind herdr can start (`agent.start` kind), with a display label. */
export interface AgentKind {
  kind: string;
  label: string;
  /** whether the server finds the agent's command (its kind) on its PATH; absent from an older bridge */
  installed?: boolean;
}

/**
 * GET /api/workspace/agent-accounts: the sign-ins of this PC itself a new session may start under, by agent kind. `key` is
 * the usage list's key for the account (POST create `agent.account`); `label` its email, null when the sign-in names none.
 */
export interface AgentAccounts {
  claude: { key: string; label: string | null }[];
}
