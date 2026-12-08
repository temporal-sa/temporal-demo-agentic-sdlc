// Fault injection controls scoped to this browser's session slot:
// crash/restore workers, provider outage toggles, GitHub 429, and canary 503 fault.

import { useState } from "react";
import { api, type Config, type Overview, type RunView } from "../api";
import { useNow } from "../live";

const PROVIDER_NAME: Record<string, string> = { anthropic: "Anthropic", openai: "OpenAI", google: "Google" };

function clock(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function BreakThings({
  session,
  config,
  view,
  live,
  refresh,
  notify,
}: {
  session: Overview;
  config: Config;
  view: RunView | null;
  live: boolean | null;
  refresh: () => void;
  notify: (m: string) => void;
}) {
  const now = useNow();
  const slot = session.slot;
  const [provider, setProvider] = useState<string>(config.settings.models.coder.provider);
  const [pending, setPending] = useState<string | null>(null);
  const providers = Object.keys(config.models);
  const outageUntil = session.outages?.[provider as keyof NonNullable<Overview["outages"]>];
  const canary = session.canary_fault;

  const run = async (name: string, path: string, body?: unknown, done?: (r: unknown) => string | void) => {
    setPending(name);
    try {
      const result = await api<unknown>(path, { method: "POST", json: body });
      const message = done?.(result);
      if (message) notify(message);
    } catch (e) {
      notify((e as Error).message);
    } finally {
      setPending(null);
      refresh();
    }
  };

  const restoresIn = slot?.crashed && slot.auto_restore_at ? slot.auto_restore_at - now : null;

  return (
    <div className="chaos-bar" aria-label="Failure injection controls">
      <span className="chaos-label">FAULT INJECTION</span>

      {config.local_controls && (
        <>
          <button
            type="button"
            className={`service-switch ${session.workers.length === 0 ? "offline" : ""}`}
            onClick={() => run(session.workers.length ? "kill" : "start", session.workers.length ? "/api/worker/kill" : "/api/worker/start")}
            disabled={pending === "kill" || pending === "start"}
          >
            <span className={`dot ${session.workers.length ? "online" : "offline"}`} />
            Local Worker: {session.workers.length ? "Online" : "Stopped"}
          </button>
        </>
      )}

      {slot && (
        <button
          type="button"
          className={`service-switch ${slot.crashed ? "offline" : ""}`}
          disabled={pending === "crash" || pending === "restore"}
          title={
            slot.crashed
              ? "Restart this session's Workers"
              : "Stop this session's Workers abruptly as if the process crashed"
          }
          onClick={() => run(slot.crashed ? "restore" : "crash", slot.crashed ? "/api/slot/restore" : "/api/slot/crash")}
        >
          <span className={`dot ${slot.crashed ? "offline" : "online"}`} />
          {slot.crashed
            ? `Slot Workers: Crashed${restoresIn !== null ? ` (${clock(restoresIn)})` : ""} — Restore`
            : pending === "crash"
              ? "Crashing Workers…"
              : "Slot Workers: Online"}
        </button>
      )}

      <div className="outage-group">
        <select
          className="switch-select"
          value={provider}
          onChange={(e) => setProvider(e.target.value)}
          aria-label="Model provider for outage"
          disabled={!slot}
        >
          {providers.map((p) => (
            <option key={p} value={p}>
              {PROVIDER_NAME[p] ?? p}
            </option>
          ))}
        </select>
        <button
          type="button"
          className={`service-switch ${outageUntil ? "offline" : ""}`}
          disabled={!slot || pending === "outage"}
          aria-pressed={Boolean(outageUntil)}
          title="Fail every model call to this provider with 503 until brought back; agents retry with backoff"
          onClick={() => run("outage", "/api/faults/outage", { provider, on: !outageUntil })}
        >
          <span className={`dot ${outageUntil ? "offline" : "online"}`} />
          {outageUntil ? `${PROVIDER_NAME[provider] ?? provider}: 503 Offline` : `${PROVIDER_NAME[provider] ?? provider}: Online`}
        </button>
      </div>

      <button
        type="button"
        className="service-switch"
        disabled={!live || pending === "429"}
        title="Make the next 2 GitHub API calls fail with 429 Too Many Requests"
        onClick={() =>
          view &&
          run("429", "/api/faults", { kind: "github_rate_limit", workflow_id: view.workflow_id, attempts: 2 }, () =>
            "Armed: next 2 GitHub API calls will return 429.",
          )
        }
      >
        <span className="dot waiting" />
        GitHub 429
      </button>

      {(canary || session.environments.canary_sha) && (
        <button
          type="button"
          className={`service-switch ${canary ? "offline" : ""}`}
          disabled={Boolean(canary) || pending === "canary"}
          title="Make the canary's assets return 503 so the canary check rolls it back"
          onClick={() =>
            run("canary", "/api/environments/break-canary", { seconds: 180 }, () =>
              "Canary assets now return 503. The next canary check will trigger automatic rollback.",
            )
          }
        >
          <span className={`dot ${canary ? "offline" : "online"}`} />
          {canary ? `Canary: 503 (${clock(canary.until - now)})` : "Canary: Healthy (Break)"}
        </button>
      )}
    </div>
  );
}
