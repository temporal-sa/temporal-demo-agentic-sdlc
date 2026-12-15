import { useEffect, useRef, useState } from "react";
import { api, type Config, type Overview } from "./api";
import { usePoll, useRunStream } from "./live";
import { Starfield } from "./components/Starfield";
import { ScenarioLauncher, ScenarioModal, type StartedScenario } from "./components/ScenarioLauncher";
import { RunConsole } from "./components/RunConsole";
import { BreakThings } from "./components/BreakThings";
import { StorefrontPanel } from "./components/Panels";
import { VersionsPanel } from "./components/VersionsPanel";
import logo from "./kit/brand/temporal-logo.svg";

const RUN_KIND_TAG: Record<string, string> = {
  issue: "ISSUE",
  dependency: "BUMP",
  review: "REVIEW",
};

const SUMMARY_PILL: Record<string, string> = {
  running: "running",
  waiting: "awaiting",
  completed: "completed",
  rolled_back: "retrying",
  failed: "failed",
  cancelled: "idle",
  stopped: "idle",
};

export function App() {
  const [config, setConfig] = useState<Config | null>(null);
  const { data: session, refresh } = usePoll<Overview>("/api/overview", 3000);
  const [runId, setRunId] = useState<string | null>(() => {
    const fromUrl = new URLSearchParams(location.search).get("run");
    return fromUrl && /^(issue|pr|review)-\d{1,7}$/.test(fromUrl) ? fromUrl : null;
  });
  const [showHome, setShowHome] = useState(false);
  const [idleAfterReset, setIdleAfterReset] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [followNext, setFollowNext] = useState<string | null>(null);

  const hasSlot = Boolean(session?.slot);
  const { view, feeds, freshness } = useRunStream(hasSlot ? runId : null);
  const hadSlot = useRef(false);
  const resetting = useRef(false);

  useEffect(() => {
    api<Config>("/api/config")
      .then(setConfig)
      .catch((e) => setToast(e.message));
  }, []);

  useEffect(() => {
    if (!runId && !showHome && session?.runs.length) {
      const open = session.runs.find((r) => !r.closed);
      if (open) {
        setRunId(open.run_id);
        setIdleAfterReset(false);
      } else if (!idleAfterReset) {
        setRunId(session.runs[0].run_id);
      }
    }
    if (followNext !== null && session?.runs.length && session.runs[0].run_id !== followNext) {
      setRunId(session.runs[0].run_id);
      setShowHome(false);
      setFollowNext(null);
    }
  }, [session, runId, showHome, followNext, idleAfterReset]);

  useEffect(() => {
    if (!session) return;
    if (session.slot) {
      hadSlot.current = true;
      return;
    }
    if (hadSlot.current) {
      hadSlot.current = false;
      if (!resetting.current) setToast("Your session has ended. Start a scenario to begin a new one.");
      resetting.current = false;
    }
    setRunId(null);
  }, [session]);

  useEffect(() => {
    const url = new URL(location.href);
    if (runId) url.searchParams.set("run", runId);
    else url.searchParams.delete("run");
    history.replaceState(null, "", url);
  }, [runId]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  // Keyboard shortcut: N opens scenario launcher when not typing in an input.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable || e.metaKey || e.ctrlKey) {
        return;
      }
      if (e.key === "n" && runId) setModalOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [runId]);

  const fail = (message: string) => setToast(message);
  const control = (path: string, body?: unknown) =>
    api(path, { method: "POST", json: body })
      .then(refresh)
      .catch((e: Error) => fail(e.message));

  const handleStarted = (started: StartedScenario) => {
    setModalOpen(false);
    if (!started.open_pr) {
      setToast(`Started on GitHub: ${started.url}. Waiting for GitHub's webhook to start the Temporal Workflow.`);
    }
    setFollowNext(session?.runs[0]?.run_id ?? "");
    setIdleAfterReset(false);
    refresh();
    api<Config>("/api/config")
      .then(setConfig)
      .catch(() => undefined);
  };

  if (!config || !session) {
    return (
      <>
        <Starfield busy={false} />
        <div className="loading">
          <img src={logo} alt="Temporal" />
          <p className="mono muted-line">Connecting to Agentic SDLC…</p>
        </div>
      </>
    );
  }

  const live = Boolean(view && !view.closed);
  const isBusy = Boolean(session.runs.some((r) => !r.closed && r.status === "running"));
  const prodStoreUrl =
    session.prod_storefront_url ?? (session.apps ? `${session.apps}/prod/` : "/apps/baseline/prod/");
  const activeRunView = !showHome && view ? view : null;

  return (
    <>
      <Starfield busy={isBusy} />

      <div className="shell">
        <header className="topbar">
          <div className="brand-block">
            <span className="eyebrow">
              TEMPORAL AGENTIC SDLC · {config.repo}
              {session.slot ? ` · ${session.slot.queue}` : ""}
            </span>
            <div className="brand-row">
              <img src={logo} alt="Temporal" className="brand-logo" />
              <span className="brand-sep" aria-hidden="true" />
              <h1 className="app-title">Agentic SDLC Operations</h1>
            </div>
          </div>

          <div className="topbar-controls">
            {session.slot && (
              <span className={`service-pill ${session.workers.length ? "online" : "offline"}`}>
                <span className={`dot ${session.workers.length ? "online" : "offline"}`} />
                {session.workers.length
                  ? `Workers: ${[...new Set(session.workers.map((w) => w.version))].join(" + ")}`
                  : "Workers: Offline"}
              </span>
            )}

            <a
              className="btn-outline store-cta"
              href={prodStoreUrl}
              target="_blank"
              rel="noreferrer"
              title="Open the current Production storefront (baseline before any scenario ships)"
            >
              <span className="dot online" />
              Production Store ↗
            </a>

            <a
              className="btn-outline"
              href="/agent-kit/"
              target="_blank"
              rel="noreferrer"
              title="Open the Temporal Agent Kit Console to inspect agent sessions and event streams"
            >
              Agent Kit Console ↗
            </a>

            <a
              className="btn-outline"
              href={`https://github.com/${config.repo}/pulls`}
              target="_blank"
              rel="noreferrer"
            >
              GitHub PRs ↗
            </a>

            {activeRunView && (
              <button
                type="button"
                className="btn-primary small"
                onClick={() => setModalOpen(true)}
                title="Shortcut: N"
              >
                + Start Scenario
              </button>
            )}

            {session.slot && (
              <button
                type="button"
                className="btn-outline"
                onClick={() => {
                  if (confirm("Stop this session's runs and close its issues and PRs on GitHub?")) {
                    resetting.current = true;
                    control("/api/reset").then(() => {
                      setIdleAfterReset(true);
                      setShowHome(false);
                      setRunId(null);
                    });
                  }
                }}
              >
                Reset
              </button>
            )}
          </div>
        </header>

        {toast && (
          <div className="toast-banner" role="status">
            <span>{toast}</span>
            <button type="button" className="btn-link" onClick={() => setToast(null)}>
              Dismiss
            </button>
          </div>
        )}

        {/* Session Runs & Fault Injection Strip (shown once a session has runs or a leased slot) */}
        {(session.runs.length > 0 || session.slot) && (
          <section className="panel control-strip">
            <div className="run-switcher">
              <button
                type="button"
                className={`run-tab ${!activeRunView ? "active" : ""}`}
                onClick={() => setShowHome(true)}
              >
                <span className="meta-chip">LAUNCHER</span>
                <span className="run-tab-title">Scenarios &amp; Store</span>
              </button>

              {session.runs.map((r) => (
                <button
                  key={r.run_id}
                  type="button"
                  className={`run-tab ${!showHome && runId === r.run_id ? "active" : ""}`}
                  onClick={() => {
                    setRunId(r.run_id);
                    setShowHome(false);
                  }}
                >
                  <span className="meta-chip">{RUN_KIND_TAG[r.kind] ?? r.kind}</span>
                  <span className="run-tab-title">{r.title}</span>
                  {r.version && <span className="meta-chip">{r.version}</span>}
                  <span className={`status-pill ${SUMMARY_PILL[r.status] ?? "idle"}`}>
                    {r.status.replace("_", " ")}
                  </span>
                </button>
              ))}

              {runId && !showHome && (
                <span className="stream-chip meta-chip">
                  stream: {freshness === "live" ? "connected" : freshness === "stale" ? "reconnecting" : "connecting"}
                </span>
              )}
            </div>

            <BreakThings
              session={session}
              config={config}
              view={view}
              live={live}
              refresh={refresh}
              notify={fail}
            />
          </section>
        )}

        {/* Main Stage: Either Active Run Workbench or Landing Launcher + Baseline Storefront */}
        <main className="main-stage">
          {activeRunView ? (
            <RunConsole
              view={activeRunView}
              feeds={feeds}
              config={config}
              session={session}
              onError={fail}
              onStop={() => {
                if (confirm(`Stop "${activeRunView.run.title}"?`)) {
                  control(`/api/runs/${activeRunView.run.run_id}/stop`);
                }
              }}
            />
          ) : (
            <div className="landing-grid">
              <section className="panel">
                <ScenarioLauncher config={config} onStarted={handleStarted} inline />
              </section>

              <div className="panel-stack">
                <section className="panel">
                  <div className="step-head" style={{ marginBottom: "0.75rem" }}>
                    <div>
                      <h2 className="section-label" style={{ margin: 0 }}>
                        Current Production Storefront
                      </h2>
                      <span className="muted-line">
                        {session.environments.stable_sha
                          ? "Serving your session's latest promoted commit."
                          : "Unmodified baseline production storefront (before any agent change ships)."}
                      </span>
                    </div>
                  </div>
                  <StorefrontPanel
                    environments={session.environments}
                    apps={session.apps}
                    prodStorefrontUrl={prodStoreUrl}
                    canaryFault={session.canary_fault}
                  />
                </section>

                <section className="panel">
                  <VersionsPanel session={session} onError={fail} compact />
                </section>
              </div>
            </div>
          )}
        </main>
      </div>

      {modalOpen && (
        <ScenarioModal
          config={config}
          onClose={() => setModalOpen(false)}
          onStarted={handleStarted}
        />
      )}
    </>
  );
}
