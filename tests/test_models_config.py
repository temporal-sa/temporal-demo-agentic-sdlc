"""Model allowlist, default role assignments, and cost-saving provider settings."""

from __future__ import annotations

from agentic_sdlc.agents.registry import DEFAULT_ALLOWLIST, settings_for
from agentic_sdlc.models import ModelChoice, RoleModels


def test_default_role_models_alternate_sonnet_and_hydrogen():
    roles = RoleModels()
    assert roles.planner == ModelChoice(provider="anthropic", model="claude-sonnet-5-5")
    assert roles.coder == ModelChoice(provider="google", model="gemini-4-hydrogen")
    assert roles.reviewer == ModelChoice(provider="anthropic", model="claude-sonnet-5-5")
    assert roles.security == ModelChoice(provider="google", model="gemini-4-hydrogen")


def test_role_models_deserializes_legacy_payload_without_security_field():
    legacy = RoleModels.model_validate({
        "planner": {"provider": "anthropic", "model": "claude-sonnet-5-5"},
        "coder": {"provider": "google", "model": "gemini-4-hydrogen"},
        "reviewer": {"provider": "anthropic", "model": "claude-sonnet-5-5"},
    })
    assert legacy.security == ModelChoice(provider="google", model="gemini-4-hydrogen")


def test_default_allowlist_leads_with_sonnet_and_hydrogen():
    assert DEFAULT_ALLOWLIST["anthropic"][0] == "claude-sonnet-5-5"
    assert DEFAULT_ALLOWLIST["google"][0] == "gemini-4-hydrogen"
    assert "gemini-3.6-flash" not in DEFAULT_ALLOWLIST["google"]


def test_provider_settings_enable_caching_and_thoughts():
    anthropic_cfg = settings_for(ModelChoice(provider="anthropic", model="claude-sonnet-5-5"))
    assert anthropic_cfg["anthropic_cache_instructions"] is True
    assert anthropic_cfg["anthropic_cache_tool_definitions"] is True
    assert anthropic_cfg["anthropic_cache_messages"] is True

    google_cfg = settings_for(ModelChoice(provider="google", model="gemini-4-hydrogen"))
    assert google_cfg["google_thinking_config"] == {"include_thoughts": True, "thinking_level": "MEDIUM"}
