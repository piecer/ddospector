"""Fixed public failures; no exception, filesystem or request values are reflected."""

from starlette.responses import JSONResponse

ERRORS = {
    "PROJECT_LOCAL_ONLY": (403, "Trial summaries require a local OFFLINE workspace."),
    "PROJECT_NOT_READY": (503, "Trial storage requires a verified projects workspace."),
    "PROJECT_NOT_FOUND": (404, "No such trial project."),
    "PROJECT_CONFLICT": (409, "Project revision, history or scenario reference differs."),
    "PROJECT_FULL": (409, "Storage limit reached. Export your project to a file."),
    "CHAT_TOOL_GRANT_CONFLICT": (409, "This grant request is bound to different input."),
    "CHAT_TOOL_GRANT_INVALID": (409, "This tool grant is invalid, revoked or expired."),
    "CHAT_TOOL_APPROVAL_CONFLICT": (
        409, "This decision conflicts with the retained tool proposal."
    ),
    "CHAT_TOOL_CONFLICT": (409, "Configuration changed; review a new proposal."),
    "CHAT_TOOL_WRITE_FENCED": (409, "Tool writes are fenced; inspect and explicitly reconcile."),
    "CHAT_SCENARIO_WRITE_FENCED": (
        409, "Scenario writes are quarantined; inspect storage before retrying."
    ),
    "CHAT_TOOL_DENIED": (403, "The proposed tool operation was not authorized."),
    "CHAT_TOOL_LIMIT": (413, "Tool processing exceeded a resource limit."),
    "CHAT_TOOL_PROTOCOL": (502, "The provider returned an unsupported tool response."),
    "CHAT_TOOL_UNCERTAIN": (503, "Tool write outcome is uncertain; it was not retried."),
    "CHAT_INVALID_REQUEST": (422, "Invalid chat request."),
    "CHAT_NOT_CONFIGURED": (409, "No chat profile is selected."),
    "CHAT_UNSUPPORTED_PROFILE": (409, "This profile is not supported for local chat."),
    "CHAT_UNSUPPORTED_OPTIONS": (409, "This profile has unsupported chat options."),
    "CHAT_BINDING_CHANGED": (409, "Chat settings changed; start a new conversation."),
    "CHAT_IDEMPOTENCY_CONFLICT": (409, "This request ID is bound to different chat input."),
    "CHAT_SEQUENCE_CONFLICT": (409, "Conversation changed; read its history."),
    "CHAT_RETENTION_FULL": (409, "Chat retention is full; existing history was preserved."),
    "CHAT_CONTEXT_LIMIT": (409, "Chat context is full; start a new conversation."),
    "CHAT_CURSOR_INVALID": (409, "Invalid chat event cursor."),
    "CHAT_NOT_FOUND": (404, "No such chat conversation, turn or request."),
    "CHAT_BUSY": (429, "Chat is busy; no work was queued."),
    "CHAT_BODY_TOO_LARGE": (413, "Chat request exceeds the 32 KiB limit."),
    "CHAT_STORAGE_ERROR": (503, "Chat storage is unavailable; history was not repaired."),
    "CHAT_COMMIT_UNCERTAIN": (503, "Chat commit is uncertain; read back before any retry."),
    "CHAT_SHUTTING_DOWN": (503, "Chat runtime is shutting down."),
    "CHAT_PROVIDER_ERROR": (502, "The chat provider request failed."),
    "CHAT_PROVIDER_PROTOCOL": (502, "The chat provider returned an unsupported response."),
    "CHAT_OUTPUT_LIMIT": (502, "Chat output exceeded a resource limit."),
    "CHAT_TIMEOUT": (504, "Chat exceeded its time limit."),
    "CHAT_EMPTY_RESPONSE": (502, "The chat provider returned no text."),
    "CHAT_INTERRUPTED": (409, "Chat was interrupted; it was not retried."),
    "CHAT_CANCELLED": (409, "Local chat work stopped; remote generation may continue."),
    "EVIDENCE_NOT_READY": (503, "Evidence storage requires a fresh create --evidence workspace."),
    "EVIDENCE_NOT_FOUND": (404, "No such evidence bundle or request."),
    "EVIDENCE_RUN_NOT_READY": (409, "Evidence requires a valid succeeded OFFLINE run."),
    "EVIDENCE_IDEMPOTENCY_CONFLICT": (409, "This request ID is bound to different evidence."),
    "EVIDENCE_RETENTION_FULL": (
        409, "Evidence retention is full; existing records were preserved."
    ),
    "EVIDENCE_STATE_CORRUPT": (503, "Retained evidence is invalid; no repair was performed."),
    "EVIDENCE_CAPTURE_TOO_LARGE": (413, "Evidence capture exceeds the 65536-byte limit."),
    "EVIDENCE_BUSY": (429, "Another evidence upload is in progress."),
    "RUN_BODY_TOO_LARGE": (413, "Offline run request exceeds the 1024-byte limit."),
    "RUN_DB_NOT_CONFIGURED": (503, "Offline run storage is not configured."),
    "RUN_DB_NOT_READY": (
        503,
        "Offline run storage requires the supported schema and durability settings.",
    ),
    "RUN_DB_UNAVAILABLE": (503, "Offline run storage is unavailable."),
    "RUN_BUSY": (429, "Offline run storage admission is busy."),
    "RUN_SOURCE_NOT_FOUND": (404, "No such scenario version."),
    "RUN_SOURCE_CONFLICT": (409, "The selected scenario digest does not match."),
    "RUN_STATE_CORRUPT": (503, "Retained offline run data is invalid; no repair was performed."),
    "RUN_RETENTION_FULL": (409, "Offline run retention is full; existing records were preserved."),
    "RUN_QUEUE_FULL": (429, "The offline run queue is full."),
    "RUN_NOT_FOUND": (404, "No such offline run or request."),
    "RUN_IDEMPOTENCY_CONFLICT": (409, "This request ID is bound to different input."),
    "RUN_COMMIT_UNCERTAIN": (
        503,
        "The operation may have committed. Read by request or run ID before retrying.",
    ),
    "SCENARIO_CONFLICT": (409, "Scenario history changed; reload before saving again."),
    "SCENARIO_NOT_FOUND": (404, "No such scenario definition."),
    "SCENARIO_LIMIT_REACHED": (409, "Scenario identity or version limit reached."),
    "SCENARIO_STATE_CORRUPT": (503, "Scenario state is invalid; restore it before editing."),
    "SCENARIO_STATE_UNAVAILABLE": (
        503,
        "Scenario storage is unavailable or write-quarantined. History reads do not unlock saves; "
        "follow the offline recovery guide.",
    ),
    "SCENARIO_COMMIT_UNCERTAIN": (
        503,
        "Scenario may have been saved. Read its history; unresolved storage failure requires "
        "offline recovery. Do not resubmit automatically.",
    ),
    "AI_CONNECTION_NOT_AVAILABLE": (
        409,
        "AI connection tests and model discovery are unavailable in this draft workspace.",
    ),
    "AI_PROFILE_NOT_FOUND": (404, "No such model profile."),
    "AI_PROFILE_ENDPOINT_INVALID": (
        409,
        "The stored model endpoint is not transport-canonical; review and save it again.",
    ),
    "AI_CREDENTIAL_UNAVAILABLE": (
        503,
        "The named credential reference is not available in the process environment.",
    ),
    "AI_CREDENTIAL_TRANSPORT_UNSAFE": (
        409,
        "Credentials require HTTPS or a literal loopback HTTP address.",
    ),
    "AI_PROBE_UNAVAILABLE": (502, "The admitted model probe request failed."),
    "AI_PROBE_PROTOCOL": (502, "The model probe returned an unsupported response."),
    "AI_PROBE_TOO_LARGE": (413, "The model probe response exceeds the 65536-byte limit."),
    "AI_PROBE_TIMEOUT": (504, "The model probe exceeded its time limit."),
    "AI_SETTINGS_CONFLICT": (409, "AI settings changed; reload before saving again."),
    "AUDIT_LIMIT_REACHED": (409, "The local audit counter has reached its safe limit."),
    "INTERNAL_ERROR": (500, "The draft service could not complete the request."),
    "NOT_FOUND": (404, "No such API route."),
    "METHOD_NOT_ALLOWED": (405, "This method is not supported."),
    "STATE_COMMIT_UNCERTAIN": (
        503,
        "Draft may have been saved; reload the workspace before retrying.",
    ),
    "REQUEST_TIMEOUT": (408, "Request body was not received within the time limit."),
    "DRAFT_LIMIT_REACHED": (409, "This draft collection has reached its 100-item limit."),
    "STATE_CORRUPT": (503, "Draft state is invalid; restore it before editing."),
    "STATE_UNAVAILABLE": (503, "Draft storage is unavailable."),
    "ORIGIN_NOT_ALLOWED": (403, "Origin is not allowed for this development workspace."),
    "HOST_NOT_ALLOWED": (403, "Only loopback development hosts are allowed."),
    "JSON_REQUIRED": (415, "Mutations require application/json with UTF-8 encoding."),
    "UNSUPPORTED_ENCODING": (415, "Encoded request bodies are unsupported."),
    "INVALID_FRAMING": (400, "Invalid request framing."),
    "BODY_TOO_LARGE": (413, "Request body exceeds the 256 KiB limit."),
    "VALIDATION_ERROR": (422, "Invalid request data."),
    "LIVE_BUSY": (429, "Another LIVE operation is already in progress."),
    "LIVE_NOT_AVAILABLE": (409, "LIVE execution requires the operator runtime authority."),
    "LIVE_REQUEST_INVALID": (422, "Invalid LIVE execution input."),
    "LIVE_REQUEST_TOO_LARGE": (413, "LIVE execution input exceeds the 65536-byte limit."),
    "LIVE_PROFILE_NOT_CONFIRMED": (409, "LIVE profile does not match the operator confirmation."),
    "LIVE_PREPARED_LIMIT": (
        409,
        "Too many unexecuted LIVE states are retained; discard one first.",
    ),
    "LIVE_STATE_MISMATCH": (409, "LIVE state identity does not match the prepared state."),
    "LIVE_STATE_NOT_EMPTY": (409, "LIVE state has execution records and cannot be discarded."),
    "TEST_LOAD_PLAN_INVALID": (422, "Invalid bounded TEST_LOAD plan."),
    "VERDICT_PLAN_INVALID": (422, "Invalid deterministic verdict plan."),
    "TEST_LOAD_WINDOW_EXHAUSTED": (
        409,
        "The TEST_LOAD interval does not fit the LIVE window.",
    ),
    "TEST_LOAD_FAILED": (502, "The confirmed TEST_LOAD did not complete successfully."),
    "INSTRUMENT_NOT_ACCEPTED": (409, "TEST_LOAD requires an accepted instrument."),
    "INSTRUMENT_ACCEPTANCE_INVALID": (422, "Invalid instrument acceptance document."),
    "INSTRUMENT_ACCEPTANCE_MISMATCH": (
        409,
        "Instrument acceptance does not match the validated site.",
    ),
    "INSTRUMENT_ACCEPTANCE_TOO_LARGE": (
        413,
        "Instrument acceptance exceeds its byte limit.",
    ),
    "POLICY_SHAPE_INVALID": (422, "Invalid LIVE policy document."),
    "INVALID_AUTHORITY": (422, "Invalid LIVE authority document."),
    "AUTHORITY_TOO_LARGE": (413, "LIVE authority document exceeds its byte limit."),
    "AUTHORITY_MISMATCH": (409, "LIVE authority does not match the validated plan."),
    "AUTHORITY_NOT_YET_VALID": (409, "LIVE authority is not valid yet."),
    "EXPIRED": (409, "The confirmed execution authority has expired."),
    "LIVE_STATE_UNAVAILABLE": (503, "LIVE state storage is unavailable or not owner-only."),
    "LIVE_STATE_IDENTITY_UNSAFE": (
        503,
        "LIVE state identity cannot be represented safely by the browser and was retired.",
    ),
    "LIVE_STATE_COMMIT_UNCERTAIN": (
        503,
        "LIVE state preparation failed and cleanup could not be confirmed.",
    ),
    "LIVE_EFFECT_UNKNOWN": (
        503,
        "The confirmed LIVE operation may have taken effect. Do not retry automatically; "
        "reconcile the target and retained state first.",
    ),
    "AGENT_EXECUTION_NOT_AVAILABLE": (
        409,
        "Agent execution is unavailable; preview is not inference.",
    ),
    "INVALID_REFERENCE": (422, "A referenced draft or template does not exist."),
    "MCP_OUTBOUND_BUSY": (429, "Another MCP connection is already in progress."),
    "MCP_CONNECTION_NOT_AVAILABLE": (
        409,
        "MCP connection is unavailable without the operator authority and a confirmed decision.",
    ),
    "MCP_SERVER_NOT_FOUND": (404, "No such MCP server."),
    "MCP_SERVER_PATH_MISMATCH": (409, "The route server does not match the connection envelope."),
    "MCP_TRANSPORT_NOT_IMPLEMENTED": (409, "This MCP transport is not implemented."),
    "MCP_DECISION_INVALID": (422, "Invalid MCP operator decision document."),
    "MCP_DECISION_TOO_LARGE": (413, "MCP operator decision exceeds its route-specific limit."),
    "MCP_DECISION_EXPIRED": (409, "MCP operator decision is outside its window."),
    "MCP_DECISION_NOT_CONFIRMED": (409, "MCP decision does not match the operator confirmation."),
    "MCP_DECISION_MISMATCH": (409, "MCP decision names a different server or endpoint."),
    "MCP_TOOL_CALL_NOT_AVAILABLE": (
        409,
        "MCP tool invocation is not authorized; a tool listing is discovery, not device control.",
    ),
    "MCP_TOOL_CALL_INVALID": (422, "Invalid MCP tool-call decision or arguments."),
    "MCP_TOOL_NOT_FOUND": (404, "The confirmed MCP tool was not advertised by the server."),
    "MCP_TOOL_RESULT_ERROR": (502, "The MCP tool reported an execution error."),
    "MCP_CONNECT_EFFECT_UNKNOWN": (
        503,
        "The MCP connection may have created a peer session but no complete result was "
        "received; do not retry automatically.",
    ),
    "MCP_TOOL_EFFECT_UNKNOWN": (
        503,
        "The MCP tool request may have reached the device but no complete result was "
        "received; do not retry automatically.",
    ),
    "MCP_PROTOCOL": (502, "The MCP server returned an unsupported response."),
    "MCP_RESPONSE_TOO_LARGE": (413, "The MCP response exceeds the 65536-byte limit."),
    "MCP_TIMEOUT": (504, "MCP request exceeded its time limit."),
    "MCP_UNAVAILABLE": (502, "The MCP connection request failed."),
    "OPERATOR_CONFIRMATION_REQUIRED": (409, "Explicit operator confirmation is required."),
    "OPERATOR_CONFIRMATION_INVALID": (409, "No such operator confirmation exists."),
    "OPERATOR_CONFIRMATION_MISMATCH": (
        409,
        "The confirmation does not match the validated action.",
    ),
    "OPERATOR_CONFIRMATION_EXPIRED": (409, "The operator confirmation has expired."),
    "OPERATOR_CONFIRMATION_LIMIT": (429, "Too many operator confirmations are pending."),
    "AI_OUTBOUND_BUSY": (429, "Another AI outbound request is already in progress."),
    "AI_INFER_RATE_LIMIT_REQUIRED": (
        409,
        "Positive per-second and per-minute inference limits are required.",
    ),
    "AI_INFER_RATE_LIMITED": (429, "The stored inference rate or concurrency limit was reached."),
    "AI_INFER_NOT_AVAILABLE": (
        409,
        "Model inference is unavailable without the operator outbound authority.",
    ),
    "AI_INFER_PROFILE_NOT_FOUND": (404, "No such model profile."),
    "AI_INFER_PROFILE_NOT_AUTHORIZED": (
        409,
        "This credential reference and endpoint are not operator-authorized for inference.",
    ),
    "AI_INFER_INVALID": (422, "Invalid inference input."),
    "AI_INFER_FORMAT_NOT_IMPLEMENTED": (409, "This model response format is not implemented."),
    "AI_INFER_EMPTY": (502, "The model returned no text."),
    "AI_INFER_PROTOCOL": (502, "The model returned an unsupported response."),
    "AI_INFER_REQUEST_TOO_LARGE": (413, "The model request exceeds the 65536-byte limit."),
    "AI_INFER_TOO_LARGE": (413, "The model response exceeds the 65536-byte limit."),
    "AI_INFER_TIMEOUT": (504, "The model request exceeded its time limit."),
    "AI_INFER_UNAVAILABLE": (502, "The model request failed."),
    "AI_INFER_EFFECT_UNKNOWN": (
        503,
        "The model request may have reached the provider. Do not retry automatically; "
        "reconcile usage first.",
    ),
}


class DraftError(Exception):
    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


def error_response(code: str) -> JSONResponse:
    status, message = ERRORS[code]
    return JSONResponse(status_code=status, content={"code": code, "message": message})
