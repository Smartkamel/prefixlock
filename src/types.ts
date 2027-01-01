export type DriftSeverity = "breaking" | "cache_bust" | "budget_exceeded" | "safe_additive";

export type FailOnPolicy = "breaking" | "cache-bust" | "budget" | "any" | "none";

export type DriftCode =
  | "server_removed"
  | "tool_removed"
  | "required_param_added"
  | "closed_input_property_removed"
  | "input_type_narrowed"
  | "input_enum_narrowed"
  | "input_constraint_tightened"
  | "output_required_removed"
  | "output_type_changed"
  | "raw_order_drifted"
  | "unstable_spawn_order"
  | "system_prompt_changed"
  | "instructions_changed"
  | "description_changed"
  | "schema_metadata_changed"
  | "total_token_budget_exceeded"
  | "server_token_budget_exceeded"
  | "tool_token_budget_exceeded"
  | "output_schema_share_exceeded"
  | "token_growth_exceeded"
  | "server_added"
  | "tool_added"
  | "optional_param_added"
  | "required_param_relaxed"
  | "input_type_widened"
  | "input_enum_widened"
  | "input_constraint_relaxed";

export interface ContractBudget {
  maxTotalTokens?: number;
  maxServerTokens?: number;
  maxToolTokens?: number;
  maxOutputSchemaPct?: number;
  maxTokenDelta?: number;
  maxTokenGrowthPct?: number;
}

export interface TokenCostEstimate {
  opus20TurnWarmUsd: number;
  opus20TurnBrokenOrderUsd: number;
  sonnet20TurnWarmUsd: number;
  sonnet20TurnBrokenOrderUsd: number;
}

export interface McpServerSpec {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  source: string;
}

export interface LockedToolContract {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  totalTokens: number;
  descriptionTokens: number;
  inputSchemaTokens: number;
  outputSchemaTokens: number;
  inputSchemaSha256: string;
  outputSchemaSha256?: string;
  toolSha256: string;
}

export interface LockedServerContract {
  name: string;
  source: string;
  commandPreview: string;
  envKeys: string[];
  serverInfo?: { name: string; version: string };
  instructions: string;
  instructionsTokens: number;
  instructionsSha256: string;
  toolCount: number;
  totalTokens: number;
  toolsTokens: number;
  descriptionTokens: number;
  inputSchemaTokens: number;
  outputSchemaTokens: number;
  outputSchemaSharePct: number;
  rawToolOrder: string[];
  deterministicWireOrder: boolean;
  runsCompleted: number;
  serverSha256: string;
  cost20Turn: TokenCostEstimate;
  tools: LockedToolContract[];
}

export interface LockedSystemPrompt {
  source: string;
  tokens: number;
  sha256: string;
  preview: string;
}

export interface PrefixLockfile {
  schemaVersion: number;
  prefixlockVersion: string;
  generatedAt: string;
  prefixSha256: string;
  totalServers: number;
  totalTools: number;
  totalTokens: number;
  totalOutputSchemaTokens: number;
  outputSchemaSharePct: number;
  cost20Turn: TokenCostEstimate;
  budget?: ContractBudget;
  systemPrompt?: LockedSystemPrompt;
  servers: LockedServerContract[];
}

export interface DriftFinding {
  severity: DriftSeverity;
  code: DriftCode;
  server?: string;
  tool?: string;
  path?: string;
  message: string;
  before?: unknown;
  after?: unknown;
  tokenDelta?: number;
}

export interface CheckPolicyOptions {
  failOn?: FailOnPolicy;
  budget?: ContractBudget;
}

export interface ContractDiffReport {
  generatedAt: string;
  prefixlockVersion: string;
  passed: boolean;
  exitCode: 0 | 1;
  failOn: FailOnPolicy;
  baselinePrefixSha256: string;
  candidatePrefixSha256: string;
  exactMatch: boolean;
  baselineTokens: number;
  candidateTokens: number;
  tokenDelta: number;
  tokenDeltaPct: number;
  baselineTools: number;
  candidateTools: number;
  baselineOutputSchemaPct: number;
  candidateOutputSchemaPct: number;
  firstInvalidatedTokenOffset: number | null;
  invalidatedPrefixTokens: number;
  estimated20TurnOpusPenaltyUsd: number;
  estimated20TurnSonnetPenaltyUsd: number;
  counts: Record<DriftSeverity, number>;
  findings: DriftFinding[];
}

export interface CassetteCallSpec {
  id?: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface CassetteInteraction {
  index: number;
  method: string;
  toolName?: string;
  requestParams: Record<string, unknown>;
  requestSha256: string;
  response?: unknown;
  error?: { code: number; message: string; data?: unknown };
  isError?: boolean;
  durationMs: number;
  secretsScrubbed: number;
}

export interface McpCassette {
  schemaVersion: number;
  prefixlockVersion: string;
  recordedAt: string;
  cassetteSha256: string;
  server: LockedServerContract;
  capabilities: Record<string, unknown>;
  totalSecretsScrubbed: number;
  interactions: CassetteInteraction[];
}

export interface CassetteValidationFinding {
  severity: "error" | "warning";
  interactionIndex?: number;
  toolName?: string;
  code: string;
  message: string;
}

export interface CassetteReplayReport {
  mode: "offline" | "live";
  passed: boolean;
  exitCode: 0 | 1;
  cassettePath?: string;
  integrityValid: boolean;
  interactionsChecked: number;
  interactionsPassed: number;
  contractDiff?: ContractDiffReport;
  findings: CassetteValidationFinding[];
}
