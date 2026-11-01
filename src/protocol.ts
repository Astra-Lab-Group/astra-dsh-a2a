/**
 * A2A v1.0 protocol vocabulary (JSON-RPC 2.0 binding).
 *
 * Sources: A2A specification §9 (JSON-RPC binding, PascalCase methods),
 * §3.1 (core operations), §5.3 (method mapping). Method names MUST be the
 * PascalCase forms (`SendMessage`, `GetTask`, ...) per §9.1.
 */

// ── JSON-RPC methods (§9.4) ─────────────────────────────────────────────
export const A2A_METHODS = {
  sendMessage: 'SendMessage',
  sendStreamingMessage: 'SendStreamingMessage',
  getTask: 'GetTask',
  listTasks: 'ListTasks',
  cancelTask: 'CancelTask',
  subscribeToTask: 'SubscribeToTask',
  createPushNotificationConfig: 'CreatePushNotificationConfig',
  getPushNotificationConfig: 'GetPushNotificationConfig',
  listPushNotificationConfigs: 'ListPushNotificationConfigs',
  deletePushNotificationConfig: 'DeletePushNotificationConfig',
  getExtendedAgentCard: 'GetExtendedAgentCard',
} as const;

export type A2AMethod = (typeof A2A_METHODS)[keyof typeof A2A_METHODS];

// ── Task states (§4.1.1) ────────────────────────────────────────────────
export const TASK_STATES = {
  submitted: 'TASK_STATE_SUBMITTED',
  working: 'TASK_STATE_WORKING',
  inputRequired: 'TASK_STATE_INPUT_REQUIRED',
  authRequired: 'TASK_STATE_AUTH_REQUIRED',
  completed: 'TASK_STATE_COMPLETED',
  canceled: 'TASK_STATE_CANCELED',
  failed: 'TASK_STATE_FAILED',
  rejected: 'TASK_STATE_REJECTED',
  unknown: 'TASK_STATE_UNKNOWN',
} as const;

export type TaskState = (typeof TASK_STATES)[keyof typeof TASK_STATES];

/** Terminal states: no further messages accepted (§3.1.1 UnsupportedOperationError). */
export const TERMINAL_STATES: readonly TaskState[] = [
  TASK_STATES.completed,
  TASK_STATES.canceled,
  TASK_STATES.failed,
  TASK_STATES.rejected,
];

export const MessageRole = { user: 'ROLE_USER', agent: 'ROLE_AGENT' } as const;
export type MessageRoleValue = (typeof MessageRole)[keyof typeof MessageRole];

// ── Core data shapes (§4) ───────────────────────────────────────────────
export interface TextPart { readonly kind?: 'text'; readonly text: string }
export interface FilePart { readonly kind?: 'file'; readonly uri?: string; readonly mimeType?: string; readonly name?: string }
export interface DataPart { readonly kind?: 'data'; readonly data: unknown }
export type Part = TextPart | FilePart | DataPart;

export interface Message {
  readonly messageId: string;
  readonly role: MessageRoleValue;
  readonly parts: readonly Part[];
  readonly taskId?: string;
  readonly contextId?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface TaskStatus {
  readonly state: TaskState;
  readonly message?: Message;
  readonly timestamp?: string;
}

export interface Artifact {
  readonly artifactId: string;
  readonly name?: string;
  readonly parts: readonly Part[];
}

export interface Task {
  readonly id: string;
  readonly contextId?: string;
  readonly status: TaskStatus;
  readonly artifacts?: readonly Artifact[];
  readonly history?: readonly Message[];
  readonly metadata?: Record<string, unknown>;
}

/** SendMessage result: exactly one of `task` or `message` (§9.4.1). */
export interface SendMessageResponse {
  readonly task?: Task;
  readonly message?: Message;
}

export interface SendMessageConfiguration {
  readonly acceptedOutputModes?: readonly string[];
  readonly historyLength?: number;
  readonly pushNotificationConfig?: unknown;
  readonly blockingTimeoutMs?: number;
  readonly returnImmediately?: boolean;
}

export interface SendMessageRequest {
  readonly message: Message;
  readonly configuration?: SendMessageConfiguration;
}

export interface StreamResponse {
  readonly task?: Task;
  readonly message?: Message;
  readonly status?: TaskStatus;
}

// ── AgentCard (§3.1.11 / agent-card) ────────────────────────────────────
export interface AgentSkillDef {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly examples?: readonly string[];
  readonly tags?: readonly string[];
  readonly inputModes?: readonly string[];
  readonly outputModes?: readonly string[];
}

export interface AgentInterface {
  readonly url: string;
  readonly protocol: string;
  readonly transport?: string;
  readonly contentType?: string;
}

export interface AgentProvider {
  readonly organization: string;
  readonly url?: string;
}

export interface AgentCapabilities {
  readonly streaming?: boolean;
  readonly pushNotifications?: boolean;
  readonly stateTransitionHistory?: boolean;
  readonly extensions?: readonly { readonly uri: string; readonly description?: string }[];
}

export interface AgentCard {
  readonly name: string;
  readonly description: string;
  readonly url?: string;
  readonly version: string;
  readonly protocolVersion?: string;
  readonly capabilities: AgentCapabilities;
  readonly skills?: readonly AgentSkillDef[];
  readonly defaultInputModes?: readonly string[];
  readonly defaultOutputModes?: readonly string[];
  readonly provider?: AgentProvider;
  readonly documentationUrl?: string;
  readonly additionalInterfaces?: readonly AgentInterface[];
}

// ── JSON-RPC envelopes ──────────────────────────────────────────────────
export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: JsonRpcError;
}

/** Standard + A2A JSON-RPC error codes (§9.5, §3.3.2). */
export const RPC_ERRORS = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  taskNotFound: -32001,
  taskNotCancelable: -32002,
  pushNotificationNotSupported: -32003,
  unsupportedOperation: -32004,
  contentTypeNotSupported: -32005,
} as const;

/** Path segments (configurable; defaults documented for operators). */
export const DEFAULT_ENDPOINT_PATH = '/a2a/rpc';
export const DEFAULT_CARD_PATH = '/.well-known/agent-card.json';
export const DEFAULT_CARD_ALT_PATH = '/a2a/card';

/** Flatten text parts of a message into a single prompt string. */
export function partsToPrompt(parts: readonly Part[] | undefined): string {
  if (!parts) return '';
  return parts
    .map((p) => ('text' in p && typeof p.text === 'string' ? p.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

/** Flatten artifact/status parts into readable text (outbound reply). */
export function partsToText(parts: readonly Part[] | undefined): string {
  if (!parts) return '';
  return parts
    .map((p) => {
      if ('text' in p && p.text) return p.text;
      if ('uri' in p && p.uri) return p.uri;
      if ('data' in p && p.data !== undefined) {
        try { return JSON.stringify(p.data); } catch { return ''; }
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}
