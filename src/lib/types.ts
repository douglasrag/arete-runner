export type NodeType =
  | "agent"
  | "input"
  | "classify"
  | "transform"
  | "model"
  | "storage"
  | "output"
  | "guardrail"
  | "if_else"
  | "while"
  | "note"
  | "image"
  | "file_search"
  | "mcp"
  | "user_approval"
  | "set_state";

export type ToolCategory = "input" | "process" | "model" | "output" | "storage";

export interface AgentTool {
  name: string;
  category: ToolCategory;
  description: string;
}

export interface PipelineNode {
  id: string;
  label: string;
  description: string;
  tools: AgentTool[];
  findings: string[];
  agentName?: string;
  flagged?: boolean;
  flagReason?: string;
  nodeType?: NodeType;
  variant?: "default" | "safety" | "intent" | "clean";
  parentNodeId?: string;
  suggestedConfig?: Record<string, string>;
  critical?: boolean;
  imageUrl?: string;
  skill?: string;
}

export interface PipelineEdge {
  id: string;
  source: string;
  target: string;
  label?: string;
  sourceHandle?: string;
}

export interface TraceLineItem {
  id: string;
  text: string;
  status: "info" | "success" | "active" | "warning" | "agent" | "user" | "response";
  agentName?: string;
  agentLabel?: string;
}

export interface WorkerPlanPublic {
  name: string;
  label: string;
  scope: string;
  nodeType?: NodeType;
  suggestedConfig?: Record<string, string>;
  critical?: boolean;
  skill?: string;
}

// ── v2: plan contract ────────────────────────────────────────────────────────
// Architect emits a structured contract alongside nodes/edges. The contract is
// what the verifier scores against and what gets snapshotted into shares.

export interface PinnedRef {
  id: string;
  version: string;
}

export interface PlanContract {
  intent: string;
  eval_criteria: string[];
  output_contract: Record<string, string>;
  skills_pinned: PinnedRef[];
  tools_pinned: PinnedRef[];
  /** Cadence the architect inferred from the request (e.g. "every morning").
   *  A SUGGESTION only — never auto-activated. The user confirms it after a
   *  successful test run. Absent when the request implies no recurrence. */
  suggested_schedule?: import("./schedule").SuggestedSchedule | null;
}

export interface VerifierResultPayload {
  pass: boolean;
  score: number;
  failures: { criterion: string; detail: string }[];
  contract_satisfied: boolean;
  contract_gaps: string[];
  safety_flags: { nodeId: string; reason: string }[];
}

export type SSEEvent =
  | { type: "trace"; text: string; status: TraceLineItem["status"]; agentName?: string; agentLabel?: string }
  | { type: "plan_ready"; workers: WorkerPlanPublic[]; contract?: PlanContract }
  | { type: "plan_contract"; contract: PlanContract }
  | { type: "verifier_result"; result: VerifierResultPayload }
  | { type: "agent_spawned"; name: string }
  | { type: "agent_complete"; agentName: string; nodes: PipelineNode[] }
  | { type: "edges"; edges: PipelineEdge[] }
  | { type: "safety_flag"; nodeId: string; reason: string }
  | { type: "safety_clean" }
  | { type: "clarification"; questions: ClarificationQuestion[] }
  | { type: "nodes_removed"; nodeIds: string[] }
  | { type: "nodes_updated"; nodes: PipelineNode[] }
  | { type: "done" }
  | { type: "error"; message: string };

export interface GeneratedFile {
  filename: string;
  language: string;
  nodeId: string | null;
  content: string;
  description: string;
}

export interface ConfigField {
  key: string;
  label: string;
  placeholder: string;
  type:
    | "text"
    | "password"
    | "url"
    | "select"
    | "toggle"
    | "number"
    | "textarea"
    | "tool_picker";
  options?: string[];
  required: boolean;
  group?: string;
  hint?: string;
  min?: number;
  max?: number;
  step?: number;
}

export interface ConfigSection {
  nodeId: string | null;
  nodeLabel: string;
  fields: ConfigField[];
}

export interface ClarificationQuestion {
  id: string;
  question: string;
  options: string[];
}

export type CenterTab = "flow" | "product";

// ── WebSocket delta events (MCP → canvas) ──

export type WsDeltaEvent =
  | { type: "init"; state: import("./pipelineStore").PipelineState }
  | { type: "step_added"; node: PipelineNode }
  | { type: "step_updated"; node: PipelineNode }
  | { type: "step_removed"; nodeId: string }
  | { type: "edge_added"; edge: PipelineEdge }
  | { type: "edge_removed"; edgeId: string }
  | { type: "config_set"; key: string; value: string }
  | { type: "workflow_reset" }
  | { type: "goal_set"; goal: string }
  // ── Simulation events ──
  | { type: "sim_start"; nodeIds: string[] }
  | { type: "sim_step"; nodeId: string; nodeLabel: string; status: "success" | "warning" | "error"; input: string; output: string; sampleData: string; durationMs: number; toolsCalled?: string[]; index: number; total: number }
  | { type: "sim_done"; summary: string }
  | { type: "sim_error"; message: string };

// ── Run Preview ──

export type NodePreviewStatus = "idle" | "queued" | "running" | "complete" | "warning" | "error";

export interface NodePreviewState {
  status: NodePreviewStatus;
  resultChip?: string; // e.g. "15 tickets fetched"
}

/** Map of nodeId → preview state. Absent = idle. */
export type PreviewStateMap = Record<string, NodePreviewState>;

/** Pre-flight validation issue */
export interface PipelineIssue {
  nodeId: string;
  nodeLabel: string;
  message: string;
  fixAction: "open_config" | "open_secrets" | "connect_node";
  /** Config key or secret key to highlight */
  fixTarget?: string;
}

/** Which edge is currently animating a data-flow pulse */
export interface EdgeAnimation {
  edgeId: string;
  progress: number; // 0→1
}
