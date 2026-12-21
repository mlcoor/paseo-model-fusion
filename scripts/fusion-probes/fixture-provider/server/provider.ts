import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { randomUUID } from "node:crypto";

type Recorder = (event: Record<string, unknown>) => void;

interface SessionState {
  sessionId: string;
  cwd: string;
  activeTurnId: string | null;
  queue: string[];
  timers: Set<ReturnType<typeof setTimeout>>;
}

function promptText(input: ProviderInput): string {
  if (input.type !== "session.prompt") return "";
  if (input.prompt.input.type !== "message") return "";
  return input.prompt.input.content
    .filter((part) => part.type === "text")
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

function holdMs(text: string): number {
  const match = /hold=(\d+)/.exec(text);
  return match === null ? 0 : Number(match[1]);
}

function marker(text: string): string {
  const match = /marker=([A-Za-z0-9_-]+)/.exec(text);
  return match === null ? "none" : match[1];
}

export function createProbeProvider(record: Recorder): ProviderRegistration {
  return {
    id: "fusionprobe",
    label: "Fusion probe",
    description: "Deterministic provider used by P0 isolation probes.",
    status: async () => ({ available: true }),
    connect: async () => createConnection(record),
  };
}

function createConnection(record: Recorder): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, SessionState>();
  const capabilities = ["prompt.message", "prompt.steer", "session.revert.conversation"];

  const emit = (event: ProviderEvent): void => {
    for (const listener of listeners) listener(event);
  };

  const clearTimers = (session: SessionState): void => {
    for (const timer of session.timers) clearTimeout(timer);
    session.timers.clear();
  };

  const later = (session: SessionState, delay: number, run: () => void): void => {
    const timer = setTimeout(() => {
      session.timers.delete(timer);
      run();
    }, delay);
    session.timers.add(timer);
  };

  const finishTurn = (session: SessionState, turnId: string, text: string): void => {
    emit({
      type: "timeline.item",
      sessionId: session.sessionId,
      item: {
        id: `assistant-${turnId}`,
        type: "assistant_message",
        text,
      },
    });
    emit({ type: "session.turn", sessionId: session.sessionId, turnId, state: "completed" });
    record({ kind: "provider.turn.completed", sessionId: session.sessionId, turnId });
    session.activeTurnId = null;
    if (session.queue.length === 0) return;
    const queued = session.queue.shift();
    if (queued === undefined) return;
    startTurn(session, queued, "queued");
  };

  const startTurn = (session: SessionState, text: string, origin: string): void => {
    const turnId = randomUUID();
    session.activeTurnId = turnId;
    emit({
      type: "session.prompt_result",
      sessionId: session.sessionId,
      clientMessageId: `probe-${turnId}`,
      result: { type: "turn", turnId },
    });
    emit({ type: "session.turn", sessionId: session.sessionId, turnId, state: "started" });
    emit({
      type: "timeline.item",
      sessionId: session.sessionId,
      item: {
        id: `user-${turnId}`,
        type: "user_message",
        text,
      },
    });
    record({
      kind: "provider.turn.started",
      sessionId: session.sessionId,
      turnId,
      origin,
      text,
    });
    const hold = holdMs(text);
    const stepAt = Math.min(300, Math.floor(hold / 3));
    later(session, stepAt, () => {
      emit({
        type: "timeline.item",
        sessionId: session.sessionId,
        item: {
          id: `tool-${turnId}`,
          type: "tool_call",
          callId: `call-${turnId}`,
          name: "probe_read",
          detail: { type: "shell", command: "probe-read", output: "ok", exitCode: 0 },
          status: "completed",
          error: null,
        },
      });
    });
    later(session, hold, () => {
      finishTurn(session, turnId, `done:${marker(text)}`);
    });
  };

  const handlePrompt = (input: Extract<ProviderInput, { type: "session.prompt" }>): void => {
    const session = sessions.get(input.sessionId);
    if (session === undefined) return;
    const text = promptText(input);
    const delivery = input.prompt.delivery;
    record({
      kind: "provider.prompt",
      sessionId: session.sessionId,
      delivery,
      activeTurnId: session.activeTurnId,
      text,
    });
    if (session.activeTurnId !== null && delivery === "steer") {
      emit({
        type: "session.prompt_result",
        sessionId: session.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: { type: "steer", turnId: session.activeTurnId },
      });
      emit({
        type: "timeline.item",
        sessionId: session.sessionId,
        item: {
          id: `steer-${input.prompt.clientMessageId}`,
          type: "user_message",
          text,
        },
      });
      return;
    }
    if (session.activeTurnId !== null) {
      session.queue.push(text);
      record({ kind: "provider.prompt.queued", sessionId: session.sessionId, text });
      return;
    }
    startTurn(session, text, delivery);
  };

  return {
    version: 1,
    capabilities,
    send: async (input) => {
      if (input.type === "catalog") {
        emit({
          type: "catalog",
          requestId: input.requestId,
          catalog: {
            models: [{ id: "probe-model", label: "Probe model", isDefault: true }],
            modes: [{ id: "default", label: "Default", permissionTier: "safe" }],
            defaultModel: "probe-model",
            defaultMode: "default",
          },
        });
        return;
      }
      if (input.type === "session.open") {
        sessions.set(input.sessionId, {
          sessionId: input.sessionId,
          cwd: input.config.cwd,
          activeTurnId: null,
          queue: [],
          timers: new Set(),
        });
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities,
          restoration: "core",
          cwd: input.config.cwd,
          title: "Probe session",
        });
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        record({ kind: "provider.session.opened", sessionId: input.sessionId, cwd: input.config.cwd });
        return;
      }
      if (input.type === "session.prompt") {
        handlePrompt(input);
        return;
      }
      if (input.type === "session.interrupt") {
        const session = sessions.get(input.sessionId);
        if (session !== undefined && session.activeTurnId !== null) {
          const turnId = session.activeTurnId;
          clearTimers(session);
          session.activeTurnId = null;
          emit({ type: "session.turn", sessionId: session.sessionId, turnId, state: "canceled" });
        }
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      if (input.type === "session.revert") {
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      if (input.type === "session.close") {
        const session = sessions.get(input.sessionId);
        if (session !== undefined) clearTimers(session);
        sessions.delete(input.sessionId);
        emit({ type: "session.closed", sessionId: input.sessionId });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      if (input.type === "sessions") {
        emit({ type: "sessions", requestId: input.requestId, sessions: [] });
        return;
      }
      if ("requestId" in input) {
        emit({ type: "request.completed", requestId: input.requestId });
      }
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => {
      for (const session of sessions.values()) clearTimers(session);
      sessions.clear();
      listeners.clear();
    },
  };
}
