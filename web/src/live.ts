// Live data: one SSE stream per run view (run snapshots + agent events), and a light poll
// for the session list. Mirrors the buildkit's live.js behaviour: reconnect with backoff,
// pause polling while the tab is hidden, and say how fresh the data is.

import { useEffect, useReducer, useRef, useState } from "react";
import { api, type AgentEvent, type RunView, type Overview } from "./api";

export interface ToolCall { id: string; name: string; input: string; status: "running" | "done" | "error" | "awaiting"; result?: string; at: number }
export interface AgentFeed {
  id: string;
  modelCalls: number;
  inTokens: number;
  outTokens: number;
  thinking: boolean;
  done: boolean;
  thought: string;
  thoughtStale: boolean;
  replyTail: string;
  finalMessage: string;
  finalError: string;
  tools: ToolCall[];
  approvals: ToolCall[];
  lastAt: number;
}

type Feeds = Record<string, AgentFeed>;

function emptyFeed(id: string): AgentFeed {
  return {
    id,
    modelCalls: 0,
    inTokens: 0,
    outTokens: 0,
    thinking: false,
    done: false,
    thought: "",
    thoughtStale: false,
    replyTail: "",
    finalMessage: "",
    finalError: "",
    tools: [],
    approvals: [],
    lastAt: 0,
  };
}

/** Format a structured agent handler reply (PlanReply, CodeReply, ReviewReply, etc.) into a concise final message. */
function formatHandlerOutput(output: Record<string, unknown> | undefined): string {
  if (!output) return "";

  const review = output.review as { verdict?: string; summary?: string; comments?: { file?: string; comment?: string }[] } | undefined;
  if (review && typeof review.summary === "string") {
    const verdict = review.verdict === "approve" ? "**Approved**" : "**Changes requested**";
    const comments = Array.isArray(review.comments) && review.comments.length > 0
      ? "\n\n" + review.comments.slice(0, 4).map((c) => `- \`${c.file ?? "file"}\`: ${c.comment ?? ""}`).join("\n")
      : "";
    return `${verdict} — ${review.summary}${comments}`;
  }

  const plan = output.plan as { summary?: string; subtasks?: { title?: string }[] } | undefined;
  if (plan && typeof plan.summary === "string") {
    const tasks = Array.isArray(plan.subtasks) && plan.subtasks.length > 0
      ? "\n\n" + plan.subtasks.map((s) => `- ${s.title ?? ""}`).join("\n")
      : "";
    return `${plan.summary}${tasks}`;
  }

  const clarification = output.clarification as { questions?: string[] } | undefined;
  if (clarification && Array.isArray(clarification.questions)) {
    if (clarification.questions.length === 0) {
      return "No clarifying questions — issue is clear enough to plan.";
    }
    return "**Clarifying questions:**\n\n" + clarification.questions.map((q, i) => `${i + 1}. ${q}`).join("\n");
  }

  const triage = output.triage as { kind?: string; reason?: string } | undefined;
  if (triage && typeof triage.reason === "string") {
    const label = triage.kind === "scope_change" ? "**Scope change**" : "**Feedback**";
    return `${label} — ${triage.reason}`;
  }

  const diagnosis = output.diagnosis as { root_cause?: string; fix_plan?: string } | undefined;
  if (diagnosis && typeof diagnosis.root_cause === "string") {
    return `**Root cause:** ${diagnosis.root_cause}${diagnosis.fix_plan ? `\n\n**Fix plan:** ${diagnosis.fix_plan}` : ""}`;
  }

  if (typeof output.summary === "string" && output.summary.trim()) {
    const tests = typeof output.tests_passed === "boolean"
      ? `\n\n${output.tests_passed ? "✓ Tests passed on branch." : "⚠ Tests did not pass on last check."}`
      : "";
    return `${output.summary}${tests}`;
  }

  if (typeof output.text === "string" && output.text.trim()) {
    return output.text;
  }
  return "";
}

// A tool's result arrives as JSON: a string as itself, anything else as compact JSON.
function describeOutput(output: unknown): string {
  if (output === undefined || output === null) return "";
  return typeof output === "string" ? output : JSON.stringify(output);
}

function describeInput(input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  const path = input.path ?? input.pattern ?? input.command;
  if (typeof path === "string") return path;
  const first = Object.values(input)[0];
  return typeof first === "string" ? first.slice(0, 80) : "";
}

