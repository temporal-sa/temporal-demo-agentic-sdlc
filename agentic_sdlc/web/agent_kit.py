"""The Temporal Agent Kit Console UI, mounted inside the web server at ``/agent-kit/``.

Reuses ``temporal_agent_kit.web.create_agent_kit_app`` (and the prebuilt frontend bundled in the
``temporal-agent-kit`` wheel) with three adaptations for Agentic SDLC's multi-user slot model:

1. No Worker in the web pod: uses ``in_memory_registry_store`` instead of the kit's default
   ``AgentRegistryWorkflow`` worker, and shares the web server's Temporal client and UI URL.
2. Child agents on slot queues: pipeline agents (``PlannerAgent``, ``CoderAgent``,
   ``ReviewerAgent``) run as child Workflows on each browser's leased slot queue
   (``<slot queue>.gh.<run_id>.<role>``). ``/api/sessions`` lists this browser's slot's agents
   (including child Workflows) and hides other sessions' slots.
3. Read-only registry & slot scoping: every session-keyed API route checks the caller's leased
   slot prefix (answering 404 otherwise), and registry mutations are rejected so one browser
   can't alter the shared demo's agents.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import asdict
from typing import Any
from urllib.parse import parse_qs, unquote

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from temporalio.client import Client, WorkflowExecution, WorkflowExecutionStatus
from temporalio.service import RPCError, RPCStatusCode

from temporal_agent_kit.agent_protocol import TITLE_MEMO
from temporal_agent_kit.web.app import create_agent_kit_app
from temporal_agent_kit.web.memory_registry_store import InMemoryRegistryStore, in_memory_registry_store
from temporal_agent_kit.web.registry import (
    AgentDescriptor,
    AgentRegistration,
    Registrations,
    registered_agent,
)
from temporal_agent_kit.web.registry_store import RegistrySnapshot
from temporal_agent_kit.web.sessions import (
    DEFAULT_PAGE_SIZE,
    MAX_PAGE_SIZE,
    InvalidPageToken,
    Session,
    SessionPage,
    decoded_page_token,
    encoded_page_token,
    quoted,
)
from temporal_agent_kit.web.task_queue_status import describe_task_queue_workers

from agentic_sdlc import config
from agentic_sdlc.web import sessions

AGENTS: tuple[tuple[str, str, str, str], ...] = (
    (
        "planner",
        "PlannerAgent",
        "Planner",
        "Reads an issue and the repository, asks clarifying questions, triages feedback, and produces a parallelizable plan.",
    ),
    (
        "coder",
        "CoderAgent",
        "Coder",
        "Implements a subtask or diagnoses and fixes a breaking dependency bump on its own git branch.",
    ),
    (
        "reviewer",
        "ReviewerAgent",
        "Reviewer",
        "Reviews a pull request diff against the approved plan for correctness or security.",
    ),
)

_LABEL_BY_TYPE = {workflow_type: label for _, workflow_type, label, _ in AGENTS}
_REPLACED_ROUTES: set[tuple[str, str]] = {
    ("GET", "/api/agents"),
    ("POST", "/api/agents"),
    ("POST", "/api/agents/{key}/retire"),
    ("DELETE", "/api/agents/{key}"),
    ("POST", "/api/eval-suites"),
    ("POST", "/api/eval-suites/{key}/retire"),
    ("DELETE", "/api/eval-suites/{key}"),
    ("GET", "/api/sessions"),
    ("POST", "/api/sessions"),
    ("GET", "/api/sessions/{session_id:path}"),
}
_BODY_SESSION_PATHS = {"/api/approve", "/api/chat", "/api/messages", "/api/callback-result"}
_PATH_PREFIX_SESSION_PATHS = (
    "/api/status/",
    "/api/workflow-status/",
    "/api/agent-interface/",
)


def _runs_prefix(queue: str) -> str:
    return f"{queue}.gh."


def _temporal_workflows_url(temporal: Client) -> str:
    return f"{config.temporal_ui_url(temporal.namespace).rstrip('/')}/workflows"


def _seed_store() -> InMemoryRegistryStore:
    registrations = [
        AgentRegistration(key=key, workflow_type=wf_type, task_queue=config.TASK_QUEUE, label=label, description=desc)
        for key, wf_type, label, desc in AGENTS
    ]
    snapshot = RegistrySnapshot(agents={reg.key: registered_agent(reg) for reg in registrations})
    return InMemoryRegistryStore(snapshot)


async def _lease_for(request: Request, temporal: Client) -> sessions.Lease | None:
    return await sessions.find(temporal, sessions.load(request))


async def _to_session(execution: WorkflowExecution, prefix: str) -> Session | None:
    label = _LABEL_BY_TYPE.get(execution.workflow_type)
    if label is None:
        return None
    status = execution.status
    suffix = execution.id.removeprefix(prefix)
    run_part, sep, role_part = suffix.partition(".")
    if sep:
        title = f"{run_part} · {role_part}"
    else:
        title = await execution.memo_value(TITLE_MEMO, None, type_hint=str) or suffix
    return Session(
        workflow_id=execution.id,
        agent_workflow_type=execution.workflow_type,
        label=label,
        created_at=execution.start_time.timestamp(),
        execution_status=status.name if status is not None else "UNSPECIFIED",
        closed=status is not WorkflowExecutionStatus.RUNNING,
        title=title,
    )


def _session_dict(session: Session, temporal_workflows_url: str) -> dict[str, object]:
    return {**asdict(session), "temporal_workflows_url": temporal_workflows_url}


def _agent_descriptors(task_queue: str) -> list[AgentDescriptor]:
    return [
        AgentDescriptor(key=key, workflow_type=wf_type, task_queue=task_queue, label=label, description=desc)
        for key, wf_type, label, desc in AGENTS
    ]


def _drop_replaced_routes(kit_app: FastAPI) -> None:
    kept = []
    for route in kit_app.router.routes:
        if isinstance(route, APIRoute) and any((method, route.path) in _REPLACED_ROUTES for method in route.methods):
            continue
        kept.append(route)
    kit_app.router.routes[:] = kept


class _ScopedAgentKitASGI:
    """Pure ASGI wrapper around the mounted Agent Kit sub-app.

    Syncs the shared Temporal client and enforces session-slot scoping on every session-keyed API
    call without buffering SSE responses from ``/api/attach`` or ``/api/chat``.
    """

    def __init__(self, kit_app: FastAPI, get_temporal: Callable[[], Client], store: InMemoryRegistryStore) -> None:
        self._app = kit_app
        self._get_temporal = get_temporal
        self._store = store

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self._app(scope, receive, send)
            return

        temporal = self._get_temporal()
        self._app.state.temporal = temporal
        self._app.state.temporal_workflows_url = _temporal_workflows_url(temporal)
        self._app.state.registry_store = self._store

        path = self._subpath(scope)
        method = scope.get("method", "GET").upper()

        target_id, replay_receive = await self._extract_target_id(scope, path, method, receive)
        if target_id is not None:
            request = Request(scope)
            lease = await _lease_for(request, temporal)
            if lease is None or not target_id.startswith(_runs_prefix(lease.queue)):
                response = JSONResponse(status_code=404, content={"detail": f"No session {target_id!r}."})
                await response(scope, replay_receive, send)
                return

        await self._app(scope, replay_receive, send)

    @staticmethod
    def _subpath(scope: dict[str, Any]) -> str:
        root_path = scope.get("root_path", "")
        path = scope.get("path", "")
        if root_path and path.startswith(root_path):
            return path[len(root_path):] or "/"
        return path

    async def _extract_target_id(
        self, scope: dict[str, Any], path: str, method: str, receive: Any
    ) -> tuple[str | None, Any]:
        if path == "/api/attach":
            qs = parse_qs(scope.get("query_string", b"").decode("latin-1"))
            return (qs.get("session_id", [""])[0] or ""), receive

        for prefix in _PATH_PREFIX_SESSION_PATHS:
            if path.startswith(prefix):
                return unquote(path[len(prefix):]), receive

        if method == "POST" and path.startswith("/api/sessions/") and path.endswith("/close"):
            inner = path[len("/api/sessions/"):-len("/close")]
            return unquote(inner), receive

        if method == "POST" and path in _BODY_SESSION_PATHS:
            body = bytearray()
            while True:
                message = await receive()
                body.extend(message.get("body", b""))
                if not message.get("more_body", False):
                    break
            raw = bytes(body)
            sent = False

            async def replay() -> dict[str, Any]:
                nonlocal sent
                if not sent:
                    sent = True
                    return {"type": "http.request", "body": raw, "more_body": False}
                return await receive()

            try:
                parsed = json.loads(raw) if raw else {}
            except ValueError:
                return None, replay
            session_id = parsed.get("session_id") if isinstance(parsed, dict) else None
            return (session_id if isinstance(session_id, str) else ""), replay

        return None, receive


def build_agent_kit_asgi(get_temporal: Callable[[], Client]) -> _ScopedAgentKitASGI:
    """Build the mounted Agent Kit Console ASGI app backed by ``get_temporal``."""
    store = _seed_store()
    kit_app = create_agent_kit_app(
        registry_store=in_memory_registry_store(store),
        registrations=Registrations(),
        large_payload_offload=None,
    )
    _drop_replaced_routes(kit_app)

    @kit_app.get("/api/agents")
    async def list_agents(request: Request):
        temporal = get_temporal()
        lease = await _lease_for(request, temporal)
        queue = lease.queue if lease else config.TASK_QUEUE
        descriptors = _agent_descriptors(queue)
        workers = await describe_task_queue_workers(temporal, (queue,))
        worker_status = asdict(workers.for_task_queue(queue))
        content = {
            "agents": [
                {**asdict(agent), "init_data": None, "worker": worker_status}
                for agent in descriptors
            ]
        }
        return JSONResponse(content=content, headers={"Cache-Control": "no-store"})

    @kit_app.get("/api/sessions")
    async def list_sessions_route(
        request: Request,
        page_size: int = Query(DEFAULT_PAGE_SIZE, ge=1, le=MAX_PAGE_SIZE),
        page_token: str | None = None,
    ):
        temporal = get_temporal()
        lease = await _lease_for(request, temporal)
        workflows_url = _temporal_workflows_url(temporal)
        if lease is None:
            return JSONResponse(
                content={"sessions": [], "next_page_token": None},
                headers={"Cache-Control": "no-store"},
            )
        prefix = _runs_prefix(lease.queue)
        wf_types = ", ".join(quoted(wf_type) for _, wf_type, _, _ in AGENTS)
        query = f"WorkflowType IN ({wf_types}) AND WorkflowId STARTS_WITH {quoted(prefix)}"
        executions = temporal.list_workflows(
            query,
            page_size=min(max(page_size, 1), MAX_PAGE_SIZE),
            next_page_token=decoded_page_token(page_token),
        )
        try:
            await executions.fetch_next_page()
        except RPCError as exc:
            if page_token is not None and exc.status == RPCStatusCode.INVALID_ARGUMENT:
                raise InvalidPageToken("page_token is not a page token this server returned.") from exc
            raise
        items: list[Session] = []
        for execution in executions.current_page or []:
            if execution.start_time.timestamp() < lease.state.claimed_at:
                continue
            if (session := await _to_session(execution, prefix)) is not None:
                items.append(session)
        page = SessionPage(sessions=items, next_page_token=encoded_page_token(executions.next_page_token))
        return JSONResponse(
            content={
                "sessions": [_session_dict(s, workflows_url) for s in page.sessions],
                "next_page_token": page.next_page_token,
            },
            headers={"Cache-Control": "no-store"},
        )

    @kit_app.get("/api/sessions/{session_id:path}")
    async def get_session_route(session_id: str, request: Request):
        temporal = get_temporal()
        lease = await _lease_for(request, temporal)
        if lease is None or not session_id.startswith(_runs_prefix(lease.queue)):
            raise HTTPException(status_code=404, detail=f"No session {session_id!r}.")
        try:
            execution = await temporal.get_workflow_handle(session_id).describe()
        except RPCError as exc:
            if exc.status == RPCStatusCode.NOT_FOUND:
                raise HTTPException(status_code=404, detail=f"No session {session_id!r}.") from None
            raise
        if execution.start_time.timestamp() < lease.state.claimed_at:
            raise HTTPException(status_code=404, detail=f"No session {session_id!r}.")
        session = await _to_session(execution, _runs_prefix(lease.queue))
        if session is None:
            raise HTTPException(status_code=404, detail=f"No session {session_id!r}.")
        return JSONResponse(
            content=_session_dict(session, _temporal_workflows_url(temporal)),
            headers={"Cache-Control": "no-store"},
        )

    @kit_app.post("/api/sessions")
    async def create_session_disabled():
        raise HTTPException(
            status_code=409,
            detail="Agents in Agentic SDLC are started by pipeline runs. Start a scenario from the main console to launch them.",
        )

    async def _readonly_registry():
        raise HTTPException(status_code=403, detail="The Agentic SDLC agent registry is read-only.")

    kit_app.add_api_route("/api/agents", _readonly_registry, methods=["POST"])
    kit_app.add_api_route("/api/agents/{key}/retire", _readonly_registry, methods=["POST"])
    kit_app.add_api_route("/api/agents/{key}", _readonly_registry, methods=["DELETE"])
    kit_app.add_api_route("/api/eval-suites", _readonly_registry, methods=["POST"])
    kit_app.add_api_route("/api/eval-suites/{key}/retire", _readonly_registry, methods=["POST"])
    kit_app.add_api_route("/api/eval-suites/{key}", _readonly_registry, methods=["DELETE"])

    return _ScopedAgentKitASGI(kit_app, get_temporal, store)
