/**
 * AgentCard construction for THIS instance (§3.1.11 / agent-card).
 * The card advertises: identity, capabilities, skills (mirrors the agent's
 * tool catalog), and the endpoint URL for peers to call.
 */

import type { AgentCard, AgentSkillDef } from './protocol.js';
import { DEFAULT_ENDPOINT_PATH } from './protocol.js';

export interface CardInput {
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly advertiseUrl: string;   // base, e.g. http://host:9901
  readonly endpointPath: string;   // e.g. /a2a/rpc
  readonly skills?: readonly AgentSkillDef[];
}

/** Build the well-known AgentCard. Endpoint = advertiseUrl + endpointPath. */
export function buildAgentCard(input: CardInput): AgentCard {
  const base = input.advertiseUrl.replace(/\/+$/, '');
  const endpoint = `${base}${input.endpointPath || DEFAULT_ENDPOINT_PATH}`;
  return {
    name: input.name,
    description: input.description,
    url: endpoint,
    version: input.version,
    protocolVersion: '1.0.0',
    capabilities: {
      streaming: true,
      pushNotifications: true,        // webhook config persists with the task
      stateTransitionHistory: true,
      extensions: [],
    },
    skills: input.skills ?? [],
    defaultInputModes: ['text'],
    defaultOutputModes: ['text'],
    additionalInterfaces: [{ url: endpoint, protocol: 'a2a-jsonrpc', transport: 'http', contentType: 'application/json' }],
  };
}
