// Start a scenario on GitHub: dependency bump, PR review, or issue-to-production.
// Renders inline on the landing workbench or inside a modal dialog when launched from an active run.

import { useState } from "react";
import { api, type Autonomy, type Config, type ModelChoice, type RoleModels, type RunKind } from "../api";

const PROVIDER_NAME: Record<string, string> = { anthropic: "Anthropic", openai: "OpenAI", google: "Google" };
const PROVIDER_SHORT: Record<string, string> = { anthropic: "ANTHROPIC", openai: "OPENAI", google: "GOOGLE" };

const DEFAULT_SECURITY: ModelChoice = { provider: "google", model: "gemini-4-hydrogen" };

const ROLES: { key: keyof Required<RoleModels>; label: string; hint: string }[] = [
  { key: "planner", label: "Planner", hint: "Plans issues & triages PR comments" },
  { key: "coder", label: "Coders", hint: "Write code, diagnose & repair upgrades" },
  { key: "reviewer", label: "Code Reviewer", hint: "Reviews PRs behind required check" },
  { key: "security", label: "Security (v2)", hint: "Audits diffs when pipeline v2 is active" },
];

const SCENARIOS: { kind: RunKind; tag: string; name: string; note: string }[] = [
  {
    kind: "dependency",
    tag: "DEPENDENCY REPAIR",
    name: "Dependency bump that breaks the build",
    note: "Dispatches a Dependabot-style bump upgrading orbit-money to 2.0 (breaking changes). Open the PR and the coding agent diagnoses why tests fail, fixes the code, and rewrites the PR.",
  },
  {
    kind: "review",
    tag: "PR REVIEW",
    name: "A pull request for the agent to review",
    note: "Opens a PR with planted bugs. The required agent check holds merging until reviewed inline; reply on the PR to steer a fix.",
  },
  {
    kind: "issue",
    tag: "ISSUE → PRODUCTION",
    name: "An issue, all the way to production",
    note: "Opens an issue labeled agent. Planner clarifies and plans; parallel coders build on branches; PR reviews and deploys through staging and canary.",
  },
];

export interface StartedScenario {
  url: string;
  kind: RunKind;
  open_pr: boolean;
}

