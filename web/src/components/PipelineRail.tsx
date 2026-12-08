// Clean, scannable pipeline stage rail: square opaque tiles for each lifecycle stage,
// nested parallel coder branch cards, optional rollback compensation card, and a
// focused detail bar synced to the Workflow Code inspector.

import { ago, explainFailure, type Retry, type RunState, type Step } from "../api";

type RoleKind = "agent" | "human" | "sys";

const ROLE_KIND: Record<string, RoleKind> = {
  issue: "sys",
  clarify: "agent",
  "gate:clarify": "human",
  plan: "agent",
  "gate:plan": "human",
  feedback: "agent",
  build: "sys",
  pr: "sys",
  review: "agent",
  security: "agent",
  "gate:merge": "human",
  merge: "sys",
  staging: "sys",
  "gate:production": "human",
  adjust: "agent",
  canary: "sys",
  rollback: "sys",
  "gate:budget": "human",
  done: "sys",
  tests: "sys",
  diagnose: "agent",
  fix: "agent",
  explain: "sys",
  "gate:conversation": "human",
};

const ROLE_TAG: Record<RoleKind, string> = {
  agent: "AGENT",
  human: "HUMAN",
  sys: "SYS",
};

const STAGE_LABEL: Record<string, string> = {
  issue: "Issue",
  clarify: "Questions",
  "gate:clarify": "Answer",
  plan: "Plan",
  "gate:plan": "Plan Approval",
  feedback: "PR Feedback",
  build: "Parallel Build",
  pr: "Pull Request",
  review: "Code Review",
  security: "Security (v2)",
  "gate:merge": "PR Window",
  merge: "Merge",
  staging: "Staging",
  "gate:production": "Prod Approval",
  adjust: "Staging Fix",
  canary: "Canary Bake",
  rollback: "Rollback",
  "gate:budget": "Budget Gate",
  done: "Report",
  tests: "Run Tests",
  diagnose: "Diagnose",
  fix: "Fix Code",
  explain: "Rewrite PR",
  "gate:conversation": "PR Comments",
};

/** Steps that only appear when the run actually takes them. */
export function hiddenUntilUsed(s: Step): boolean {
  const unused = s.status === "pending" || s.status === "skipped";
  if (["gate:budget", "feedback", "adjust", "rollback"].includes(s.key)) return unused;
  return s.key === "gate:clarify" && s.status === "skipped";
}

function effectiveStatus(step: Step, retry: Retry | undefined, closed: boolean): string {
  if (!closed && retry) return "retrying";
  // Never leave a step looking active/waiting once the Temporal Workflow execution is closed.
  if (closed && (step.status === "active" || step.status === "waiting" || step.status === "retrying")) {
    return "completed";
  }
  return step.status;
}

function stepDuration(step: Step, now: number, status: string): string {
  if (step.started_at) {
    if (step.ended_at) return ago(step.ended_at - step.started_at);
    if (status === "active" || status === "waiting" || status === "retrying") {
      return ago(now - step.started_at);
    }
  }
  return "";
}

function statusPillClass(status: string): string {
  if (status === "completed") return "completed";
  if (status === "active") return "running";
  if (status === "waiting") return "awaiting";
  if (status === "retrying") return "retrying";
  if (status === "failed") return "failed";
  return "idle";
}

function statusGlyph(status: string): string {
  if (status === "completed") return "✓";
  if (status === "failed") return "!";
  if (status === "skipped") return "–";
  return "";
}

