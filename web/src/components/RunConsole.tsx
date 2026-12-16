// Live run workbench: full-width detail header + interactive pipeline graph, elevated
// human-in-the-loop gate card when parked on GitHub, then an asymmetric split with
// Agents & Execution Timeline on the left and tabbed live inspectors on the right.

import { useEffect, useMemo, useState } from "react";
import {
  agentKitLink,
  ago,
  api,
  explainFailure,
  money,
  temporalLink,
  type Config,
  type Feedback,
  type Overview,
  type Retry,
  type RunState,
  type RunView,
  type Step,
} from "../api";
import type { AgentFeed } from "../live";
import { useNow } from "../live";
import { StepList } from "../kit/StepList";
import { CodePanel } from "./CodePanel";
import { PipelineFlow, hiddenUntilUsed } from "./PipelineFlow";
import { Markdown } from "./Markdown";
import { GitHubPanel, StorefrontPanel } from "./Panels";
import { VersionsPanel } from "./VersionsPanel";

const RUN_STATUS_LABEL: Record<string, string> = {
  running: "Running",
  waiting: "Awaiting GitHub",
  completed: "Completed",
  rolled_back: "Rolled Back",
  failed: "Failed",
  cancelled: "Stopped",
  stopped: "Stopped Before Production",
};
const DONE_LABEL: Record<string, string> = {
  issue: "Shipped to Production",
  dependency: "Ready to Merge",
  review: "Reviewed",
};
const RUN_STATUS_PILL: Record<string, string> = {
  running: "running",
  waiting: "awaiting",
  completed: "completed",
  rolled_back: "retrying",
  failed: "failed",
  cancelled: "idle",
  stopped: "idle",
};

const PROVIDER_NAME: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
};
const PROVIDER_SHORT: Record<string, string> = {
  anthropic: "ANTHROPIC",
  openai: "OPENAI",
  google: "GOOGLE",
};