export function ScenarioLauncher({
  config,
  onStarted,
  onCancel,
  inline = false,
}: {
  config: Config;
  onStarted: (started: StartedScenario) => void;
  onCancel?: () => void;
  inline?: boolean;
}) {
  const [kind, setKind] = useState<RunKind>("dependency");
  const [issueId, setIssueId] = useState(config.issues[0]?.id ?? "custom");
  const preset = config.issues.find((i) => i.id === issueId);
  const [title, setTitle] = useState(preset?.title ?? "");
  const [body, setBody] = useState(preset?.body ?? "");
  const [models, setModels] = useState<Required<RoleModels>>({
    planner: config.settings.models.planner,
    coder: config.settings.models.coder,
    reviewer: config.settings.models.reviewer,
    security: config.settings.models.security ?? DEFAULT_SECURITY,
  });
  const [autonomy, setAutonomy] = useState<Autonomy>(config.settings.autonomy);
  const [showModels, setShowModels] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [ready, setReady] = useState<StartedScenario | null>(null);

  const pickIssue = (id: string) => {
    setIssueId(id);
    const issue = config.issues.find((i) => i.id === id);
    setTitle(issue?.title ?? "");
    setBody(issue?.body ?? "");
  };

  const options = Object.entries(config.models).flatMap(([provider, names]) =>
    names.map((model) => ({ provider, model })),
  );

  const start = async () => {
    setStarting(true);
    setError(null);
    try {
      const issue = kind === "issue" ? { issue_id: issueId === "custom" ? null : issueId, title, body } : {};
      const started = await api<StartedScenario>("/api/scenarios", {
        json: { kind, ...issue, settings: { models, autonomy } },
      });
      if (started.open_pr) {
        setReady(started);
        setStarting(false);
      } else {
        onStarted(started);
      }
    } catch (e) {
      setError((e as Error).message);
      setStarting(false);
    }
  };

  if (ready) {
    return (
      <div className="approval-card" role="status">
        <div className="step-head">
          <div className="step-title-group">
            <span className="provider-badge google">GITHUB ACTION READY</span>
            <span className="step-name">Bump branch pushed — open the pull request</span>
          </div>
          <span className="status-pill awaiting">ACTION REQUIRED</span>
        </div>
        <p className="step-summary">
          The Dependency bump Action pushed a Dependabot-style branch. GitHub&apos;s pull request form has the title,
          description, and labels prefilled: click <strong>Create pull request</strong> there and GitHub&apos;s webhook
          will start the Temporal Workflow immediately.
        </p>
        <div className="approval-actions">
          <a
            className="btn-approve"
            href={ready.url}
            target="_blank"
            rel="noreferrer"
            onClick={() => {
              const s = ready;
              setReady(null);
              onStarted(s);
            }}
          >
            Open Pull Request on GitHub ↗
          </a>
          <button
            className="btn-outline"
            type="button"
            onClick={() => {
              const s = ready;
              setReady(null);
              onStarted(s);
            }}
          >
            Dismiss
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="launcher">
      <div className="launcher-head">
        <div>
          <h2 className="section-label">Start a Scenario on GitHub</h2>
          <p className="launcher-sub">
            Triggers a real GitHub issue or PR on <span className="mono">{config.repo}</span>. Webhooks start the
            Temporal Workflow; this console watches live.
          </p>
        </div>
        {!inline && onCancel && (
          <button className="btn-outline" type="button" onClick={onCancel}>
            Close
          </button>
        )}
      </div>

      <div className="preset-list" role="radiogroup" aria-label="Scenario">
        {SCENARIOS.map((s) => (
          <button
            key={s.kind}
            type="button"
            className={`preset-btn ${kind === s.kind ? "selected" : ""}`}
            aria-pressed={kind === s.kind}
            onClick={() => setKind(s.kind)}
            disabled={starting}
          >
            <div className="preset-head">
              <span className="preset-title">{s.name}</span>
              <span className="meta-chip">{s.tag}</span>
            </div>
            <span className="preset-desc">{s.note}</span>
          </button>
        ))}
      </div>

      {kind === "issue" && (
        <div className="issue-composer">
          <div className="chip-row" role="radiogroup" aria-label="Prepared issues">
            {config.issues.map((issue) => (
              <button
                key={issue.id}
                type="button"
                className={`filter-chip ${issueId === issue.id ? "active" : ""}`}
                aria-pressed={issueId === issue.id}
                onClick={() => pickIssue(issue.id)}
              >
                {issue.title}
              </button>
            ))}
            <button
              type="button"
              className={`filter-chip ${issueId === "custom" ? "active" : ""}`}
              aria-pressed={issueId === "custom"}
              onClick={() => pickIssue("custom")}
            >
              + Write custom issue
            </button>
          </div>

          <div className="composer-fields">
            <label className="field-block">
              <span className="field-label">Issue Title</span>
              <input
                className="text-input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Describe the storefront change…"
                disabled={starting}
              />
            </label>
            <label className="field-block">
              <span className="field-label">Issue Body</span>
              <textarea
                className="text-input"
                rows={4}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="Acceptance criteria, edge cases, or open questions for the planner…"
                disabled={starting}
              />
            </label>
          </div>

          <div className="autonomy-row">
            <span className="field-label">Pull Request Merge Policy</span>
            <div className="tab-strip compact" role="radiogroup" aria-label="Merge policy">
              <button
                type="button"
                className={autonomy === "auto" ? "active" : ""}
                aria-pressed={autonomy === "auto"}
                onClick={() => setAutonomy("auto")}
              >
                Auto-merge (60s window)
              </button>
              <button
                type="button"
                className={autonomy === "supervised" ? "active" : ""}
                aria-pressed={autonomy === "supervised"}
                onClick={() => setAutonomy("supervised")}
              >
                Wait for /approve
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="model-lineup-box">
        <div className="lineup-head">
          <span className="section-label" style={{ margin: 0 }}>
            Agent Model Lineup
          </span>
          <button
            type="button"
            className="btn-link"
            onClick={() => setShowModels((v) => !v)}
            aria-expanded={showModels}
          >
            {showModels ? "Hide pickers" : "Customize models"}
          </button>
        </div>

        <div className="lineup-chips">
          {ROLES.map((role) => {
            const c = models[role.key];
            return (
              <div key={role.key} className="lineup-pill">
                <span className="lineup-role">{role.label}</span>
                <span className={`provider-badge ${c.provider}`}>
                  {PROVIDER_SHORT[c.provider] ?? c.provider} · {c.model}
                </span>
              </div>
            );
          })}
        </div>

        {showModels && (
          <div className="role-models-grid">
            {ROLES.map((role) => (
              <label key={role.key} className="field-block">
                <span className="field-label">{role.label}</span>
                <select
                  className="select-input"
                  value={`${models[role.key].provider}:${models[role.key].model}`}
                  onChange={(e) => {
                    const [provider, ...rest] = e.target.value.split(":");
                    setModels({
                      ...models,
                      [role.key]: { provider, model: rest.join(":") } as ModelChoice,
                    });
                  }}
                >
                  {options.map((o) => (
                    <option key={`${o.provider}:${o.model}`} value={`${o.provider}:${o.model}`}>
                      {PROVIDER_NAME[o.provider] ?? o.provider} · {o.model}
                    </option>
                  ))}
                </select>
                <span className="field-hint">{role.hint}</span>
              </label>
            ))}
          </div>
        )}
      </div>

      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      <div className="launcher-actions">
        {!inline && onCancel && (
          <button className="btn-outline" type="button" onClick={onCancel} disabled={starting}>
            Cancel
          </button>
        )}
        <button
          className="btn-primary"
          type="button"
          disabled={starting || (kind === "issue" && !title.trim())}
          onClick={start}
        >
          {starting
            ? kind === "dependency"
              ? "Running Dependency Bump Action…"
              : "Starting on GitHub…"
            : kind === "dependency"
              ? "Run Dependency Bump on GitHub"
              : kind === "review"
                ? "Open Sample PR on GitHub"
                : "Open Issue on GitHub"}
        </button>
      </div>
    </div>
  );
}

export function ScenarioModal({
  config,
  onClose,
  onStarted,
}: {
  config: Config;
  onClose: () => void;
  onStarted: (started: StartedScenario) => void;
}) {
  return (
    <div className="modal-scrim" onClick={onClose}>
      <div
        className="modal-card panel"
        role="dialog"
        aria-modal="true"
        aria-label="Start a scenario on GitHub"
        onClick={(e) => e.stopPropagation()}
      >
        <ScenarioLauncher config={config} onStarted={onStarted} onCancel={onClose} />
      </div>
    </div>
  );
}
