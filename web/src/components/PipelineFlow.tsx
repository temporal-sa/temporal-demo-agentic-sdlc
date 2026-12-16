// Simplified single-row pipeline flow diagram: each agent is a single entry that surfaces
// inline "Waiting on Human" state when paused on GitHub, connected with plain lines (no
// arrowheads), with direct "Kit Console ↗" links straight into each agent's Agent Kit session.

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  agentKitLink,
  ago,
  explainFailure,
  temporalLink,
  type AgentRef,
  type Retry,
  type RunState,
  type Step,
} from "../api";

type RoleKind = "agent" | "sys";

type PhaseChip = { label: string; state: "done" | "now" | "wait" | "" };

interface FlowNodeModel {
  id: string;
  /** Underlying step key synced to Workflow Code & focus selection. */
  stepKey: string;
  /** All underlying step keys represented by this node (for selection matching). */
  keys: string[];
  label: string;
  role: RoleKind;
  status: string;
  duration: string;
  retry?: Retry;
  waitLabel?: string;
  subtitle?: string;
  phases?: PhaseChip[];
  detail: string;
  agent?: AgentRef;
  faulty?: boolean;
  stackChild?: boolean;
  detour?: boolean;
}

interface EdgeSpec {
  id: string;
  from: string;
  to: string;
  kind: "h" | "v" | "detour-loop" | "detour-pair" | "rollback";
  /** For detour-loop: target node to loop back into. */
  loopBackTo?: string;
  status: string;
}

/** Steps that only appear in the verbose Steps tab when the run actually takes them. */
export function hiddenUntilUsed(s: Step): boolean {
  const unused = s.status === "pending" || s.status === "skipped";
  if (["gate:budget", "feedback", "adjust", "rollback"].includes(s.key)) return unused;
  return s.key === "gate:clarify" && s.status === "skipped";
}

function effectiveStatus(step: Step | undefined, retry: Retry | undefined, closed: boolean): string {
  if (!step) return "pending";
  if (!closed && retry) return "retrying";
  // Never leave a step looking active/waiting once the Temporal Workflow execution is closed.
  if (closed && (step.status === "active" || step.status === "waiting" || step.status === "retrying")) {
    return "completed";
  }
  return step.status;
}