export function PipelineRail({
  run,
  selected,
  onSelect,
  retries,
  faulty,
  closed,
  now,
}: {
  run: RunState;
  selected: string | null;
  onSelect: (key: string) => void;
  retries: Map<string, Retry>;
  faulty?: Set<string>;
  closed: boolean;
  now: number;
}) {
  const lanes = run.steps.filter((s) => s.lane && s.key.startsWith("code:"));
  const main = run.steps.filter((s) => !s.lane && s.key !== "rollback" && !hiddenUntilUsed(s));
  const rollback = run.steps.find((s) => s.key === "rollback");
  const showRollback = Boolean(rollback && rollback.status !== "pending" && rollback.status !== "skipped");

  const doneCount = main.filter((s) => {
    const st = effectiveStatus(s, retries.get(s.key), closed);
    return st === "completed" || st === "skipped";
  }).length;
  const pct = Math.round((doneCount / Math.max(1, main.length)) * 100);

  const focusedStep = run.steps.find((s) => s.key === selected) ?? null;
  const focusedRetry = focusedStep ? retries.get(focusedStep.key) : undefined;
  const focusedStatus = focusedStep ? effectiveStatus(focusedStep, focusedRetry, closed) : null;

  return (
    <div className={`rail-frame ${closed ? "is-closed" : ""}`}>
      <div className="rail-head">
        <div className="rail-head-left">
          <span className="section-label" style={{ margin: 0 }}>
            Pipeline Stages
          </span>
          <span className="meta-chip">
            {doneCount} / {main.length} complete
          </span>
        </div>
        <div className="rail-legend">
          <span className="legend-tag role-agent">AGENT</span>
          <span className="legend-tag role-human">HUMAN</span>
          <span className="legend-tag role-sys">SYS</span>
          <span className="muted-line">Click any stage to inspect its Python code</span>
        </div>
      </div>

      <div className="rail-progress" aria-hidden="true">
        <span style={{ width: `${pct}%` }} />
      </div>

      <div className="stage-rail" role="list" aria-label="Pipeline stages">
        {main.map((s, idx) => {
          const retry = retries.get(s.key);
          const st = effectiveStatus(s, retry, closed);
          const role = ROLE_KIND[s.key] ?? "sys";
          const dur = stepDuration(s, now, st);
          const isSelected = selected === s.key;
          const isFaulty = Boolean(faulty?.has(s.key));
          const label = STAGE_LABEL[s.key] ?? s.label;

          return (
            <button
              key={s.key}
              type="button"
              role="listitem"
              className={`stage-tile st-${st} ${isSelected ? "selected" : ""} ${isFaulty ? "faulty" : ""}`}
              aria-pressed={isSelected}
              onClick={() => onSelect(s.key)}
            >
              <div className="stage-top">
                <span className={`stage-mark st-${st}`} aria-hidden="true">
                  {statusGlyph(st)}
                </span>
                <span className="stage-num">{String(idx + 1).padStart(2, "0")}</span>
                <span className={`stage-role role-${role}`}>{ROLE_TAG[role]}</span>
              </div>
              <div className="stage-name">{label}</div>
              <div className="stage-foot">
                {retry && !closed ? (
                  <span className="stage-retry">attempt {retry.attempt}</span>
                ) : dur ? (
                  <span className="stage-dur">{dur}</span>
                ) : (
                  <span className="stage-state">{st}</span>
                )}
              </div>
            </button>
          );
        })}
      </div>

      {lanes.length > 0 && (
        <div className="lanes-strip">
          <div className="lanes-head">
            <span className="eyebrow">↳ Parallel Coder Branches ({lanes.length})</span>
          </div>
          <div className="lanes-grid">
            {lanes.map((lane) => {
              const retry = retries.get(lane.key);
              const st = effectiveStatus(lane, retry, closed);
              const dur = stepDuration(lane, now, st);
              const isSelected = selected === lane.key;

              return (
                <button
                  key={lane.key}
                  type="button"
                  className={`lane-tile st-${st} ${isSelected ? "selected" : ""}`}
                  aria-pressed={isSelected}
                  onClick={() => onSelect(lane.key)}
                >
                  <div className="lane-tile-head">
                    <span className={`stage-mark st-${st}`} aria-hidden="true">
                      {statusGlyph(st)}
                    </span>
                    <span className="lane-tile-name">{lane.label}</span>
                    <span className={`status-pill ${statusPillClass(st)}`}>
                      {retry && !closed ? `retry #${retry.attempt}` : st}
                    </span>
                  </div>
                  {(lane.detail || dur) && (
                    <div className="lane-tile-foot">
                      <span className="lane-tile-detail">{lane.detail || lane.note || "Working on branch…"}</span>
                      {dur && <span className="stage-dur">{dur}</span>}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {showRollback && rollback && (
        <div className="lanes-strip rollback-strip">
          <button
            type="button"
            className={`lane-tile st-${effectiveStatus(rollback, retries.get("rollback"), closed)} ${
              selected === "rollback" ? "selected" : ""
            }`}
            onClick={() => onSelect("rollback")}
          >
            <div className="lane-tile-head">
              <span className="stage-mark st-retrying" aria-hidden="true">
                ↺
              </span>
              <span className="lane-tile-name">Saga Compensation · Roll Back Canary &amp; Revert Merge</span>
              <span
                className={`status-pill ${statusPillClass(
                  effectiveStatus(rollback, retries.get("rollback"), closed),
                )}`}
              >
                {effectiveStatus(rollback, retries.get("rollback"), closed)}
              </span>
            </div>
            {rollback.detail && (
              <div className="lane-tile-foot">
                <span className="lane-tile-detail">{rollback.detail}</span>
              </div>
            )}
          </button>
        </div>
      )}

      {focusedStep && focusedStatus && (
        <div className="stage-detail-bar">
          <span className={`status-pill ${statusPillClass(focusedStatus)}`}>{focusedStatus}</span>
          <strong className="stage-detail-title">{focusedStep.label}</strong>
          <span className="stage-detail-text">
            {focusedRetry && !closed
              ? `Attempt ${focusedRetry.attempt}: ${explainFailure(focusedRetry.last_failure)}`
              : focusedStep.detail || focusedStep.note || (focusedStatus === "pending" ? "Waiting for earlier stages." : "")}
          </span>
        </div>
      )}
    </div>
  );
}
