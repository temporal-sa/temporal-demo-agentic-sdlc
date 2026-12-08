// Worker Deployment Versioning (v1 / v2): roll out v2 (adds Security Reviewer) while
// in-flight runs stay pinned to the version they started on.

import { useState } from "react";
import { api, type Overview } from "../api";
import { usePoll } from "../live";

interface VersionsData {
  deployment: string;
  current: string | null;
  versions: { build_id: string; current: boolean; drainage: string }[];
}

export function VersionsPanel({
  session,
  onError,
  compact = false,
}: {
  session: Overview;
  onError: (msg: string) => void;
  compact?: boolean;
}) {
  const { data: versions, refresh } = usePoll<VersionsData>("/api/versions", 4000);
  const [busy, setBusy] = useState<string | null>(null);
  const current = versions?.current ?? null;
  const live = session.runs.filter((r) => !r.closed);

  const rollOut = async (buildId: "v1" | "v2") => {
    if (!session.slot) {
      onError("Start a scenario first to claim a session before changing the deployment version.");
      return;
    }
    if (
      !confirm(
        `Roll out pipeline ${buildId}? New runs start on ${buildId}; runs already in flight stay pinned to their current version.`,
      )
    ) {
      return;
    }
    setBusy(buildId);
    try {
      await api("/api/versions/current", { json: { build_id: buildId } });
      refresh();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="versions-panel">
      <div className="step-head">
        <div>
          <h2 className="section-label" style={{ margin: 0 }}>
            Worker Versioning (Pinned)
          </h2>
          {versions?.deployment && (
            <span className="mono muted-line">deployment: {versions.deployment}</span>
          )}
        </div>
        <span className="status-pill completed">
          CURRENT · {current ?? "…"}
        </span>
      </div>

      <p className="version-desc">
        <strong>v2</strong> adds a Gemini 4 Hydrogen security-review agent. Rolling out switches new runs
        immediately while in-flight runs finish on their pinned build.
      </p>

      <div className="version-list">
        {(versions?.versions ?? []).map((v) => {
          const workerCount = session.workers.filter((w) => w.version === v.build_id).length;
          const dotCls = session.slot
            ? workerCount > 0
              ? "online"
              : "waiting"
            : v.current
              ? "online"
              : "idle";
          return (
            <div key={v.build_id} className={`version-row ${v.current ? "is-current" : ""}`}>
              <div className="version-row-left">
                <span className={`dot ${dotCls}`} />
                <span className="mono version-id">pipeline {v.build_id}</span>
                <span className={`status-pill ${v.current ? "completed" : "idle"}`}>
                  {v.current ? "current" : v.drainage || "registered"}
                </span>
              </div>
              <span className="meta-chip">
                {session.slot ? `${workerCount} worker${workerCount === 1 ? "" : "s"}` : "ready"}
              </span>
            </div>
          );
        })}
      </div>

      <div className="version-actions">
        <button
          type="button"
          className="btn-primary small"
          onClick={() => rollOut("v2")}
          disabled={!!busy || current === "v2" || !session.slot}
          title={session.slot ? "Make v2 current for new runs" : "Start a scenario first to roll out versions"}
        >
          {busy === "v2" ? "Rolling out…" : "Roll out v2"}
        </button>
        <button
          type="button"
          className="btn-outline"
          onClick={() => rollOut("v1")}
          disabled={!!busy || current === "v1" || !session.slot}
        >
          {busy === "v1" ? "Switching…" : "Roll back to v1"}
        </button>
      </div>

      {live.length > 0 && current && (
        <div className="meta-row" style={{ marginTop: 0 }}>
          <span className="meta-chip">
            {live.filter((r) => r.version && r.version !== current).length} of {live.length} active run(s) pinned to
            older version
          </span>
        </div>
      )}

      {!compact && session.runs.length > 0 && (
        <div className="pinned-table-wrap">
          <div className="section-label" style={{ marginBottom: "0.45rem" }}>
            Session Runs &amp; Pinned Build
          </div>
          <div className="pinned-list">
            {session.runs.slice(0, 8).map((r) => (
              <div key={r.run_id} className="pinned-row">
                <span className="pinned-title">{r.title}</span>
                <div className="pinned-meta">
                  <span className="meta-chip">{r.version || "—"}</span>
                  <span className="meta-chip">{r.status.replace("_", " ")}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
