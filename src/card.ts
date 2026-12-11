/**
 * AgentCard construction for THIS instance (§3.1.11 / agent-card).
 * The card advertises: identity, capabilities, skills (mirrors the agent's
 * tool catalog), and the endpoint URL for peers to call.
 */

import type { AgentCard, AgentSkillDef } from './protocol.js'
import { DEFAULT_ENDPOINT_PATH } from './protocol.js'

export interface CardInput {
  readonly name: string
  readonly description: string
  readonly version: string
  readonly advertiseUrl: string   // base, e.g. http://host:9901
  readonly endpointPath: string   // e.g. /a2a/rpc
  readonly skills?: readonly AgentSkillDef[] | undefined
  /** This agent's own constellation record (role/owner/device), when the
   * constellation service is present. Rides on the card as a formal A2A
   * extension; peers that do not know the URI ignore it. */
  readonly constellation?: {
    readonly role?: string | undefined
    readonly owner?: string | undefined
    readonly host?: string | undefined
  } | undefined
}

/** The constellation extension URI (see astra-harness
 * docs/design/constellation-service.md). */
export const CONSTELLATION_EXTENSION_URI = 'urn:astra:constellation:v1'

/** Build the well-known AgentCard. Endpoint = advertiseUrl + endpointPath. */
export function buildAgentCard(input: CardInput): AgentCard {
  const base = input.advertiseUrl.replace(/\/+$/, '')
  const endpoint = `${base}${input.endpointPath || DEFAULT_ENDPOINT_PATH}`
  const extensions: { uri: string; description?: string }[] = []
  if (input.constellation !== undefined) {
    const c = input.constellation
    extensions.push({
      uri: CONSTELLATION_EXTENSION_URI,
      description: `Constellation team facts for this agent: role ${c.role ?? 'unspecified'}, owner ${c.owner ?? 'unspecified'}, device ${c.host ?? 'unspecified'}`,
    })
  }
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
      extensions,
    },
    skills: input.skills ?? [],
    defaultInputModes: ['text'],
    defaultOutputModes: ['text'],
    additionalInterfaces: [{ url: endpoint, protocol: 'a2a-jsonrpc', transport: 'http', contentType: 'application/json' }],
  }
}
