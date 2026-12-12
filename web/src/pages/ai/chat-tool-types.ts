import type {
  AuditEvent,
  Target,
  TargetInput,
  CompleteDraftSkill,
  SkillInput,
} from "../../lib/contracts";
import type { ChatCode } from "./chat-types";
export type AgentConfig = {
  resource_id: "agent-profile";
  name: string;
  skill_ids: string[];
};
export type SkillSummary = {
  id: string;
  name: string;
  category: "planning" | "measurement" | "analysis";
  status: "template" | "draft";
  version: "1.0.0" | "1.1.0";
};
export type ReadArguments =
  | { kind: "agent_profile" }
  | { kind: "skills"; offset: number; limit: number }
  | { kind: "skill"; id: string };
export type WriteArguments = {
  expected_draft_revision: number;
  name: string;
  skill_ids: string[];
};
export type TargetCreateArguments = TargetInput & {
  expected_draft_revision: number;
};
export type TargetInspection = {
  schema_version: 1;
  draft_revision: number;
  targets: Target[];
};
export type SkillCreateArguments = SkillInput & {
  expected_draft_revision: number;
};
export type SkillReadArguments = Extract<
  ReadArguments,
  { kind: "skills" | "skill" }
>;
export type ToolResult =
  LegacyToolResult | import("./chat-scenario-types").ResultV4;
export type LegacyToolResult =
  | {
      kind: "skill_created";
      before_revision: number;
      after_revision: number;
      skill: CompleteDraftSkill;
      audit: AuditEvent;
    }
  | {
      kind: "targets";
      draft_revision: number;
      items: Target[];
      next_offset: number | null;
    }
  | { kind: "target"; draft_revision: number; target: Target }
  | {
      kind: "target_created";
      before_revision: number;
      after_revision: number;
      target: Target;
      audit: AuditEvent;
    }
  | {
      kind: "agent_profile";
      draft_revision: number;
      agent_profile: AgentConfig;
    }
  | {
      kind: "skills";
      draft_revision: number;
      items: SkillSummary[];
      next_offset: number | null;
    }
  | {
      kind: "skill";
      draft_revision: number;
      skill: SkillSummary & { description: string; instructions: string };
    }
  | {
      kind: "agent_profile_updated";
      before_revision: number;
      after_revision: number;
      agent_profile: AgentConfig;
      audit: AuditEvent;
    };
export type LegacyRequestedAuthority =
  "agent_v1" | "target_create_v2" | "skill_create_v3";
/** Retained legacy argument type; scenario sends require the full commitment. */
export type RequestedAuthority = LegacyRequestedAuthority;
export type ToolAuthoritySelection = RequestedAuthority | "scenario_write_v4";
export type { ScenarioGrantCommitment } from "./chat-scenario-wire";
export type ToolAuthority =
  | LegacyRequestedAuthority
  | import("./chat-scenario-wire").ScenarioGrantCommitment;
export type ToolRuntime =
  LegacyToolRuntime | import("./chat-scenario-types").RuntimeV4;
export type LegacyToolRuntime = {
  mode: "operator_approved_settings";
  supported: boolean;
  reason: ChatCode | null;
  max_calls: 3;
  max_writes: 1;
  requires_write_approval: true;
} & (
  | {
      schema_version: 3;
      tools: [
        "configuration_read",
        "agent_profile_update",
        "target_create",
        "skill_create",
      ];
    }
  | { schema_version: 1; tools: ["configuration_read", "agent_profile_update"] }
  | {
      schema_version: 2;
      tools: ["configuration_read", "agent_profile_update", "target_create"];
    }
);
export type ToolGrant =
  LegacyToolGrant | import("./chat-scenario-types").GrantV4;
export type LegacyToolGrant = {
  id: string;
  request_id: string;
  session_id: string;
  turn_request_id: string;
  expected_sequence: number;
  text_sha256: string;
  settings_revision: number;
  profile_id: string;
  created_at: string;
  expires_at: string;
  status: "pending" | "consumed" | "revoked" | "expired";
} & (
  | {
      schema_version: 1;
      read_scope: ["agent_profile", "skills", "skill"];
      proposal_fields: ["name", "skill_ids"];
    }
  | {
      schema_version: 3;
      scope: "skill_create";
      read_scope: ["skills", "skill"];
      proposal_tools: ["skill_create"];
    }
  | {
      schema_version: 2;
      scope: "target_create";
      read_scope: ["targets", "target"];
      proposal_tools: ["target_create"];
    }
);
export type ToolDecision = {
  schema_version: 1;
  request_id: string;
  call_id: string;
  proposal_digest: string;
  decision: "approve" | "deny";
  accepted_at: string;
};
export type ToolProposal =
  LegacyToolProposal | import("./chat-scenario-types").ProposalV4;
export type LegacyToolProposal =
  | {
      operation: "skill_create";
      digest: string;
      expected_draft_revision: number;
      before: null;
      after: SkillInput;
      expires_at: string;
    }
  | {
      operation: "target_create";
      digest: string;
      expected_draft_revision: number;
      before: null;
      after: TargetInput;
      expires_at: string;
    }
  | {
      digest: string;
      expected_draft_revision: number;
      before: AgentConfig;
      after: AgentConfig;
      expires_at: string;
    };
export type ToolStatus =
  | "requested"
  | "awaiting_approval"
  | "executing"
  | "succeeded"
  | "denied"
  | "conflict"
  | "failed"
  | "uncertain"
  | "cancelled";
export type ToolCall = LegacyToolCall | import("./chat-scenario-types").CallV4;
export type LegacyToolCall = {
  id: string;
  index: number;
  provider_call_id: string;
  tool:
    | "configuration_read"
    | "agent_profile_update"
    | "target_create"
    | "skill_create";
  arguments:
    | ReadArguments
    | WriteArguments
    | SkillCreateArguments
    | TargetCreateArguments
    | { kind: "targets"; offset: number; limit: number }
    | { kind: "target"; id: string };
  args_digest: string;
  grant_id: string;
  actor: "operator_authorized_model";
  status: ToolStatus;
  error_code: ChatCode | null;
  proposal: LegacyToolProposal | null;
  decision: ToolDecision | null;
  result: LegacyToolResult | null;
  started_at: string;
  finished_at: string | null;
};
export type ToolTranscript =
  LegacyToolTranscript | import("./chat-scenario-types").TranscriptV4;
export type LegacyToolTranscript = {
  schema_version: 1;
  turn_id: string;
  revision: number;
  calls: LegacyToolCall[];
};
export type ToolFence = {
  schema_version: 1;
  generation: number;
  fenced: boolean;
  call_ids: string[];
  current_draft_revision: number | null;
};
export type ReconcileReceipt =
  LegacyReconcileReceipt | import("./chat-scenario-types").ReconcileReceiptV4;
export type LegacyReconcileReceipt = {
  schema_version: 1;
  request_id: string;
  acknowledged_call_ids: string[];
  generation: number;
  write_fenced: false;
  prior_outcomes: "remain_uncertain";
};