function reduceFeeds(feeds: Feeds, event: AgentEvent | "reset"): Feeds {
  if (event === "reset") return {};
  const feed = { ...(feeds[event.agent_workflow_id] ?? emptyFeed(event.agent_workflow_id)) };
  feed.lastAt = event.timestamp;
  const id = event.tool_id ?? "";
  switch (event.type) {
    case "message_handler_start":
      feed.done = false;
      feed.finalMessage = "";
      feed.finalError = "";
      break;
    case "message_handler_end": {
      feed.thinking = false;
      feed.done = true;
      const formatted = formatHandlerOutput(event.output);
      feed.finalMessage = formatted || feed.replyTail || feed.finalMessage;
      break;
    }
    case "message_handler_error":
      feed.thinking = false;
      feed.done = true;
      feed.finalError = event.message ?? "Agent turn failed";
      break;
    case "model_interaction_started":
      feed.thinking = true;
      feed.done = false;
      feed.thoughtStale = true;
      feed.replyTail = "";
      break;
    case "model_interaction_ended":
      feed.thinking = false;
      feed.modelCalls += 1;
      feed.inTokens += event.usage?.input_tokens ?? 0;
      feed.outTokens += event.usage?.output_tokens ?? 0;
      break;
    case "thought_summary": {
      const chunk = event.delta?.content_delta ?? event.delta?.content ?? "";
      if (chunk) {
        const base = feed.thoughtStale ? "" : feed.thought;
        feed.thoughtStale = false;
        feed.thought = (base + chunk).slice(-6000);
      }
      break;
    }
    case "reply_delta":
      feed.replyTail = (feed.replyTail + (event.text ?? "")).slice(-1200);
      break;
    case "tool_requested":
      // Pydantic AI returns structured output through a tool named final_result; it isn't agent work.
      if (event.tool_name === "final_result") break;
      if (!feed.tools.some((t) => t.id === id)) {
        feed.tools = [...feed.tools, { id, name: event.tool_name ?? "tool", input: describeInput(event.tool_input), status: "running" as const, at: event.timestamp }].slice(-40);
      }
      break;
    case "tool_approval_requested":
      feed.approvals = [...feed.approvals.filter((a) => a.id !== id),
        { id, name: event.tool_name ?? "tool", input: describeInput(event.tool_input), status: "awaiting", at: event.timestamp }];
      feed.tools = feed.tools.map((t) => (t.id === id ? { ...t, status: "awaiting" } : t));
      break;
    case "tool_approval_resolved":
      feed.approvals = feed.approvals.filter((a) => a.id !== id);
      feed.tools = feed.tools.map((t) => (t.id === id && t.status === "awaiting" ? { ...t, status: "running" } : t));
      break;
    case "tool_end":
      feed.tools = feed.tools.map((t) => (t.id === id ? { ...t, status: "done", result: describeOutput(event.tool_output).slice(0, 160) } : t));
      break;
    case "tool_error":
      feed.tools = feed.tools.map((t) => (t.id === id ? { ...t, status: "error", result: event.message ?? "" } : t));
      break;
  }
  return { ...feeds, [event.agent_workflow_id]: feed };
}

export type Freshness = "idle" | "live" | "stale";

export function useRunStream(runId: string | null) {
  const [view, setView] = useState<RunView | null>(null);
  const [feeds, dispatch] = useReducer(reduceFeeds, {});
  const [freshness, setFreshness] = useState<Freshness>("idle");
  const lastMessage = useRef(0);

  useEffect(() => {
    setView(null);
    dispatch("reset");
    if (!runId) return;
    let source: EventSource | null = null;
    let retry = 0;
    let closed = false;
    let timer: number | undefined;

    const open = () => {
      source = new EventSource(`/api/runs/${runId}/stream`);
      source.addEventListener("run", (e) => {
        retry = 0;
        lastMessage.current = Date.now();
        setFreshness("live");
        setView(JSON.parse((e as MessageEvent).data));
      });
      source.addEventListener("agent", (e) => {
        lastMessage.current = Date.now();
        dispatch(JSON.parse((e as MessageEvent).data));
      });
      source.onerror = () => {
        setFreshness("stale");
        source?.close();
        if (!closed) timer = window.setTimeout(open, Math.min(8000, 500 * 2 ** retry++));
      };
    };
    // A run's agent events replay from offset 0 on reconnect, so start the feeds afresh.
    const reopen = () => { dispatch("reset"); open(); };
    reopen();
    return () => { closed = true; source?.close(); window.clearTimeout(timer); };
  }, [runId]);

  return { view, feeds, freshness };
}

export function usePoll<T>(path: string, intervalMs: number, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const run = async () => {
      if (document.visibilityState === "visible") {
        try {
          const result = await api<T>(path);
          if (!cancelled) setData(result);
        } catch { /* keep the last good data; the next poll retries */ }
      }
      if (!cancelled) timer = window.setTimeout(run, intervalMs);
    };
    run();
    return () => { cancelled = true; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, intervalMs, tick, ...deps]);
  return { data, refresh: () => setTick((t) => t + 1) };
}

export type { Overview };

export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now() / 1000), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  return now;
}