function stepDuration(steps: (Step | undefined)[], now: number, status: string, closed: boolean): string {
  const started = steps.map((s) => s?.started_at).filter((t): t is number => typeof t === "number");
  if (started.length === 0) return "";
  const minStart = Math.min(...started);
  const ended = steps.map((s) => s?.ended_at).filter((t): t is number => typeof t === "number");
  const isLive = !closed && (status === "active" || status === "waiting" || status === "retrying");
  if (isLive) return ago(now - minStart);
  if (ended.length > 0) return ago(Math.max(...ended) - minStart);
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

function statusGlyph(status: string, id: string): string {
  if (id === "rollback") return "↺";
  if (status === "completed") return "✓";
  if (status === "failed") return "!";
  if (status === "skipped") return "–";
  if (status === "waiting") return "⏸";
  return "";
}

function findLatestAgent(agents: AgentRef[], baseRole: string): AgentRef | undefined {
  for (let i = agents.length - 1; i >= 0; i--) {
    const a = agents[i];
    if (a.role === baseRole || a.role.startsWith(`${baseRole}-r`)) return a;
  }
  return undefined;
}

function findLaneAgent(agents: AgentRef[], laneId: string): AgentRef | undefined {
  for (let i = agents.length - 1; i >= 0; i--) {
    if (agents[i].lane === laneId) return agents[i];
  }
  return findLatestAgent(agents, `coder-${laneId}`);
}

function firstRetry(keys: string[], retries: Map<string, Retry>): Retry | undefined {
  for (const k of keys) {
    const r = retries.get(k);
    if (r) return r;
  }
  return undefined;
}

function combinedStatus(
  steps: (Step | undefined)[],
  retries: Map<string, Retry>,
  closed: boolean,
): string {
  const present = steps.filter((s): s is Step => Boolean(s));
  if (present.length === 0) return "pending";
  const statuses = present.map((s) => effectiveStatus(s, retries.get(s.key), closed));
  if (statuses.includes("retrying")) return "retrying";
  if (statuses.includes("waiting")) return "waiting";
  if (statuses.includes("active")) return "active";
  if (statuses.includes("failed")) return "failed";
  if (statuses.some((st) => st === "completed") && statuses.every((st) => st === "completed" || st === "skipped")) {
    return "completed";
  }
  if (statuses.every((st) => st === "skipped")) return "skipped";
  return "pending";
}

function edgeStatus(fromSt: string, toSt: string, isRollback?: boolean): string {
  if (isRollback) return "rollback";
  if (toSt === "active") return "active";
  if (toSt === "retrying") return "retrying";
  if (toSt === "waiting") return "waiting";
  if (toSt === "failed") return "failed";
  if (fromSt === "completed" && toSt !== "pending") return "completed";
  return "idle";
}

function modelShort(model: string | undefined): string {
  if (!model) return "";
  const idx = model.indexOf(":");
  return idx >= 0 ? model.slice(idx + 1) : model;
}

function issueNum(url: string | null): string {
  const n = url?.split("/").pop();
  return n ? `#${n}` : "GitHub";
}

interface FlowGraph {
  columns: Array<
    | { kind: "node"; node: FlowNodeModel }
    | { kind: "stack"; id: string; label: string; variant: "coders" | "review"; nodes: FlowNodeModel[] }
  >;
  detours: Array<{ colStart: number; colEnd: number; alignStart?: boolean; node: FlowNodeModel }>;
  edges: EdgeSpec[];
  allNodes: FlowNodeModel[];
  completedStages: number;
  totalStages: number;
}

function buildIssueFlow(
  run: RunState,
  retries: Map<string, Retry>,
  faulty: Set<string> | undefined,
  closed: boolean,
  now: number,
): FlowGraph {
  const byKey = new Map(run.steps.map((s) => [s.key, s]));
  const step = (k: string) => byKey.get(k);
  const stOf = (k: string) => effectiveStatus(step(k), retries.get(k), closed);

  const issueRef = issueNum(run.issue_url);
  const prRef = issueNum(run.pr_url);

  // 1. Issue
  const issueStep = step("issue");
  const issueSt = stOf("issue");
  const issueNode: FlowNodeModel = {
    id: "issue",
    stepKey: "issue",
    keys: ["issue"],
    label: "Issue",
    role: "sys",
    status: issueSt,
    duration: stepDuration([issueStep], now, issueSt, closed),
    subtitle: run.issue_url ? `Issue ${issueRef}` : undefined,
    detail: issueStep?.detail || issueStep?.note || "Waiting to claim GitHub issue.",
  };

  // 2. Planner Agent (single entry folding clarify + gate:clarify + plan + gate:plan)
  const clarifyS = step("clarify");
  const gateClarifyS = step("gate:clarify");
  const planS = step("plan");
  const gatePlanS = step("gate:plan");
  const plannerSteps = [clarifyS, gateClarifyS, planS, gatePlanS];
  const plannerKeys = ["clarify", "gate:clarify", "plan", "gate:plan"];
  const plannerSt = combinedStatus(plannerSteps, retries, closed);
  const plannerRetry = firstRetry(plannerKeys, retries);
  const plannerAgent = findLatestAgent(run.agents, "planner");

  const clarifySt = stOf("clarify");
  const gateClarifySt = stOf("gate:clarify");
  const planSt = stOf("plan");
  const gatePlanSt = stOf("gate:plan");

  let plannerFocusKey = "plan";
  let plannerWaitLabel: string | undefined;
  let plannerSub: string | undefined;
  let plannerDetail = planS?.detail || clarifyS?.detail || "Reads the issue and drafts a parallel plan.";

  if (gateClarifySt === "waiting") {
    plannerFocusKey = "gate:clarify";
    plannerWaitLabel = "Waiting on Human";
    plannerSub = `Clarifying questions on ${issueRef}`;
    plannerDetail = gateClarifyS?.detail || `Planner Agent asked clarifying questions on Issue ${issueRef}.`;
  } else if (gatePlanSt === "waiting") {
    plannerFocusKey = "gate:plan";
    plannerWaitLabel = "Waiting on Human";
    plannerSub = `Approve plan on ${issueRef}`;
    plannerDetail = gatePlanS?.detail || `Waiting for \`approve\` on Issue ${issueRef} to start coding.`;
  } else if (clarifySt === "active" || clarifySt === "retrying") {
    plannerFocusKey = "clarify";
    plannerSub = "Asking questions…";
    plannerDetail = clarifyS?.detail || "Reading repository to check for ambiguities.";
  } else if (planSt === "active" || planSt === "retrying") {
    plannerFocusKey = "plan";
    plannerSub = "Drafting plan…";
    plannerDetail = planS?.detail || "Breaking the issue into parallel coding subtasks.";
  } else if (plannerSt === "completed") {
    plannerFocusKey = "plan";
    const n = run.plan?.subtasks.length;
    plannerSub = n ? `${n}-subtask plan approved` : "Plan approved";
    plannerDetail = planS?.detail || gatePlanS?.detail || "Plan approved on GitHub.";
  } else if (clarifySt === "pending") {
    plannerFocusKey = "clarify";
  }

  const clarifyPhase: PhaseChip["state"] =
    gateClarifySt === "waiting"
      ? "wait"
      : clarifySt === "active" || clarifySt === "retrying"
        ? "now"
        : clarifySt === "completed" && (gateClarifySt === "completed" || gateClarifySt === "skipped")
          ? "done"
          : "";
  const planPhase: PhaseChip["state"] =
    planSt === "active" || planSt === "retrying" ? "now" : planSt === "completed" ? "done" : "";
  const approvePhase: PhaseChip["state"] =
    gatePlanSt === "waiting" ? "wait" : gatePlanSt === "completed" ? "done" : "";

  const plannerNode: FlowNodeModel = {
    id: "planner",
    stepKey: plannerFocusKey,
    keys: plannerKeys,
    label: "Planner Agent",
    role: "agent",
    status: plannerSt,
    duration: stepDuration(plannerSteps, now, plannerSt, closed),
    retry: !closed ? plannerRetry : undefined,
    waitLabel: plannerWaitLabel,
    subtitle: plannerSub,
    phases: [
      { label: "Clarify", state: clarifyPhase },
      { label: "Plan", state: planPhase },
      { label: "Approve", state: approvePhase },
    ],
    detail: plannerDetail,
    agent: plannerAgent,
  };

  // 3. Parallel Coders column (or single placeholder before plan creates lanes)
  const buildStep = step("build");
  const buildSt = stOf("build");
  const lanes = run.steps.filter((s) => s.lane && s.key.startsWith("code:"));
  const coderNodes: FlowNodeModel[] =
    lanes.length > 0
      ? lanes.map((lane) => {
          const retry = retries.get(lane.key);
          const st = effectiveStatus(lane, retry, closed);
          const agent = lane.lane ? findLaneAgent(run.agents, lane.lane) : undefined;
          return {
            id: lane.key,
            stepKey: lane.key,
            keys: [lane.key],
            label: lane.label,
            role: "agent",
            status: st,
            duration: stepDuration([lane], now, st, closed),
            retry: !closed ? retry : undefined,
            subtitle:
              !closed && retry
                ? `Retry #${retry.attempt}`
                : lane.detail || modelShort(agent?.model) || (st === "active" ? "Working on branch…" : undefined),
            detail: lane.detail || lane.note || (st === "pending" ? "Waiting for approved plan." : "Coding subtask on isolated branch."),
            agent,
            stackChild: true,
          };
        })
      : [
          {
            id: "build",
            stepKey: "build",
            keys: ["build"],
            label: "Coding Agents",
            role: "agent",
            status: buildSt,
            duration: stepDuration([buildStep], now, buildSt, closed),
            subtitle: buildSt === "pending" ? "Awaiting plan" : buildStep?.detail || "Building in parallel…",
            detail: buildStep?.detail || "Fans out one Coding Agent per approved subtask in parallel.",
          },
        ];

  // 4. Pull Request
  const prStep = step("pr");
  const prSt = stOf("pr");
  const prNode: FlowNodeModel = {
    id: "pr",
    stepKey: "pr",
    keys: ["pr"],
    label: "Pull Request",
    role: "sys",
    status: prSt,
    duration: stepDuration([prStep], now, prSt, closed),
    subtitle: run.pr_url ? `PR ${prRef}` : undefined,
    detail: prStep?.detail || "Integrates coder branches and opens a pull request.",
  };

  // 5. Reviewers (v1: single Code Reviewer; v2: stacked Code Reviewer -> Security Reviewer)
  const reviewStep = step("review");
  const reviewSt = stOf("review");
  const reviewRetry = retries.get("review");
  const qualityAgent = findLatestAgent(run.agents, "reviewer-quality");
  const hasSecurity = byKey.has("security");

  const reviewNode: FlowNodeModel = {
    id: "review",
    stepKey: "review",
    keys: ["review"],
    label: "Code Reviewer",
    role: "agent",
    status: reviewSt,
    duration: stepDuration([reviewStep], now, reviewSt, closed),
    retry: !closed ? reviewRetry : undefined,
    subtitle: reviewStep?.detail || (reviewSt === "active" ? "Reviewing PR diff…" : undefined),
    detail: reviewStep?.detail || "Reviews the pull request diff against acceptance criteria.",
    agent: qualityAgent,
    stackChild: hasSecurity,
  };

  const securityStep = step("security");
  const securitySt = stOf("security");
  const securityRetry = retries.get("security");
  const securityAgent = findLatestAgent(run.agents, "reviewer-security");
  const securityNode: FlowNodeModel | null = hasSecurity
    ? {
        id: "security",
        stepKey: "security",
        keys: ["security"],
        label: "Security Reviewer",
        role: "agent",
        status: securitySt,
        duration: stepDuration([securityStep], now, securitySt, closed),
        retry: !closed ? securityRetry : undefined,
        subtitle: securityStep?.detail || (securitySt === "active" ? "Auditing diff…" : undefined),
        detail: securityStep?.detail || "Pipeline v2 security audit of the PR diff.",
        agent: securityAgent,
        stackChild: true,
      }
    : null;

  // 6. Merge (folds gate:merge + merge)
  const gateMergeS = step("gate:merge");
  const mergeS = step("merge");
  const gateMergeSt = stOf("gate:merge");
  const mergeSt = stOf("merge");
  const mergeGroupSt = combinedStatus([gateMergeS, mergeS], retries, closed);
  const mergeNode: FlowNodeModel = {
    id: "merge",
    stepKey: gateMergeSt === "waiting" || gateMergeSt === "active" ? "gate:merge" : "merge",
    keys: ["gate:merge", "merge"],
    label: "Merge",
    role: "sys",
    status: mergeGroupSt,
    duration: stepDuration([gateMergeS, mergeS], now, mergeGroupSt, closed),
    waitLabel: gateMergeSt === "waiting" ? "Waiting on Human" : undefined,
    subtitle:
      gateMergeSt === "waiting"
        ? `PR ${prRef} review window`
        : mergeSt === "completed"
          ? "Merged"
          : undefined,
    detail:
      (gateMergeSt === "waiting" ? gateMergeS?.detail : mergeS?.detail || gateMergeS?.detail) ||
      "PR review window, then merges into the deployment branch.",
  };

  // 7. Staging (folds staging + gate:production)
  const stagingS = step("staging");
  const gateProdS = step("gate:production");
  const stagingOnlySt = stOf("staging");
  const gateProdSt = stOf("gate:production");
  const stagingGroupSt = combinedStatus([stagingS, gateProdS], retries, closed);
  const stagingNode: FlowNodeModel = {
    id: "staging",
    stepKey: gateProdSt === "waiting" || gateProdSt === "active" ? "gate:production" : "staging",
    keys: ["staging", "gate:production"],
    label: "Staging",
    role: "sys",
    status: stagingGroupSt,
    duration: stepDuration([stagingS, gateProdS], now, stagingGroupSt, closed),
    waitLabel: gateProdSt === "waiting" ? "Waiting on Human" : undefined,
    subtitle:
      gateProdSt === "waiting"
        ? `Approve prod on ${issueRef}`
        : stagingOnlySt === "active"
          ? "Deploying & checking…"
          : gateProdSt === "completed"
            ? "Approved"
            : undefined,
    detail:
      (gateProdSt === "waiting" ? gateProdS?.detail : stagingS?.detail || gateProdS?.detail) ||
      "Deploys to staging, runs health checks, then waits for production approval.",
  };

  // 8. Canary Bake
  const canaryS = step("canary");
  const canarySt = stOf("canary");
  const canaryNode: FlowNodeModel = {
    id: "canary",
    stepKey: "canary",
    keys: ["canary"],
    label: "Canary Bake",
    role: "sys",
    status: canarySt,
    duration: stepDuration([canaryS], now, canarySt, closed),
    subtitle: canaryS?.detail || (canarySt === "active" ? "Monitoring canary…" : undefined),
    detail: canaryS?.detail || "Shifts canary traffic and checks health before full promotion.",
    faulty: Boolean(faulty?.has("canary")),
  };

  // 9. Shipped (done)
  const doneS = step("done");
  const doneSt = stOf("done");
  const doneNode: FlowNodeModel = {
    id: "done",
    stepKey: "done",
    keys: ["done"],
    label: "Shipped",
    role: "sys",
    status: doneSt,
    duration: stepDuration([doneS], now, doneSt, closed),
    detail: doneS?.detail || "Promotes to production and reports back on the GitHub issue.",
  };

  const columns: FlowGraph["columns"] = [
    { kind: "node", node: issueNode },
    { kind: "node", node: plannerNode },
    lanes.length > 0
      ? {
          kind: "stack",
          id: "coders",
          label: `Parallel Coders (${lanes.length})`,
          variant: "coders",
          nodes: coderNodes,
        }
      : { kind: "node", node: coderNodes[0] },
    { kind: "node", node: prNode },
    securityNode
      ? {
          kind: "stack",
          id: "review-v2",
          label: "Review · Pipeline v2",
          variant: "review",
          nodes: [reviewNode, securityNode],
        }
      : { kind: "node", node: reviewNode },
    { kind: "node", node: mergeNode },
    { kind: "node", node: stagingNode },
    { kind: "node", node: canaryNode },
    { kind: "node", node: doneNode },
  ];

  // Edges for main flow
  const edges: EdgeSpec[] = [];
  edges.push({ id: "issue->planner", from: "issue", to: "planner", kind: "h", status: edgeStatus(issueSt, plannerSt) });
  for (const c of coderNodes) {
    edges.push({ id: `planner->${c.id}`, from: "planner", to: c.id, kind: "h", status: edgeStatus(plannerSt, c.status) });
    edges.push({ id: `${c.id}->pr`, from: c.id, to: "pr", kind: "h", status: edgeStatus(c.status, prSt) });
  }
  edges.push({ id: "pr->review", from: "pr", to: "review", kind: "h", status: edgeStatus(prSt, reviewSt) });
  if (securityNode) {
    edges.push({ id: "review->security", from: "review", to: "security", kind: "v", status: edgeStatus(reviewSt, securitySt) });
    edges.push({ id: "security->merge", from: "security", to: "merge", kind: "h", status: edgeStatus(securitySt, mergeGroupSt) });
  } else {
    edges.push({ id: "review->merge", from: "review", to: "merge", kind: "h", status: edgeStatus(reviewSt, mergeGroupSt) });
  }
  edges.push({ id: "merge->staging", from: "merge", to: "staging", kind: "h", status: edgeStatus(mergeGroupSt, stagingGroupSt) });
  edges.push({ id: "staging->canary", from: "staging", to: "canary", kind: "h", status: edgeStatus(stagingGroupSt, canarySt) });
  edges.push({ id: "canary->done", from: "canary", to: "done", kind: "h", status: edgeStatus(canarySt, doneSt) });

  // Conditional detours (only shown once taken)
  const detours: FlowGraph["detours"] = [];
  const fbS = step("feedback");
  if (fbS && !hiddenUntilUsed(fbS)) {
    const fbSt = stOf("feedback");
    const fbAgent = findLatestAgent(run.agents, "coder-integration") ?? findLatestAgent(run.agents, "coder");
    const fbNode: FlowNodeModel = {
      id: "feedback",
      stepKey: "feedback",
      keys: ["feedback"],
      label: "PR Feedback Coder",
      role: "agent",
      status: fbSt,
      duration: stepDuration([fbS], now, fbSt, closed),
      retry: !closed ? retries.get("feedback") : undefined,
      subtitle: fbS.detail || "Addressing PR comments",
      detail: fbS.detail || "Coding agent addresses comments on the pull request.",
      agent: fbAgent,
      detour: true,
    };
    detours.push({ colStart: 5, colEnd: 7, node: fbNode });
    edges.push({
      id: "merge->feedback",
      from: "merge",
      to: "feedback",
      loopBackTo: securityNode ? "security" : "review",
      kind: "detour-loop",
      status: fbSt === "active" || fbSt === "completed" ? "active" : "idle",
    });
  }

  const adjS = step("adjust");
  if (adjS && !hiddenUntilUsed(adjS)) {
    const adjSt = stOf("adjust");
    const adjAgent = findLatestAgent(run.agents, "coder-staging");
    const adjNode: FlowNodeModel = {
      id: "adjust",
      stepKey: "adjust",
      keys: ["adjust"],
      label: "Staging Coder",
      role: "agent",
      status: adjSt,
      duration: stepDuration([adjS], now, adjSt, closed),
      retry: !closed ? retries.get("adjust") : undefined,
      subtitle: adjS.detail || "Adjusting staging",
      detail: adjS.detail || "Coding agent adjusts what people saw on staging.",
      agent: adjAgent,
      detour: true,
    };
    detours.push({ colStart: 7, colEnd: 8, node: adjNode });
    edges.push({
      id: "staging->adjust",
      from: "staging",
      to: "adjust",
      kind: "detour-pair",
      status: adjSt === "active" || adjSt === "completed" ? "active" : "idle",
    });
  }

  const rbS = step("rollback");
  if (rbS && !hiddenUntilUsed(rbS)) {
    const rbSt = stOf("rollback");
    const rbNode: FlowNodeModel = {
      id: "rollback",
      stepKey: "rollback",
      keys: ["rollback"],
      label: "Rollback Saga",
      role: "sys",
      status: rbSt,
      duration: stepDuration([rbS], now, rbSt, closed),
      subtitle: rbS.detail || "Reverting merge & canary",
      detail: rbS.detail || "Stops canary traffic, opens a revert PR, and reopens the issue.",
      detour: true,
    };
    detours.push({ colStart: 8, colEnd: 10, alignStart: true, node: rbNode });
    edges.push({ id: "canary->rollback", from: "canary", to: "rollback", kind: "rollback", status: "rollback" });
  }

  const budgetS = step("gate:budget");
  if (budgetS && !hiddenUntilUsed(budgetS)) {
    const bSt = stOf("gate:budget");
    const bNode: FlowNodeModel = {
      id: "gate:budget",
      stepKey: "gate:budget",
      keys: ["gate:budget"],
      label: "Budget Guard",
      role: "sys",
      status: bSt,
      duration: stepDuration([budgetS], now, bSt, closed),
      waitLabel: bSt === "waiting" ? "Waiting on Human" : undefined,
      subtitle: budgetS.detail || "Reply /continue on GitHub",
      detail: budgetS.detail || "Run reached its model budget and paused for human confirmation.",
      detour: true,
    };
    detours.push({ colStart: 2, colEnd: 4, node: bNode });
  }

  const allNodes = [
    ...columns.flatMap((c) => (c.kind === "node" ? [c.node] : c.nodes)),
    ...detours.map((d) => d.node),
  ];

  const logical = [
    issueSt,
    plannerSt,
    lanes.length > 0
      ? coderNodes.every((c) => c.status === "completed")
        ? "completed"
        : "pending"
      : buildSt,
    prSt,
    reviewSt,
    ...(securityNode ? [securitySt] : []),
    mergeGroupSt,
    stagingGroupSt,
    canarySt,
    doneSt,
  ];
  const completedStages = logical.filter((st) => st === "completed" || st === "skipped").length;

  return { columns, detours, edges, allNodes, completedStages, totalStages: logical.length };
}

function buildLinearFlow(
  run: RunState,
  retries: Map<string, Retry>,
  closed: boolean,
  now: number,
): FlowGraph {
  const byKey = new Map(run.steps.map((s) => [s.key, s]));
  const step = (k: string) => byKey.get(k);
  const stOf = (k: string) => effectiveStatus(step(k), retries.get(k), closed);

  const mainNodes: FlowNodeModel[] = [];

  if (run.kind === "dependency") {
    const prS = step("pr");
    const testsS = step("tests");
    const diagS = step("diagnose");
    const fixS = step("fix");
    const explainS = step("explain");
    const reviewS = step("review");
    const convS = step("gate:conversation");

    const coderSt = combinedStatus([diagS, fixS], retries, closed);
    const diagSt = stOf("diagnose");
    const fixSt = stOf("fix");
    const coderAgent = findLatestAgent(run.agents, "coder");

    mainNodes.push(
      {
        id: "pr",
        stepKey: "pr",
        keys: ["pr"],
        label: "Pull Request",
        role: "sys",
        status: stOf("pr"),
        duration: stepDuration([prS], now, stOf("pr"), closed),
        subtitle: run.pr_url ? `PR ${issueNum(run.pr_url)}` : undefined,
        detail: prS?.detail || "Dependency-bump PR opened.",
      },
      {
        id: "tests",
        stepKey: "tests",
        keys: ["tests"],
        label: "Run Tests",
        role: "sys",
        status: stOf("tests"),
        duration: stepDuration([testsS], now, stOf("tests"), closed),
        subtitle: testsS?.detail || undefined,
        detail: testsS?.detail || "Runs the test suite against the bumped dependency.",
      },
      {
        id: "coder",
        stepKey: fixSt === "active" || fixSt === "retrying" || fixSt === "completed" ? "fix" : "diagnose",
        keys: ["diagnose", "fix"],
        label: "Coder Agent",
        role: "agent",
        status: coderSt,
        duration: stepDuration([diagS, fixS], now, coderSt, closed),
        retry: !closed ? firstRetry(["diagnose", "fix"], retries) : undefined,
        subtitle:
          diagSt === "active" || diagSt === "retrying"
            ? "Diagnosing failure…"
            : fixSt === "active" || fixSt === "retrying"
              ? "Adapting code…"
              : fixS?.detail || diagS?.detail || undefined,
        phases: [
          { label: "Diagnose", state: diagSt === "active" || diagSt === "retrying" ? "now" : diagSt === "completed" ? "done" : "" },
          { label: "Fix", state: fixSt === "active" || fixSt === "retrying" ? "now" : fixSt === "completed" ? "done" : "" },
        ],
        detail: (fixSt !== "pending" ? fixS?.detail : diagS?.detail) || "Diagnoses why the bump broke tests and fixes the code.",
        agent: coderAgent,
      },
      {
        id: "explain",
        stepKey: "explain",
        keys: ["explain"],
        label: "Rewrite PR",
        role: "sys",
        status: stOf("explain"),
        duration: stepDuration([explainS], now, stOf("explain"), closed),
        detail: explainS?.detail || "Rewrites the PR description to explain what broke and how it was fixed.",
      },
      {
        id: "review",
        stepKey: "review",
        keys: ["review"],
        label: "Code Reviewer",
        role: "agent",
        status: stOf("review"),
        duration: stepDuration([reviewS], now, stOf("review"), closed),
        retry: !closed ? retries.get("review") : undefined,
        subtitle: reviewS?.detail || undefined,
        detail: reviewS?.detail || "Reviews the upgrade fix and updates the required PR check.",
        agent: findLatestAgent(run.agents, "reviewer-quality"),
      },
      {
        id: "gate:conversation",
        stepKey: "gate:conversation",
        keys: ["gate:conversation"],
        label: "PR Comments",
        role: "sys",
        status: stOf("gate:conversation"),
        duration: stepDuration([convS], now, stOf("gate:conversation"), closed),
        waitLabel: stOf("gate:conversation") === "waiting" ? "Waiting on Human" : undefined,
        subtitle: stOf("gate:conversation") === "waiting" ? `Reply on PR ${issueNum(run.pr_url)}` : undefined,
        detail: convS?.detail || "Listens for follow-up comments on the PR.",
      },
    );
  } else {
    // PullRequestReview
    const prS = step("pr");
    const reviewS = step("review");
    const convS = step("gate:conversation");
    mainNodes.push(
      {
        id: "pr",
        stepKey: "pr",
        keys: ["pr"],
        label: "Pull Request",
        role: "sys",
        status: stOf("pr"),
        duration: stepDuration([prS], now, stOf("pr"), closed),
        subtitle: run.pr_url ? `PR ${issueNum(run.pr_url)}` : undefined,
        detail: prS?.detail || "Pull request opened.",
      },
      {
        id: "review",
        stepKey: "review",
        keys: ["review"],
        label: "Code Reviewer",
        role: "agent",
        status: stOf("review"),
        duration: stepDuration([reviewS], now, stOf("review"), closed),
        retry: !closed ? retries.get("review") : undefined,
        subtitle: reviewS?.detail || undefined,
        detail: reviewS?.detail || "Reviews the pull request and posts inline comments.",
        agent: findLatestAgent(run.agents, "reviewer-quality"),
      },
      {
        id: "gate:conversation",
        stepKey: "gate:conversation",
        keys: ["gate:conversation"],
        label: "PR Comments",
        role: "sys",
        status: stOf("gate:conversation"),
        duration: stepDuration([convS], now, stOf("gate:conversation"), closed),
        waitLabel: stOf("gate:conversation") === "waiting" ? "Waiting on Human" : undefined,
        subtitle: stOf("gate:conversation") === "waiting" ? `Reply on PR ${issueNum(run.pr_url)}` : undefined,
        detail: convS?.detail || "Listens for replies on the PR so a coding agent can address them.",
      },
    );
  }

  const columns: FlowGraph["columns"] = mainNodes.map((node) => ({ kind: "node", node }));
  const edges: EdgeSpec[] = [];
  for (let i = 0; i < mainNodes.length - 1; i++) {
    edges.push({
      id: `${mainNodes[i].id}->${mainNodes[i + 1].id}`,
      from: mainNodes[i].id,
      to: mainNodes[i + 1].id,
      kind: "h",
      status: edgeStatus(mainNodes[i].status, mainNodes[i + 1].status),
    });
  }

  const detours: FlowGraph["detours"] = [];
  const fbS = step("feedback");
  if (fbS && !hiddenUntilUsed(fbS)) {
    const fbSt = stOf("feedback");
    const fbNode: FlowNodeModel = {
      id: "feedback",
      stepKey: "feedback",
      keys: ["feedback"],
      label: "PR Feedback Coder",
      role: "agent",
      status: fbSt,
      duration: stepDuration([fbS], now, fbSt, closed),
      retry: !closed ? retries.get("feedback") : undefined,
      subtitle: fbS.detail || "Addressing PR comments",
      detail: fbS.detail || "Coding agent pushes requested changes to the PR branch.",
      agent: findLatestAgent(run.agents, "coder"),
      detour: true,
    };
    detours.push({ colStart: Math.max(1, mainNodes.length - 1), colEnd: mainNodes.length + 1, node: fbNode });
    edges.push({
      id: "conv->feedback",
      from: "gate:conversation",
      to: "feedback",
      loopBackTo: "review",
      kind: "detour-loop",
      status: fbSt === "active" || fbSt === "completed" ? "active" : "idle",
    });
  }

  const budgetS = step("gate:budget");
  if (budgetS && !hiddenUntilUsed(budgetS)) {
    const bSt = stOf("gate:budget");
    detours.push({
      colStart: 1,
      colEnd: 3,
      node: {
        id: "gate:budget",
        stepKey: "gate:budget",
        keys: ["gate:budget"],
        label: "Budget Guard",
        role: "sys",
        status: bSt,
        duration: stepDuration([budgetS], now, bSt, closed),
        waitLabel: bSt === "waiting" ? "Waiting on Human" : undefined,
        detail: budgetS.detail || "Paused at model budget.",
        detour: true,
      },
    });
  }

  const allNodes = [...mainNodes, ...detours.map((d) => d.node)];
  const completedStages = mainNodes.filter((n) => n.status === "completed" || n.status === "skipped").length;
  return { columns, detours, edges, allNodes, completedStages, totalStages: mainNodes.length };
}

interface DrawnEdge {
  id: string;
  d: string;
  cls: string;
}

export function PipelineFlow({
  run,
  selected,
  onSelect,
  retries,
  faulty,
  closed,
  now,
  temporalUi,
  agentRunIds,
}: {
  run: RunState;
  selected: string | null;
  onSelect: (key: string) => void;
  retries: Map<string, Retry>;
  faulty?: Set<string>;
  closed: boolean;
  now: number;
  temporalUi: string;
  agentRunIds: Record<string, string>;
}) {
  const graph = useMemo(
    () =>
      run.kind === "issue"
        ? buildIssueFlow(run, retries, faulty, closed, now)
        : buildLinearFlow(run, retries, closed, now),
    [run, retries, faulty, closed, now],
  );

  const canvasRef = useRef<HTMLDivElement>(null);
  const [svgState, setSvgState] = useState<{ w: number; h: number; paths: DrawnEdge[] }>({
    w: 0,
    h: 0,
    paths: [],
  });

  const measureEdges = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const cr = canvas.getBoundingClientRect();
    if (cr.width === 0 || cr.height === 0) return;

    const box = (id: string) => {
      const el = canvas.querySelector<HTMLElement>(`[data-flow-node="${CSS.escape(id)}"]`);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        l: r.left - cr.left,
        r: r.right - cr.left,
        t: r.top - cr.top,
        b: r.bottom - cr.top,
        cx: (r.left + r.right) / 2 - cr.left,
        cy: (r.top + r.bottom) / 2 - cr.top,
      };
    };

    const paths: DrawnEdge[] = [];
    for (const e of graph.edges) {
      const a = box(e.from);
      const b = box(e.to);
      if (!a || !b) continue;
      const cls = `flow-edge edge-${e.status}`;

      if (e.kind === "h") {
        const mid = (a.r + b.l) / 2;
        paths.push({
          id: e.id,
          d: `M ${a.r} ${a.cy} C ${mid} ${a.cy}, ${mid} ${b.cy}, ${b.l} ${b.cy}`,
          cls,
        });
      } else if (e.kind === "v") {
        paths.push({
          id: e.id,
          d: `M ${a.cx} ${a.b} L ${b.cx} ${b.t}`,
          cls,
        });
      } else if (e.kind === "rollback") {
        paths.push({
          id: e.id,
          d: `M ${a.cx} ${a.b} L ${a.cx} ${b.t}`,
          cls: "flow-edge edge-rollback",
        });
      } else if (e.kind === "detour-pair") {
        const dx = 18;
        paths.push({ id: `${e.id}-down`, d: `M ${a.cx + dx} ${a.b} L ${a.cx + dx} ${b.t}`, cls });
        paths.push({ id: `${e.id}-up`, d: `M ${a.cx - dx} ${b.t} L ${a.cx - dx} ${a.b}`, cls });
      } else if (e.kind === "detour-loop") {
        const back = e.loopBackTo ? box(e.loopBackTo) : null;
        paths.push({
          id: `${e.id}-in`,
          d: `M ${a.cx} ${a.b} L ${a.cx} ${b.cy - 8} Q ${a.cx} ${b.cy}, ${a.cx - 8} ${b.cy} L ${b.r} ${b.cy}`,
          cls,
        });
        if (back) {
          paths.push({
            id: `${e.id}-out`,
            d: `M ${b.l} ${b.cy} L ${back.cx + 8} ${b.cy} Q ${back.cx} ${b.cy}, ${back.cx} ${b.cy - 8} L ${back.cx} ${back.b}`,
            cls,
          });
        }
      }
    }

    setSvgState({ w: cr.width, h: cr.height, paths });
  }, [graph.edges]);

  useLayoutEffect(() => {
    measureEdges();
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ro = new ResizeObserver(() => measureEdges());
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [measureEdges]);

  const pct = Math.round((graph.completedStages / Math.max(1, graph.totalStages)) * 100);
  const focusedNode =
    graph.allNodes.find((n) => selected && n.keys.includes(selected)) ??
    graph.allNodes.find((n) => n.status === "waiting" || n.status === "active" || n.status === "retrying") ??
    graph.allNodes[0] ??
    null;

  const gridClass =
    run.kind === "issue"
      ? "flow-grid flow-grid-issue"
      : run.kind === "dependency"
        ? "flow-grid flow-grid-dependency"
        : "flow-grid flow-grid-review";

  const renderNode = (node: FlowNodeModel) => {
    const isSelected = Boolean(selected && node.keys.includes(selected));
    const hasKitSession = Boolean(node.role === "agent" && node.agent?.workflow_id);
    const cls = [
      "flow-node",
      `role-${node.role}`,
      `st-${node.status}`,
      node.stackChild ? "stack-child" : "",
      node.detour ? "detour-node" : "",
      node.faulty ? "faulty" : "",
      isSelected ? "selected" : "",
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <div
        key={node.id}
        data-flow-node={node.id}
        role="button"
        tabIndex={0}
        aria-pressed={isSelected}
        className={cls}
        onClick={() => onSelect(node.stepKey)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelect(node.stepKey);
          }
        }}
      >
        <div className="node-top">
          <span className={`stage-mark role-${node.role} st-${node.status}`} aria-hidden="true">
            {statusGlyph(node.status, node.id)}
          </span>
          <span className={`stage-role role-${node.role}`}>{node.role === "agent" ? "AGENT" : "SYS"}</span>
        </div>

        <div className="node-name" title={node.label}>
          {node.label}
        </div>

        {node.waitLabel && (
          <div className="human-wait-pill">
            <span className="hw-dot" aria-hidden="true" />
            <span>{node.waitLabel}</span>
          </div>
        )}

        {node.subtitle && (
          <div className="node-sub" title={node.subtitle}>
            {node.subtitle}
          </div>
        )}

        {node.phases && (
          <div className="substeps-mini" aria-label="Agent sub-phases">
            {node.phases.map((p, i) => (
              <span key={p.label} className="substep-item">
                {i > 0 && <span className="substep-sep">·</span>}
                <span className={p.state ? `ph-${p.state}` : ""}>
                  {p.label}
                  {p.state === "done" ? "✓" : ""}
                </span>
              </span>
            ))}
          </div>
        )}

        <div className="stage-foot">
          {node.retry && !closed ? (
            <span className="stage-retry">attempt {node.retry.attempt}</span>
          ) : node.duration ? (
            <span className="stage-dur">{node.duration}</span>
          ) : (
            <span className="stage-state">{node.status}</span>
          )}
        </div>

        {hasKitSession && node.agent && (
          <div className="node-kit-row">
            <a
              className="kit-chip"
              href={agentKitLink(node.agent.workflow_id)}
              target="_blank"
              rel="noreferrer"
              title={`Open ${node.agent.role} session in Agent Kit Console`}
              onClick={(e) => e.stopPropagation()}
            >
              Kit Console ↗
            </a>
          </div>
        )}
      </div>
    );
  };

  const titlePrefix =
    run.kind === "issue"
      ? "Issue to Production · Pipeline Flow"
      : run.kind === "dependency"
        ? "Dependency Repair · Pipeline Flow"
        : "Pull Request Review · Pipeline Flow";

  return (
    <div className={`rail-frame flow-frame ${closed ? "is-closed" : ""}`}>
      <div className="rail-head">
        <div className="rail-head-left">
          <span className="section-label" style={{ margin: 0 }}>
            {titlePrefix}
          </span>
          <span className="meta-chip">
            {graph.completedStages} / {graph.totalStages} complete
          </span>
        </div>
        <div className="rail-legend">
          <span className="legend-tag role-agent">AGENT</span>
          <span className="legend-tag role-sys">SYS</span>
          <span className="human-wait-pill legend-wait">
            <span className="hw-dot" aria-hidden="true" />
            Waiting on Human
          </span>
          <span className="muted-line">Click a node for Workflow Code · Kit Console ↗ opens the agent session</span>
        </div>
      </div>

      <div className="rail-progress" aria-hidden="true">
        <span style={{ width: `${pct}%` }} />
      </div>

      <div className="flow-canvas-scroll">
        <div className="flow-canvas" ref={canvasRef}>
          <svg
            className="flow-edges"
            viewBox={svgState.w && svgState.h ? `0 0 ${svgState.w} ${svgState.h}` : undefined}
            aria-hidden="true"
          >
            {svgState.paths.map((p) => (
              <path key={p.id} d={p.d} className={p.cls} />
            ))}
          </svg>

          <div className={gridClass}>
            {graph.columns.map((col) =>
              col.kind === "node" ? (
                <div key={col.node.id} className="flow-col">
                  {renderNode(col.node)}
                </div>
              ) : (
                <div key={col.id} className={`stack-group stack-${col.variant}`}>
                  <span className="stack-group-label">{col.label}</span>
                  {col.nodes.map(renderNode)}
                </div>
              ),
            )}
          </div>

          {graph.detours.length > 0 && (
            <div className={`${gridClass} flow-detours`}>
              {graph.detours.map((d) => (
                <div
                  key={d.node.id}
                  className={`detour-slot ${d.alignStart ? "align-start" : ""}`}
                  style={{ gridColumn: `${d.colStart} / ${d.colEnd}` }}
                >
                  {renderNode(d.node)}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {focusedNode && (
        <div
          className={`stage-detail-bar ${
            focusedNode.status === "waiting"
              ? "is-waiting"
              : focusedNode.role === "agent"
                ? "is-agent"
                : ""
          }`}
        >
          <span className={`status-pill ${statusPillClass(focusedNode.status)}`}>
            {focusedNode.status === "waiting" ? "WAITING ON HUMAN" : focusedNode.status}
          </span>
          <strong className="stage-detail-title">{focusedNode.label}</strong>
          {focusedNode.agent && (
            <span className="meta-chip">
              {focusedNode.agent.role} · {modelShort(focusedNode.agent.model)}
            </span>
          )}
          <span className="stage-detail-text">
            {focusedNode.retry && !closed
              ? `Attempt ${focusedNode.retry.attempt}: ${explainFailure(focusedNode.retry.last_failure)}`
              : focusedNode.detail}
          </span>
          {focusedNode.agent && (
            <div className="stage-detail-actions">
              <a
                className="btn-outline kit-cta"
                href={agentKitLink(focusedNode.agent.workflow_id)}
                target="_blank"
                rel="noreferrer"
              >
                Kit Console ↗
              </a>
              <a
                className="btn-outline"
                href={temporalLink(
                  temporalUi,
                  focusedNode.agent.workflow_id,
                  agentRunIds[focusedNode.agent.workflow_id],
                )}
                target="_blank"
                rel="noreferrer"
              >
                Temporal ↗
              </a>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