function clock(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// Model Activity Retry Policy (agents/runtime.py): 2 s initial, 2x backoff, max 30 s.
const backoff = (failed: number) => Array.from({ length: failed }, (_, i) => Math.min(2 * 2 ** i, 30));

function retryingSteps(view: RunView): Map<string, Retry> {
  const result = new Map<string, Retry>();
  const byAgent = new Map(view.run.agents.map((a) => [a.workflow_id, a]));
  for (const retry of view.retries) {
    const lane = byAgent.get(retry.workflow_id)?.lane;
    if (lane) {
      result.set(`code:${lane}`, retry);
    } else {
      for (const s of view.run.steps) if (s.status === "active") result.set(s.key, retry);
    }
  }
  return result;
}

type InspectorTab = "code" | "talk" | "steps" | "store" | "github" | "versions";

export function RunConsole({
  view,
  feeds,
  config,
  session,
  onError,
  onStop,
}: {
  view: RunView;
  feeds: Record<string, AgentFeed>;
  config: Config;
  session: Overview;
  onError: (m: string) => void;
  onStop: () => void;
}) {
  const { run } = view;
  const now = useNow();
  const retries = useMemo(() => retryingSteps(view), [view]);
  const active =
    run.steps.find((s) => s.status === "waiting") ??
    [...run.steps].reverse().find((s) => s.status === "active" && !s.lane) ??
    [...run.steps].reverse().find((s) => s.status !== "pending" && s.status !== "skipped" && !s.lane) ??
    null;
  const [selected, setSelected] = useState<string | null>(null);
  const focus = selected ?? active?.key ?? null;
  const [side, setSide] = useState<InspectorTab>("code");

  const said = run.conversation.length;
  useEffect(() => {
    if (said > 0) setSide("talk");
  }, [said]);

  const orderedSteps = run.steps.flatMap((s) =>
    s.lane ? [] : s.key === "build" ? [s, ...run.steps.filter((l) => l.lane)] : [s],
  );
  const timeline = orderedSteps
    .filter((s) => !hiddenUntilUsed(s))
    .map((s) => toTimelineStep(s, retries.get(s.key), now, view.closed));

  const noWorker = view.workers.length === 0 && !view.closed;
  const budgetShare = Math.min(1, run.usage.cost_usd / Math.max(0.01, run.budget_usd));
  const pillCls =
    view.retries.length > 0 && run.status === "running"
      ? "retrying"
      : RUN_STATUS_PILL[run.status] ?? "running";
  const pillLabel =
    view.retries.length > 0 && run.status === "running"
      ? "Retrying"
      : run.status === "completed"
        ? DONE_LABEL[run.kind]
        : RUN_STATUS_LABEL[run.status];

  return (
    <div className="run-console">
      {/* Top Run Panel: Detail Header + Retry Banners + Pipeline Graph */}
      <section className="panel">
        <div className="detail-header">
          <div className="detail-main">
            <div className="detail-badges">
              <span className={`status-pill ${pillCls}`}>{pillLabel}</span>
              {run.version && (
                <span className="meta-chip" title="Worker Deployment Version this run is pinned to">
                  pipeline: {run.version}
                </span>
              )}
              <span className="meta-chip">kind: {run.kind}</span>
            </div>
            <h2 className="detail-title">{run.title}</h2>
            <div className="meta-row">
              <span className="meta-chip">workflow: {view.workflow_id}</span>
              <GitHubLinks run={run} repo={config.repo} />
            </div>
          </div>

          <div className="detail-right">
            <div className="meter-strip">
              <div
                className="meter-box"
                title="Estimated from token counts with the genai-prices database; not a provider bill"
              >
                <span className="meter-k">Est. Model Cost</span>
                <span className="meter-v">
                  {money(run.usage.cost_usd)} <span className="muted-inline">/ {money(run.budget_usd)}</span>
                </span>
                <span className="meter-bar">
                  <span
                    style={{ width: `${budgetShare * 100}%` }}
                    className={budgetShare >= 1 ? "warn" : "active"}
                  />
                </span>
              </div>
              <div className="meter-box">
                <span className="meter-k">Tokens · Calls</span>
                <span className="meter-v">
                  {(run.usage.input_tokens + run.usage.output_tokens).toLocaleString()}
                </span>
                <span className="meter-sub">{run.usage.requests} model calls</span>
              </div>
            </div>

            <div className="detail-actions">
              <a
                className="btn-outline"
                href={temporalLink(config.temporal_ui, view.workflow_id, view.temporal_run_id)}
                target="_blank"
                rel="noreferrer"
              >
                Open in Temporal UI ↗
              </a>
              {!view.closed && (
                <button
                  type="button"
                  className="btn-reject small"
                  title="Cancel this run; its issue or PR stays on GitHub"
                  onClick={onStop}
                >
                  Stop Run
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Live Resilience / Retry / Outage Banners */}
        {noWorker && (
          <div className="retry-card" role="status">
            <div className="retry-head">
              <span className="status-pill retrying">WORKERS OFFLINE</span>
              <span>No Worker is polling this session&apos;s Task Queue</span>
            </div>
            <div className="retry-detail">
              The Workflow is paused, not lost. Temporal preserves every completed model &amp; tool call and resumes
              immediately when a Worker comes back.
            </div>
          </div>
        )}

        {Object.entries(view.outages).map(([provider, until]) => (
          <div key={provider} className="retry-card" role="status">
            <div className="retry-head">
              <span className={`provider-badge ${provider}`}>{PROVIDER_SHORT[provider] ?? provider}</span>
              <span>Provider outage injected (503) · auto-clears in {clock(until - now)}</span>
            </div>
            <div className="retry-detail">
              Agents targeting {PROVIDER_NAME[provider] ?? provider} retry with Temporal exponential backoff; agents on
              other model families continue uninterrupted.
            </div>
          </div>
        ))}

        {view.canary_fault && (
          <div className="retry-card" role="status">
            <div className="retry-head">
              <span className="status-pill failed">CANARY FAULT ARMED</span>
              <span>Canary assets returning 503 for {clock(view.canary_fault.until - now)}</span>
            </div>
            <div className="retry-detail">
              The pipeline&apos;s next durable canary check will detect the failure, stop canary traffic, open a revert
              PR, and reopen the issue.
            </div>
          </div>
        )}

        {/* Full-Width Interactive Pipeline Flow Diagram */}
        <PipelineFlow
          run={run}
          selected={focus}
          onSelect={(k) => setSelected(k === selected ? null : k)}
          retries={retries}
          faulty={view.canary_fault ? new Set(["canary"]) : undefined}
          closed={view.closed}
          now={now}
          temporalUi={config.temporal_ui}
          agentRunIds={view.agent_run_ids}
        />
      </section>

      {/* Elevated Hero Human-in-the-Loop Gate Card (when parked waiting on GitHub) */}
      {run.gate && <GateCard view={view} now={now} />}

      {/* Asymmetric Split: Diagnosis + Agents (Left) | Sticky Tabbed Inspectors (Right) */}
      <div className="console-split">
        <div className="panel-stack">
          {run.diagnosis && <DiagnosisCard run={run} />}

          <section className="panel">
            <AgentsPanel
              view={view}
              feeds={feeds}
              focus={focus}
              config={config}
              onError={onError}
            />
          </section>
        </div>

        <section className="panel inspector-panel">
          <div className="tab-strip" role="tablist" aria-label="Run inspectors">
            {(
              [
                ["code", "Workflow Code"],
                ["talk", `Conversation${said ? ` (${said})` : ""}`],
                ["steps", `Steps (${timeline.length})`],
                ["store", "Storefront"],
                ["github", "GitHub"],
                ["versions", "Versions"],
              ] as [InspectorTab, string][]
            ).map(([tab, label]) => (
              <button
                key={tab}
                type="button"
                role="tab"
                className={side === tab ? "active" : ""}
                aria-selected={side === tab}
                onClick={() => setSide(tab)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="inspector-body">
            {side === "code" && (
              <CodePanel
                kind={run.kind}
                activeStep={focus}
                status={
                  !view.closed && retries.has(focus ?? "")
                    ? "retrying"
                    : (run.steps.find((s) => s.key === focus)?.status ?? "completed")
                }
              />
            )}
            {side === "talk" && <ConversationPanel view={view} />}
            {side === "steps" && <StepList steps={timeline} />}
            {side === "store" && (
              <StorefrontPanel
                environments={view.environments}
                apps={view.apps}
                prodStorefrontUrl={session.prod_storefront_url}
                canaryFault={view.canary_fault}
                tall
              />
            )}
            {side === "github" && <GitHubPanel view={view} repo={config.repo} />}
            {side === "versions" && <VersionsPanel session={session} onError={onError} />}
          </div>
        </section>
      </div>
    </div>
  );
}

// -- GitHub chips -------------------------------------------------------------------------

const CHECK_LABEL: Record<string, string> = {
  pending: "Check pending",
  success: "Check passed",
  failure: "Changes requested",
  error: "Check errored",
};
const CHECK_PILL: Record<string, string> = {
  pending: "running",
  success: "completed",
  failure: "retrying",
  error: "failed",
};

function GitHubLinks({ run, repo }: { run: RunState; repo: string }) {
  const num = (url: string) => url.split("/").pop();
  return (
    <>
      {run.kind === "issue" &&
        (run.issue_url ? (
          <a className="meta-chip link-chip" href={run.issue_url} target="_blank" rel="noreferrer">
            Issue #{num(run.issue_url)} ↗
          </a>
        ) : (
          <span className="meta-chip">Opening issue…</span>
        ))}
      {run.pr_url && (
        <a className="meta-chip link-chip" href={run.pr_url} target="_blank" rel="noreferrer">
          PR #{num(run.pr_url)} ↗
        </a>
      )}
      {run.check && (
        <a
          className={`status-pill ${CHECK_PILL[run.check]}`}
          href={run.pr_url ? `${run.pr_url}/checks` : undefined}
          target="_blank"
          rel="noreferrer"
          title={run.check_description}
        >
          {CHECK_LABEL[run.check]}
        </a>
      )}
      {run.revert_pr_url && (
        <a className="meta-chip warn-chip" href={run.revert_pr_url} target="_blank" rel="noreferrer">
          Revert PR #{num(run.revert_pr_url)} ↗
        </a>
      )}
      {run.kind === "issue" && run.plan && (
        <a
          className="meta-chip link-chip"
          href={`https://github.com/${repo}/branches/all?query=${encodeURIComponent(run.run_id)}`}
          target="_blank"
          rel="noreferrer"
        >
          Agent Branches ↗
        </a>
      )}
    </>
  );
}

// -- Diagnosis Card -----------------------------------------------------------------------

function DiagnosisCard({ run }: { run: RunState }) {
  const d = run.diagnosis!;
  return (
    <section className="panel diagnosis-panel">
      <div className="step-head" style={{ marginBottom: "0.75rem" }}>
        <h3 className="section-label" style={{ margin: 0, color: "var(--cyan)" }}>
          Upgrade Failure Diagnosis
        </h3>
        <span className="status-pill completed">ROOT CAUSE IDENTIFIED</span>
      </div>
      <div className="approval-grid">
        <div className="approval-kv">
          <div className="approval-k">What Changed</div>
          <div className="approval-v plain">{d.what_changed}</div>
        </div>
        <div className="approval-kv">
          <div className="approval-k">What Broke</div>
          <div className="approval-v plain">{d.what_broke}</div>
        </div>
        <div className="approval-kv">
          <div className="approval-k">Root Cause</div>
          <div className="approval-v plain">{d.root_cause}</div>
        </div>
        <div className="approval-kv">
          <div className="approval-k">Fix Plan</div>
          <div className="approval-v plain">{d.fix_plan}</div>
        </div>
      </div>
    </section>
  );
}

// -- Elevated Human-in-the-Loop Gate Card (ApprovalCard aesthetic) ------------------------

const WHERE: Record<string, string> = { merge: "PR", conversation: "PR" };

function GateCard({ view, now }: { view: RunView; now: number }) {
  const gate = view.run.gate!;
  const waited = now - gate.waiting_since;
  const num = gate.github_url?.split("/").pop();
  const where = gate.github_url ? `${WHERE[gate.key] ?? "Issue"} #${num}` : "GitHub";
  const conversational = gate.key !== "production" && gate.key !== "budget";

  return (
    <section className="approval-card" aria-label="Human decision gate on GitHub">
      <div className="step-head">
        <div className="step-title-group">
          <span className="llm-badge">HUMAN GATE · GITHUB SIGNAL</span>
          <span className="step-name">{gate.question}</span>
        </div>
        <span className="status-pill awaiting">WAITING · {ago(waited)}</span>
      </div>

      <div className="approval-grid">
        <div className="approval-kv">
          <div className="approval-k">Respond On</div>
          <div className="approval-v">{where}</div>
        </div>
        <div className="approval-kv">
          <div className="approval-k">Accepted Commands</div>
          <div className="approval-v mono-val">
            {gate.commands.length > 0 ? gate.commands.join(" · ") : "Any comment"}
            {gate.commands.length > 0 && conversational ? " · or comment" : ""}
          </div>
        </div>
        <div className="approval-kv">
          <div className="approval-k">Compute While Parked</div>
          <div className="approval-v">$0 · Durable Wait (Webhook Signal)</div>
        </div>
      </div>

      {gate.closes_at && gate.key === "merge" && (
        <ReviewWindow closesAt={gate.closes_at} opened={gate.waiting_since} now={now} />
      )}

      {gate.key === "clarify" && gate.questions.length > 0 && (
        <div className="gate-box">
          <div className="approval-k" style={{ marginBottom: "0.4rem" }}>
            Planner Questions
          </div>
          <ol className="gate-questions">
            {gate.questions.map((q) => (
              <li key={q}>{q}</li>
            ))}
          </ol>
        </div>
      )}

      {gate.context && <p className="step-summary">{gate.context}</p>}

      {gate.key === "plan" && view.run.plan && (
        <div className="gate-box">
          <div className="approval-k" style={{ marginBottom: "0.4rem" }}>
            Acceptance Criteria &amp; Parallel Subtasks
          </div>
          <ul className="criteria-list">
            {view.run.plan.acceptance_criteria.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
          <div className="subtask-grid">
            {view.run.plan.subtasks.map((s) => (
              <div key={s.id} className="approval-kv">
                <div className="approval-k">{s.id}</div>
                <div className="approval-v">{s.title}</div>
                {s.files.length > 0 && <div className="muted-line mono">{s.files.join(", ")}</div>}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="approval-actions">
        {gate.github_url && (
          <a className="btn-approve" href={gate.github_url} target="_blank" rel="noreferrer">
            Reply on {where} ↗
          </a>
        )}
        {gate.key === "production" && view.environments.staging_sha && (
          <a className="btn-outline" href={`${view.apps}/staging/`} target="_blank" rel="noreferrer">
            Inspect Staging Storefront ↗
          </a>
        )}
      </div>
    </section>
  );
}

function ReviewWindow({ closesAt, opened, now }: { closesAt: number; opened: number; now: number }) {
  const left = Math.max(0, closesAt - now);
  const share = Math.min(1, (now - opened) / Math.max(1, closesAt - opened));
  return (
    <div className="review-window-box">
      <div className="step-head">
        <span className="step-summary">
          Auto-merging in <strong className="mono">{clock(left)}</strong> unless someone comments on the PR.
        </span>
      </div>
      <span className="meter-bar">
        <span style={{ width: `${share * 100}%` }} className="warn" />
      </span>
    </div>
  );
}

// -- Agents at Work (StepCard aesthetic with live Model Thinking) -------------------------

const ROLE_NAME: Record<string, string> = {
  planner: "Planner",
  "reviewer-quality": "Code Reviewer",
  "reviewer-security": "Security Reviewer",
  "coder-integration": "Integration Coder",
  "coder-staging": "Staging Coder",
};

function AgentsPanel({
  view,
  feeds,
  focus,
  config,
  onError,
}: {
  view: RunView;
  feeds: Record<string, AgentFeed>;
  focus: string | null;
  config: Config;
  onError: (m: string) => void;
}) {
  const agents = view.run.agents;
  const focused = focus?.startsWith("code:") ? agents.filter((a) => a.lane === focus.slice(5)) : [];
  const live = agents.filter(
    (a) =>
      feeds[a.workflow_id]?.thinking ||
      (feeds[a.workflow_id]?.tools ?? []).some((t) => t.status === "running"),
  );
  // Newest / active agents first, just like agent-across-clouds execution trace
  const ordered = [...new Set([...focused, ...live, ...[...agents].reverse()])];

  return (
    <div className="agents-section">
      <div className="step-head" style={{ marginBottom: "0.85rem" }}>
        <h3 className="section-label" style={{ margin: 0 }}>
          Agent Workflows (newest / active first)
        </h3>
        <span className="meta-chip">{agents.length} child workflow{agents.length === 1 ? "" : "s"}</span>
      </div>

      {ordered.length === 0 ? (
        <div className="empty-state">
          Waiting for the pipeline to start its first durable agent Child Workflow…
        </div>
      ) : (
        <div className="steps-list">
          {ordered.map((a) => (
            <AgentCard
              key={a.workflow_id}
              agentId={a.workflow_id}
              role={a.role}
              model={a.model}
              feed={feeds[a.workflow_id]}
              retry={view.retries.find((r) => r.workflow_id === a.workflow_id)}
              faults={view.faults[a.workflow_id] ?? []}
              closed={view.closed}
              onError={onError}
              outage={view.outages[a.model.split(":")[0] as keyof typeof view.outages] !== undefined}
              kitUrl={agentKitLink(a.workflow_id)}
              temporalUrl={temporalLink(config.temporal_ui, a.workflow_id, view.agent_run_ids[a.workflow_id])}
              queued={
                a.lane
                  ? view.run.conversation.filter((f) => f.kind === "steer" && f.status !== "addressed")
                  : []
              }
            />
          ))}
        </div>
      )}
    </div>
  );
}

function AgentCard({
  agentId,
  role,
  model,
  feed,
  retry,
  faults,
  closed,
  onError,
  queued,
  outage,
  kitUrl,
  temporalUrl,
}: {
  agentId: string;
  role: string;
  model: string;
  feed?: AgentFeed;
  retry?: Retry;
  faults: string[];
  closed: boolean;
  onError: (m: string) => void;
  queued: Feedback[];
  outage: boolean;
  kitUrl: string;
  temporalUrl: string;
}) {
  const [provider, ...modelParts] = model.split(":");
  const modelName = modelParts.join(":") || model;
  const name = ROLE_NAME[role] ?? (role.startsWith("coder-") ? `Coder · ${role.slice(6)}` : role);
  const isWorking = !closed && Boolean(feed?.thinking || feed?.tools.some((t) => t.status === "running"));
  const pillCls = retry && !closed ? "retrying" : isWorking ? "running" : "completed";
  const pillText =
    retry && !closed
      ? `retrying · attempt ${retry.attempt}`
      : isWorking
        ? "running"
        : feed?.done || closed
          ? "done"
          : "idle";

  const injectRateLimit = () =>
    api("/api/faults", { json: { kind: "model_rate_limit", workflow_id: agentId, attempts: 2 } }).catch((e) =>
      onError(e.message),
    );

  const thinkingText = feed?.thought || (feed?.thinking ? feed.replyTail : "");
  const finalMessage = feed?.finalMessage || "";
  const finalError = feed?.finalError || "";

  return (
    <article className={`step-card provider-${provider}`}>
      <div className="step-head">
        <div className="step-title-group">
          <span className={`provider-badge ${provider}`}>{PROVIDER_SHORT[provider] ?? provider}</span>
          <span className="llm-badge">{modelName}</span>
          <span className="step-name">{name}</span>
        </div>
        <span className={`status-pill ${pillCls}`}>{pillText}</span>
      </div>

      {faults.length > 0 && (
        <div className="retry-card compact-retry">
          <div className="retry-head">
            <span>Armed fault: {faults.join(", ").replace(/_/g, " ")}</span>
          </div>
        </div>
      )}

      {retry && !closed && (
        <div className="retry-card compact-retry">
          <div className="retry-head">
            <span>
              Attempt {retry.attempt}: {explainFailure(retry.last_failure)}
            </span>
          </div>
          {outage && (
            <div className="retry-detail">
              Backoff waits: {backoff(Math.max(0, retry.attempt - 1)).map((w) => `${w}s`).join(" · ") || "initial"}
              {retry.next_attempt_in !== null && ` · next in ${Math.max(0, Math.ceil(retry.next_attempt_in))}s`} ·
              Failed attempts spend zero tokens.
            </div>
          )}
        </div>
      )}

      {isWorking ? (
        (thinkingText || feed?.thinking) && (
          <div className="thinking-box streaming">
            <div className="thinking-label">Live Thinking</div>
            <div className="thinking-text">
              {thinkingText ? <Markdown text={thinkingText} /> : "Reasoning…"}
            </div>
          </div>
        )
      ) : finalError ? (
        <div className="output-box is-error">
          <div className="output-label">Agent Error</div>
          <div className="output-text">{finalError}</div>
        </div>
      ) : finalMessage ? (
        <>
          <div className="output-box">
            <div className="output-label">Final Response</div>
            <div className="output-text">
              <Markdown text={finalMessage} />
            </div>
          </div>
          {thinkingText && (
            <details className="thinking-toggle">
              <summary>Show model thinking</summary>
              <div className="thinking-box">
                <div className="thinking-text">
                  <Markdown text={thinkingText} />
                </div>
              </div>
            </details>
          )}
        </>
      ) : (
        thinkingText && (
          <details className="thinking-toggle">
            <summary>Show model thinking</summary>
            <div className="thinking-box">
              <div className="thinking-text">
                <Markdown text={thinkingText} />
              </div>
            </div>
          </details>
        )
      )}

      {(feed?.tools ?? []).length > 0 && (
        <ol className="tool-log">
          {(feed?.tools ?? []).slice(-8).map((t) => (
            <li key={t.id} title={t.result || undefined} className={`tool-row tool-${t.status}`}>
              <span
                className={`dot ${
                  t.status === "done"
                    ? "online"
                    : t.status === "error"
                      ? "offline"
                      : t.status === "awaiting"
                        ? "waiting"
                        : "running"
                }`}
              />
              <code className="tool-name">{t.name}</code>
              <span className="tool-arg">{t.status === "error" && t.result ? t.result : t.input}</span>
            </li>
          ))}
        </ol>
      )}

      {queued.map((q) => (
        <div key={q.id} className="steer-note">
          ✉ @{q.author} ({q.status === "working" ? "applying now" : "queued for next turn"}): &ldquo;{q.text}&rdquo;
        </div>
      ))}

      <div className="step-locality">
        <span className="meta-chip">{feed?.modelCalls ?? 0} model calls</span>
        <span className="meta-chip">{((feed?.inTokens ?? 0) + (feed?.outTokens ?? 0)).toLocaleString()} tokens</span>
        <span className="meta-chip">{feed?.tools.length ?? 0} tools</span>
        <div className="locality-right">
          {!closed && (
            <button
              type="button"
              className="btn-link"
              onClick={injectRateLimit}
              title="Fail this agent's next 2 model calls with 429 Too Many Requests"
            >
              Inject 429
            </button>
          )}
          <a className="btn-link kit-link" href={kitUrl} target="_blank" rel="noreferrer">
            Kit Console ↗
          </a>
          <a className="btn-link" href={temporalUrl} target="_blank" rel="noreferrer">
            Temporal ↗
          </a>
        </div>
      </div>
    </article>
  );
}

// -- Conversation Inspector ---------------------------------------------------------------

const KIND_LABEL: Record<string, string> = {
  answer: "Answer",
  plan_feedback: "Plan feedback",
  feedback: "Feedback",
  scope_change: "Scope change",
  steer: "Steering",
  command: "Command",
  noted: "Noted",
};
const STATUS_LABEL: Record<string, string> = {
  received: "Received",
  working: "Agent working",
  addressed: "Addressed",
  replanning: "Re-planning",
  queued: "Queued",
};

function ConversationPanel({ view }: { view: RunView }) {
  const items = [...view.run.conversation].reverse();
  if (items.length === 0) {
    return (
      <div className="empty-state">
        Comments on this run&apos;s GitHub issue and PR appear here as webhooks deliver them as Temporal Signals.
      </div>
    );
  }
  return (
    <div className="steps-list">
      {items.map((f) => (
        <article
          key={f.id}
          className={`step-card conv-card conv-${f.status}`}
        >
          <div className="step-head">
            <div className="step-title-group">
              <strong className="step-name">@{f.author}</strong>
              {f.kind && <span className="meta-chip">{KIND_LABEL[f.kind]}</span>}
            </div>
            <div className="step-title-group">
              <span
                className={`status-pill ${
                  f.status === "addressed" ? "completed" : f.status === "queued" ? "awaiting" : "running"
                }`}
              >
                {STATUS_LABEL[f.status]}
              </span>
              {f.url && (
                <a className="btn-link" href={f.url} target="_blank" rel="noreferrer">
                  GitHub ↗
                </a>
              )}
            </div>
          </div>
          <Markdown text={f.text} />
          {f.reason && <div className="muted-line">Triage: {f.reason}</div>}
          {f.outcome && <div className="conv-outcome">{f.outcome}</div>}
        </article>
      ))}
    </div>
  );
}

function toTimelineStep(s: Step, retry: Retry | undefined, now: number, closed: boolean) {
  let status = !closed && retry ? "retrying" : s.status;
  if (closed && (status === "active" || status === "waiting" || status === "retrying")) {
    status = "completed";
  }
  const started = s.started_at;
  const time = started
    ? s.ended_at
      ? ago(s.ended_at - started)
      : closed
        ? ""
        : `${ago(now - started)}\nso far`
    : "";
  let note = s.note;
  if (!closed && retry) note = `Attempt ${retry.attempt}: ${explainFailure(retry.last_failure)}. Temporal retries it.`;
  return {
    key: s.key,
    label: s.lane ? `↳ ${s.label}` : s.label,
    status,
    detail: s.detail,
    note,
    time,
    attempt: !closed ? retry?.attempt : undefined,
  };
}
