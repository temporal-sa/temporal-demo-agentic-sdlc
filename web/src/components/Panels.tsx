// Proof panels: live storefront environments (always backed by baseline production even before
// a scenario starts) and GitHub artifacts/deployments.

import { useState } from "react";
import { shortSha, type Environments, type RunView } from "../api";

type Env = "prod" | "staging" | "canary";

export function StorefrontPanel({
  environments,
  apps,
  prodStorefrontUrl,
  canaryFault,
  initial = "prod",
  tall = false,
}: {
  environments: Environments;
  apps: string | null;
  prodStorefrontUrl?: string;
  canaryFault?: RunView["canary_fault"];
  initial?: Env;
  tall?: boolean;
}) {
  const [env, setEnv] = useState<Env>(initial);
  const sha =
    env === "staging"
      ? environments.staging_sha
      : env === "canary"
        ? environments.canary_sha
        : environments.stable_sha;
  const faulty = Boolean(canaryFault);

  const baselineProd = prodStorefrontUrl || "/apps/baseline/prod/";
  const src = apps ? `${apps}/${env}/` : env === "prod" ? baselineProd : null;

  return (
    <div className={`storefront ${tall ? "tall" : ""}`}>
      <div className="storefront-bar">
        <div className="tab-strip compact" role="tablist" aria-label="Storefront environment">
          {(["prod", "staging", "canary"] as const).map((name) => {
            const disabled = !apps && name !== "prod";
            return (
              <button
                key={name}
                type="button"
                role="tab"
                className={env === name ? "active" : ""}
                aria-selected={env === name}
                disabled={disabled}
                onClick={() => setEnv(name)}
                title={disabled ? "Available once a scenario deploys to this environment" : undefined}
              >
                {name === "prod"
                  ? "Production"
                  : name === "staging"
                    ? "Staging"
                    : `Canary${environments.canary_sha ? ` ${environments.canary_weight}%` : ""}`}
              </button>
            );
          })}
        </div>

        <div className="storefront-meta">
          <span className="meta-chip">
            {sha ? `commit: ${shortSha(sha)}` : env === "prod" ? "ref: baseline" : "not deployed"}
          </span>
          {src && (
            <a className="btn-outline small-link" href={src} target="_blank" rel="noreferrer">
              Open Store ↗
            </a>
          )}
        </div>
      </div>

      {env === "canary" && environments.canary_sha && (
        <div className={`canary-stats-bar ${faulty ? "faulty" : ""}`}>
          <span className="meta-chip">{environments.canary_traffic.requests} page loads</span>
          <span className="meta-chip">{environments.canary_traffic.errors} browser errors</span>
          {faulty && <span className="status-pill failed">FAULT ARMED · 503 ON ASSETS</span>}
        </div>
      )}

      {src ? (
        <iframe
          key={`${env}-${sha ?? "baseline"}-${apps ?? "base"}`}
          title={`${env} storefront`}
          src={src}
          className="storefront-frame"
        />
      ) : (
        <div className="empty-state">
          Nothing is deployed to {env} yet. Start an issue scenario to deploy here.
        </div>
      )}
    </div>
  );
}

export function GitHubPanel({ view, repo }: { view: RunView; repo: string }) {
  const { run } = view;
  return (
    <div className="github-panel">
      <div className="meta-row" style={{ marginTop: 0 }}>
        {run.issue_url ? (
          <a className="btn-outline" href={run.issue_url} target="_blank" rel="noreferrer">
            Issue #{run.issue_url.split("/").pop()} ↗
          </a>
        ) : (
          <span className="meta-chip">No linked issue</span>
        )}
        {run.pr_url && (
          <a className="btn-outline" href={run.pr_url} target="_blank" rel="noreferrer">
            Pull Request #{run.pr_url.split("/").pop()} ↗
          </a>
        )}
        {run.revert_pr_url && (
          <a className="btn-outline" href={run.revert_pr_url} target="_blank" rel="noreferrer">
            Revert PR #{run.revert_pr_url.split("/").pop()} ↗
          </a>
        )}
        <a
          className="btn-outline"
          href={`https://github.com/${repo}/branches/all?query=${encodeURIComponent(run.run_id)}`}
          target="_blank"
          rel="noreferrer"
        >
          Agent Branches ↗
        </a>
      </div>

      {run.plan && (
        <section className="subpanel">
          <h3 className="section-label">Approved Plan</h3>
          <p className="step-summary">{run.plan.summary}</p>
          <ul className="criteria-list">
            {run.plan.acceptance_criteria.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </section>
      )}

      {run.review && (
        <section className="subpanel">
          <div className="step-head" style={{ marginBottom: "0.45rem" }}>
            <h3 className="section-label" style={{ margin: 0 }}>
              Agent Review
            </h3>
            <span className={`status-pill ${run.review.verdict === "approve" ? "completed" : "retrying"}`}>
              {run.review.verdict === "approve" ? "approved" : "changes requested"}
            </span>
          </div>
          <p className="step-summary">{run.review.summary}</p>
          {run.review.comments.length > 0 && (
            <ul className="criteria-list">
              {run.review.comments.map((c, i) => (
                <li key={i}>
                  <code>{c.file}</code> {c.comment}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <section className="subpanel">
        <h3 className="section-label">Environment Deployments</h3>
        {view.environments.history.length === 0 ? (
          <div className="muted-line">No deployments recorded in this session yet.</div>
        ) : (
          <ul className="deploy-list">
            {view.environments.history
              .slice()
              .reverse()
              .slice(0, 8)
              .map((d, i) => (
                <li key={i} className="deploy-row">
                  <span className="meta-chip">{d.action}</span>
                  <span className="mono">{shortSha(d.sha)}</span>
                  <span className="muted-line">{new Date(d.at * 1000).toLocaleTimeString()}</span>
                </li>
              ))}
          </ul>
        )}
      </section>
    </div>
  );
}
