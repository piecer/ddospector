"""Single-process draft store. No execution store or multiprocess guarantee."""

import json
import os
import stat
import tempfile
from collections.abc import Callable
from contextlib import suppress
from copy import deepcopy
from datetime import UTC, datetime
from pathlib import Path
from threading import RLock
from uuid import uuid4
from weakref import WeakValueDictionary

from .catalog import SAFETY_RULES, SKILL_CATALOG_VERSION, initial_workspace, localized
from .encoding import strict_json
from .errors import DraftError
from .models import (
    AgentProfile,
    AgentProfileInput,
    AISettingsInput,
    AISettingsSnapshot,
    AuditEvent,
    Campaign,
    CampaignInput,
    DraftState,
    LegacyDraftState,
    McpServer,
    McpServerInput,
    Skill,
    SkillInput,
    Target,
    TargetInput,
)
from .validation import canonical_http_endpoint, checked_text

MAX_STATE_BYTES = 16 * 1024 * 1024
_LOCKS = WeakValueDictionary()
_LOCKS_GUARD = RLock()


def timestamp() -> str:
    return datetime.now(UTC).isoformat()


class DraftStore:
    def __init__(self, path: Path):
        self.path = path.parent.resolve() / path.name
        with _LOCKS_GUARD:
            lock = _LOCKS.get(str(self.path))
            if lock is None:
                lock = RLock()
                _LOCKS[str(self.path)] = lock
            self.lock = lock

    def _read_payload(self) -> object | None:
        try:
            descriptor = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return None
        except OSError:
            raise DraftError("STATE_UNAVAILABLE") from None
        try:
            with os.fdopen(descriptor, "rb") as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_STATE_BYTES:
                    raise DraftError("STATE_CORRUPT")
                raw = stream.read(MAX_STATE_BYTES + 1)
            if len(raw) > MAX_STATE_BYTES:
                raise DraftError("STATE_CORRUPT")
            payload = strict_json(raw)
            # Only a missing file denotes an empty workspace, never JSON null.
            if not isinstance(payload, dict):
                raise DraftError("STATE_CORRUPT")
            return payload
        except (TypeError, ValueError, RecursionError, UnicodeError):
            raise DraftError("STATE_CORRUPT") from None
        except OSError:
            raise DraftError("STATE_UNAVAILABLE") from None

    def _state_from_payload(self, payload: object) -> DraftState:
        if (
            isinstance(payload, dict)
            and type(payload.get("format_version")) is int
            and payload["format_version"] in {1, 2}
        ):
            format_version = payload["format_version"]
            servers = payload.get("mcp_servers")
            if isinstance(servers, list):
                for server in servers:
                    if (
                        isinstance(server, dict)
                        and server.get("transport") == "streamable_http"
                        and isinstance(server.get("endpoint"), str)
                    ):
                        source = server["endpoint"]
                        checked_text(source)
                        if format_version == 1 and len(source) > 512:
                            raise ValueError("Historical endpoint is too large")
                        if format_version == 2 and len(source) > 6144:
                            raise ValueError("Persisted endpoint is too large")
                        canonical = canonical_http_endpoint(source, historical=True)
                        if format_version == 2 and canonical != source and len(source) > 512:
                            raise ValueError("Historical endpoint is too large")
                        server["endpoint"] = canonical
        if (
            isinstance(payload, dict)
            and type(payload.get("format_version")) is int
            and payload["format_version"] == 1
        ):
            legacy = LegacyDraftState.model_validate(payload)
            if json.dumps(legacy.model_dump(), sort_keys=True) != json.dumps(
                payload, sort_keys=True
            ):
                raise DraftError("STATE_CORRUPT")
            payload = {
                **legacy.model_dump(),
                "format_version": 2,
                "ai_settings": AISettingsSnapshot.empty().model_dump(),
            }
        state = DraftState.model_validate(payload)
        if json.dumps(state.model_dump(), sort_keys=True) != json.dumps(
            payload, sort_keys=True
        ):
            raise DraftError("STATE_CORRUPT")
        return state

    def _read(self) -> DraftState:
        payload = self._read_payload()
        if payload is None:
            return DraftState()
        try:
            return self._state_from_payload(payload)
        except (TypeError, ValueError, RecursionError, UnicodeError):
            raise DraftError("STATE_CORRUPT") from None

    def _write(
        self, state: DraftState, *, publication_guard: Callable[[], None] | None = None
    ) -> None:
        if state.audit_total > 9007199254740991:
            raise DraftError("AUDIT_LIMIT_REACHED")
        state.audit = state.audit[-500:]
        temporary = None
        published = False
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            descriptor, name = tempfile.mkstemp(prefix=".ui-drafts-", dir=self.path.parent)
            temporary = Path(name)
            with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
                stream.write(state.model_dump_json())
                stream.flush()
                os.fsync(stream.fileno())
            if publication_guard is not None:
                publication_guard()
            os.replace(temporary, self.path)
            published = True
            directory = os.open(self.path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        except OSError:
            code = "STATE_COMMIT_UNCERTAIN" if published else "STATE_UNAVAILABLE"
            raise DraftError(code) from None
        finally:
            if temporary is not None:
                with suppress(OSError):
                    temporary.unlink(missing_ok=True)

    def ai_snapshot(self) -> dict:
        with self.lock:
            return self._read().ai_settings.model_dump()

    def bound_ai_profile(self, profile_id: str, expected_revision: int) -> dict:
        """Atomically bind one effect to the exact settings revision and profile bytes."""
        with self.lock:
            settings = self._read().ai_settings
            if settings.revision != expected_revision:
                raise DraftError("AI_SETTINGS_CONFLICT")
            profile = next((item for item in settings.profiles if item.id == profile_id), None)
            if profile is None:
                raise DraftError("AI_PROFILE_NOT_FOUND")
            return profile.model_dump()

    def save_ai_settings(self, value: AISettingsInput) -> dict:
        with self.lock:
            state = self._read()
            if value.revision != state.ai_settings.revision:
                raise DraftError("AI_SETTINGS_CONFLICT")
            data = value.model_dump()
            data["revision"] += 1
            updated_at = timestamp()
            settings = AISettingsSnapshot(
                **data,
                updated_at=updated_at,
                execution_enabled=False,
                connection_status="not_tested",
            )
            state.ai_settings = settings
            state.audit.append(
                AuditEvent(
                    id=str(uuid4()),
                    action="ai_settings.updated",
                    entity_id="ai-settings",
                    created_at=updated_at,
                )
            )
            state.audit_total += 1
            self._write(state)
            return settings.model_dump()

    def snapshot(self) -> dict:
        with self.lock:
            state = self._read()
            data = initial_workspace()
            data["targets"] = [target.model_dump() for target in state.targets]
            data["mcp_servers"] = [server.model_dump() for server in state.mcp_servers]
            data["skills"].extend(skill.model_dump() for skill in state.skills)
            data["agent_profile"] = state.agent_profile.model_dump()
            data["campaigns"] = [campaign.model_dump() for campaign in state.campaigns]
            data["audit"] = [event.model_dump() for event in state.audit]
            data["meta"]["audit_retention"].update(
                retained=len(state.audit),
                total_recorded=state.audit_total,
                dropped=state.audit_total - len(state.audit),
            )
            return data

    def effect_mcp_server(self, server_id: str) -> dict:
        """Return a persisted current-admission MCP server.

        Historical projections stay read-only.
        """
        with self.lock:
            try:
                payload = self._read_payload()
                if payload is None:
                    raise DraftError("MCP_SERVER_NOT_FOUND")
                try:
                    state = self._state_from_payload(deepcopy(payload))
                except DraftError:
                    raise
                except (TypeError, ValueError, RecursionError, UnicodeError):
                    raise DraftError("STATE_CORRUPT") from None
                servers = payload.get("mcp_servers") if isinstance(payload, dict) else None
                source = next(
                    (item for item in servers or [] if isinstance(item, dict)
                     and item.get("id") == server_id),
                    None,
                )
                if source is None:
                    raise DraftError("MCP_SERVER_NOT_FOUND")
                format_version = (
                    payload.get("format_version") if isinstance(payload, dict) else None
                )
                if format_version != 2:
                    raise DraftError("MCP_DECISION_INVALID")
                if source.get("transport") == "streamable_http":
                    endpoint = source.get("endpoint")
                    if type(endpoint) is not str:
                        raise DraftError("MCP_DECISION_INVALID")
                    if len(endpoint) > 6144:
                        raise DraftError("MCP_DECISION_INVALID")
                    try:
                        canonical_http_endpoint(endpoint)
                    except ValueError:
                        raise DraftError("MCP_DECISION_INVALID") from None
                server = next((item for item in state.mcp_servers if item.id == server_id), None)
                if server is None:
                    raise DraftError("MCP_SERVER_NOT_FOUND")
                return server.model_dump()
            except (TypeError, ValueError, RecursionError, UnicodeError):
                raise DraftError("STATE_CORRUPT") from None

    def _create(self, collection: str, model, value, action: str):
        with self.lock:
            state = self._read()
            if collection == "targets":
                value = self.validate_target_creation(state, value)
            elif len(getattr(state, collection)) >= 100:
                raise DraftError("DRAFT_LIMIT_REACHED")
            return self._publish_creation(state, collection, model, value, action)

    def _publish_creation(self, state, collection, model, value, action, publication_guard=None):
        entity = model(**value.model_dump(), id=str(uuid4()), created_at=timestamp())
        getattr(state, collection).append(entity)
        state.audit.append(
            AuditEvent(
                id=str(uuid4()),
                action=action,
                entity_id=entity.id,
                created_at=entity.created_at,
            )
        )
        state.audit_total += 1
        if publication_guard is None:
            self._write(state)
        else:
            self._write(state, publication_guard=publication_guard)
        return entity

    def validate_target_creation(self, state: DraftState, value: TargetInput) -> TargetInput:
        """Effect-free input/capacity admission; caller holds the draft lock."""
        value = TargetInput.model_validate(value.model_dump())
        if len(state.targets) >= 100:
            raise DraftError("DRAFT_LIMIT_REACHED")
        if state.audit_total >= 9007199254740991:
            raise DraftError("AUDIT_LIMIT_REACHED")
        return value

    def create_target_receipt(
        self,
        value: TargetInput,
        *,
        expected_draft_revision: int,
        publication_guard: Callable[[], None],
    ) -> tuple[Target, AuditEvent]:
        """Create once and verify the complete persisted image under one draft lock."""
        with self.lock:
            state = self._read()
            if state.audit_total != expected_draft_revision:
                raise DraftError("CHAT_TOOL_CONFLICT")
            value = self.validate_target_creation(state, value)
            self._publish_creation(
                state, "targets", Target, value, "target.created", publication_guard
            )
            try:
                actual = self._read()
                if actual.model_dump() != state.model_dump():
                    raise DraftError("STATE_COMMIT_UNCERTAIN")
            except Exception:
                raise DraftError("STATE_COMMIT_UNCERTAIN") from None
            return actual.targets[-1], actual.audit[-1]

    def validate_agent_profile(self, state: DraftState, value: AgentProfileInput) -> AgentProfile:
        """Shared business validation; caller holds the draft lock for this state."""
        catalog = initial_workspace()
        skill_ids = {item["id"] for item in catalog["skills"]} | {s.id for s in state.skills}
        mcp_ids = {server.id for server in state.mcp_servers}
        if not set(value.skill_ids) <= skill_ids or not set(value.mcp_server_ids) <= mcp_ids:
            raise DraftError("INVALID_REFERENCE")
        return AgentProfile(
            **value.model_dump(),
            autonomy=state.agent_profile.autonomy,
            execution_enabled=state.agent_profile.execution_enabled,
        )

    def save_agent_profile(
        self,
        value: AgentProfileInput,
        *,
        expected_draft_revision: int | None = None,
        publication_guard: Callable[[], None] | None = None,
    ) -> AgentProfile:
        with self.lock:
            state = self._read()
            if expected_draft_revision is not None and state.audit_total != expected_draft_revision:
                raise DraftError("CHAT_TOOL_CONFLICT")
            return self._save_agent_profile(state, value, publication_guard)

    def _save_agent_profile(self, state, value, publication_guard):
        profile = self.validate_agent_profile(state, value)
        state.agent_profile = profile
        state.audit.append(
            AuditEvent(
                id=str(uuid4()),
                action="agent_profile.updated",
                entity_id="agent-profile",
                created_at=timestamp(),
            )
        )
        state.audit_total += 1
        if publication_guard is None:
            self._write(state)
        else:
            self._write(state, publication_guard=publication_guard)
        return profile

    def save_agent_profile_receipt(
        self,
        value: AgentProfileInput,
        *,
        expected_draft_revision: int,
        publication_guard: Callable[[], None],
    ) -> tuple[AgentProfile, AuditEvent]:
        """Publish once and verify the exact image/audit before releasing the lock."""
        with self.lock:
            state = self._read()
            if state.audit_total != expected_draft_revision:
                raise DraftError("CHAT_TOOL_CONFLICT")
            self._save_agent_profile(state, value, publication_guard)
            try:
                actual = self._read()
                if actual.model_dump() != state.model_dump():
                    raise DraftError("STATE_COMMIT_UNCERTAIN")
            except Exception:
                raise DraftError("STATE_COMMIT_UNCERTAIN") from None
            return actual.agent_profile, actual.audit[-1]

    def create_skill(self, value: SkillInput) -> Skill:
        with self.lock:
            state = self._read()
            if len(state.skills) >= 100:
                raise DraftError("DRAFT_LIMIT_REACHED")
            return self._publish_skill_creation(state, value)

    def _publish_skill_creation(self, state, value, publication_guard=None):
        skill = Skill(
            id=str(uuid4()),
            version=SKILL_CATALOG_VERSION,
            status="draft",
            category=value.category,
            **{
                field: localized(getattr(value, field), getattr(value, field))
                for field in ("name", "description", "instructions")
            },
            allowed_operations=[],
            required_capabilities=[],
            safety_rules=SAFETY_RULES,
        )
        state.skills.append(skill)
        state.audit.append(
            AuditEvent(
                id=str(uuid4()),
                action="skill.created",
                entity_id=skill.id,
                created_at=timestamp(),
            )
        )
        state.audit_total += 1
        if publication_guard is None:
            self._write(state)
        else:
            self._write(state, publication_guard=publication_guard)
        return skill

    def validate_skill_creation(self, state: DraftState, value: SkillInput) -> SkillInput:
        """Effect-free typed input, custom quota, then audit headroom; caller holds lock."""
        value = SkillInput.model_validate(value.model_dump())
        if len(state.skills) >= 100:
            raise DraftError("DRAFT_LIMIT_REACHED")
        if state.audit_total >= 9007199254740991:
            raise DraftError("AUDIT_LIMIT_REACHED")
        return value

    def create_skill_receipt(
        self,
        value: SkillInput,
        *,
        expected_draft_revision: int,
        publication_guard: Callable[[], None],
    ) -> tuple[Skill, AuditEvent]:
        """Create a Skill and reread its publication under the shared path lock."""
        with self.lock:
            state = self._read()
            if state.audit_total != expected_draft_revision:
                raise DraftError("CHAT_TOOL_CONFLICT")
            value = self.validate_skill_creation(state, value)
            self._publish_skill_creation(state, value, publication_guard)
            try:
                actual = self._read()
                if actual.model_dump() != state.model_dump():
                    raise DraftError("STATE_COMMIT_UNCERTAIN")
            except Exception:
                raise DraftError("STATE_COMMIT_UNCERTAIN") from None
            return actual.skills[-1], actual.audit[-1]

    def create_campaign(self, value: CampaignInput) -> Campaign:
        with self.lock:
            state = self._read()
            profile_ids = {p["id"] for p in initial_workspace()["profiles"]}
            if (
                value.target_id not in {t.id for t in state.targets}
                or value.profile_id not in profile_ids
            ):
                raise DraftError("INVALID_REFERENCE")
            return self._create("campaigns", Campaign, value, "campaign.created")

    def create_target(self, value: TargetInput) -> Target:
        return self._create("targets", Target, value, "target.created")

    def create_mcp_server(self, value: McpServerInput) -> McpServer:
        return self._create("mcp_servers", McpServer, value, "mcp_server.created")
