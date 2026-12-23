export const MAX_HISTORY_LEADS = 50;

export type LeadHistoryState = {
  historyOpen: boolean;
  expandedHistoryTickets: string[];
};

export type ActivityPanelState = {
  otherLeadsOpen: boolean;
  expandedOtherLeads: string[];
  historyByLead: Record<string, LeadHistoryState>;
};

export function createDefaultActivityPanelState(): ActivityPanelState {
  return { otherLeadsOpen: false, expandedOtherLeads: [], historyByLead: {} };
}

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const values: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0 || seen.has(item)) continue;
    seen.add(item);
    values.push(item);
  }
  return values;
}

function parseHistoryByLead(raw: unknown): Record<string, LeadHistoryState> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const entries: Array<[string, LeadHistoryState]> = [];
  for (const [leadAgentId, value] of Object.entries(raw)) {
    if (leadAgentId.trim().length === 0) continue;
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    entries.push([
      leadAgentId,
      {
        historyOpen: typeof record.historyOpen === "boolean" ? record.historyOpen : false,
        expandedHistoryTickets: parseStringArray(record.expandedHistoryTickets),
      },
    ]);
  }
  // 对象键顺序即写入顺序，裁剪时保留最后写入的记录。
  const kept = entries.slice(-MAX_HISTORY_LEADS);
  const historyByLead: Record<string, LeadHistoryState> = {};
  for (const [leadAgentId, value] of kept) historyByLead[leadAgentId] = value;
  return historyByLead;
}

export function parseActivityPanelState(raw: unknown): ActivityPanelState {
  if (raw === undefined || raw === null) return createDefaultActivityPanelState();
  let source: unknown = raw;
  if (typeof raw === "string") {
    try {
      source = JSON.parse(raw);
    } catch {
      return createDefaultActivityPanelState();
    }
  }
  if (typeof source !== "object" || source === null || Array.isArray(source)) {
    return createDefaultActivityPanelState();
  }
  const record = source as Record<string, unknown>;
  return {
    otherLeadsOpen: typeof record.otherLeadsOpen === "boolean" ? record.otherLeadsOpen : false,
    expandedOtherLeads: parseStringArray(record.expandedOtherLeads),
    historyByLead: parseHistoryByLead(record.historyByLead),
  };
}

function toggleStringValue(values: readonly string[], value: string): string[] {
  return values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
}

function withLeadHistory(
  state: ActivityPanelState,
  leadAgentId: string,
  update: (current: LeadHistoryState) => LeadHistoryState,
): ActivityPanelState {
  const existing = state.historyByLead[leadAgentId];
  const current: LeadHistoryState =
    existing ?? { historyOpen: false, expandedHistoryTickets: [] };
  const next = update(current);
  if (existing !== undefined) {
    return {
      ...state,
      historyByLead: { ...state.historyByLead, [leadAgentId]: next },
    };
  }
  const entries = Object.entries(state.historyByLead);
  const overflow = entries.length + 1 - MAX_HISTORY_LEADS;
  const kept = overflow > 0 ? entries.slice(overflow) : entries;
  const historyByLead: Record<string, LeadHistoryState> = {};
  for (const [key, value] of kept) historyByLead[key] = value;
  historyByLead[leadAgentId] = next;
  return { ...state, historyByLead };
}

export function toggleOtherLeadsOpen(state: ActivityPanelState): ActivityPanelState {
  return { ...state, otherLeadsOpen: !state.otherLeadsOpen };
}

export function toggleExpandedOtherLead(
  state: ActivityPanelState,
  leadAgentId: string,
): ActivityPanelState {
  return { ...state, expandedOtherLeads: toggleStringValue(state.expandedOtherLeads, leadAgentId) };
}

export function toggleHistoryOpen(
  state: ActivityPanelState,
  leadAgentId: string,
): ActivityPanelState {
  return withLeadHistory(state, leadAgentId, (current) => ({
    ...current,
    historyOpen: !current.historyOpen,
  }));
}

export function toggleHistoryTicket(
  state: ActivityPanelState,
  leadAgentId: string,
  ticketRef: string,
): ActivityPanelState {
  return withLeadHistory(state, leadAgentId, (current) => ({
    ...current,
    expandedHistoryTickets: toggleStringValue(current.expandedHistoryTickets, ticketRef),
  }));
}

export function getLeadHistoryState(
  state: ActivityPanelState,
  leadAgentId: string | null,
): LeadHistoryState {
  if (leadAgentId === null) return { historyOpen: false, expandedHistoryTickets: [] };
  return state.historyByLead[leadAgentId] ?? { historyOpen: false, expandedHistoryTickets: [] };
}
