import type { ScenarioSelection } from "../pages/ai/chat-scenario-types";
import type { ScenarioReadback } from "../pages/ai/useScenarioReadback";
export type {
  ScenarioSelection,
  ScenarioExpectation,
} from "../pages/ai/chat-scenario-types";
import type { RouteId } from "./navigation";
export type Locale = "en" | "ko";
export type LocalizedText = { en: string; ko: string };
export type Target = {
  id: string;
  name: string;
  address: string;
  kind: "DUT" | "SINK";
  status: "draft";
  created_at: string;
};
export type Instrument = {
  id: string;
  name: string;
  role: string;
  status: string;
};
export type McpServer = {
  id: string;
  name: string;
  endpoint: string;
  transport: "streamable_http" | "stdio";
  usage_instructions: string;
  status: "draft";
  tools_count: 0;
  created_at: string;
};
export type McpConnectDecision = {
  schema_version: 1;
  kind: "MCP_CONNECT";
  server_id: string;
  endpoint: string;
  confirmed_by: string;
  confirmed_unix_ms: number;
  discovery_only: true;
};
export type McpConnectInput = {
  server_id: string;
  decision: McpConnectDecision;
  confirmation_token: string;
};
export type OperatorValidation = {
  status: "VALIDATED";
  validation_id: string;
  kind: string;
  summary: Record<string, unknown>;
  expires_unix_ms: number;
  confirmation_required: true;
};
export type OperatorConfirmation = {
  status: "CONFIRMED";
  kind: string;
  confirmation_token: string;
  confirmed_by: string;
  expires_unix_ms: number;
};
export type McpConnectResult = {
  status: "CONNECTED";
  endpoint: string;
  server_info: { name: string; version: string };
  tools_discovered: number;
  tool_names: string[];
  tools: { name: string; input_schema: Record<string, unknown> }[];
  requests_made: 3;
  session: string | null;
  source: "ACTUAL_SERVER_RESPONSE";
  authority: "OPERATOR_CONFIRMED_CONNECTION";
  device_control: "NOT_IMPLEMENTED";
};
export type McpToolCallDecision = {
  schema_version: 1;
  kind: "MCP_TOOL_CALL";
  server_id: string;
  endpoint: string;
  tool_name: string;
  arguments: Record<string, unknown>;
  confirmed_by: string;
  confirmed_unix_ms: number;
};
export type McpToolCallResult = {
  status: "CALLED";
  endpoint: string;
  tool_name: string;
  result: Record<string, unknown>;
  requests_made: 4;
  source: "ACTUAL_SERVER_RESPONSE";
  authority: "OPERATOR_CONFIRMED_TOOL_CALL";
  device_control: "OPERATOR_CONFIRMED";
};
export type TrafficProfile = {
  id: string;
  name: LocalizedText;
  description: LocalizedText;
  engine: "tcpreplay" | "tcpdump" | "k6";
  layer: string;
  status: "template";
};
export type Skill = {
  id: string;
  name: LocalizedText;
  description: LocalizedText;
  instructions: LocalizedText;
  version: string;
  category: "planning" | "measurement" | "analysis";
  status: "template" | "draft";
  allowed_operations: string[];
  required_capabilities: string[];
  safety_rules: LocalizedText[];
};
export type AgentProfile = {
  name: string;
  skill_ids: string[];
  mcp_server_ids: string[];
  autonomy: "REVIEW_ONLY";
  execution_enabled: false;
};
export type Campaign = {
  id: string;
  name: string;
  objective: string;
  target_id: string;
  profile_id: string;
  status: "draft";
  created_at: string;
};
export type AuditEvent = {
  id: string;
  action: string;
  entity_id: string;
  created_at: string;
  origin: "local_operator";
};
export type WorkspaceSnapshot = {
  meta: {
    version: string;
    mode: "OFFLINE" | "OPERATOR_GATED_OUTBOUND";
    live_enabled: boolean;
    live_limit: 1;
    storage: "local_drafts";
    deployment: "loopback_development";
  };
  targets: Target[];
  instruments: Instrument[];
  mcp_servers: McpServer[];
  profiles: TrafficProfile[];
  skills: Skill[];
  agent_profile: AgentProfile;
  campaigns: Campaign[];
  runs: never[];
  findings: never[];
  evidence: never[];
  approvals: never[];
  audit: AuditEvent[];
  capabilities: {
    draft_editing: boolean;
    context_preview: boolean;
    live_execution: boolean;
    test_load: boolean;
    deterministic_verdict: boolean;
    mcp_connect: boolean;
    mcp_tool_call: boolean;
    llm_inference: boolean;
  };
};
export type CompleteDraftSkill = Skill & {
  version: "1.0.0" | "1.1.0";
  status: "draft";
  allowed_operations: [];
  required_capabilities: [];
};
export type SkillExpectation = {
  skill: CompleteDraftSkill;
  after_revision: number;
};
export type SkillSelection = { id: string; expectation?: SkillExpectation };
export type TargetExpectation = { target: Target; after_revision: number };
export type TargetSelection = { id: string; expectation?: TargetExpectation };
export type NavigationArgs =
  | [route: RouteId]
  | [route: "targets", selection: TargetSelection]
  | [route: "skills", selection: SkillSelection]
  | [route: "profiles", selection: ScenarioSelection];
export type PageProps = {
  data: WorkspaceSnapshot;
  locale: Locale;
  navigate: (...args: NavigationArgs) => void;
  targetSelection?: TargetSelection;
  skillSelection?: SkillSelection;
  scenarioSelection?: ScenarioSelection;
  scenarioReadback?: ScenarioReadback;
  readScenarioHistory?: ScenarioReadback["readManualHistory"];
  refresh: () => Promise<void>;
};
export type TargetInput = Pick<Target, "name" | "address" | "kind">;
export type McpServerInput = Pick<
  McpServer,
  "name" | "endpoint" | "transport" | "usage_instructions"
>;
export type SkillInput = {
  name: string;
  description: string;
  instructions: string;
  category: Skill["category"];
};
export type AgentProfileInput = Pick<
  AgentProfile,
  "name" | "skill_ids" | "mcp_server_ids"
>;
export type CampaignInput = Pick<
  Campaign,
  "name" | "objective" | "target_id" | "profile_id"
>;
export type ContextPreview = {
  origin: "deterministic_context_preview";
  execution_enabled: false;
  prompt: string;
  skill_ids: string[];
  mcp_server_ids: string[];
};
