/**
 * Inbound authorisation for the A2A surface.
 *
 * The plugin must be safe on its own: an install without a key must not leave a remote
 * caller able to drive this agent. Three modes, explicit in config:
 *
 *   off      — no check (migration only; logs a warning at boot)
 *   loopback — loopback callers allowed, everyone else 401
 *   key      — `Authorization: Bearer <key>` required from every caller, loopback included
 *
 * Discovery (the AgentCard) is never gated here: 0006 §鉴权分级 keeps discovery public and
 * puts the key on the conversation entry point only.
 */

import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export type InboundAuthMode = 'off' | 'loopback' | 'key';

export interface InboundPolicy {
  readonly mode: InboundAuthMode;
  readonly keys: readonly string[];
}

export type InboundVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 401 | 403; readonly message: string };

const LOOPBACK_V4 = /^127\./;

/** Loopback by TCP peer address — never by the Host header, which any caller controls. */
export function isLoopback(req: IncomingMessage): boolean {
  const address = req.socket?.remoteAddress ?? '';
  if (address === '::1' || address === '::ffff:127.0.0.1') return true;
  if (address.startsWith('::ffff:')) return LOOPBACK_V4.test(address.slice(7));
  return LOOPBACK_V4.test(address);
}

function presentedKey(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim();
}

function keyMatches(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Decide one inbound request. Callers gate the conversation surfaces, not discovery. */
export function authorizeInbound(req: IncomingMessage, policy: InboundPolicy): InboundVerdict {
  if (policy.mode === 'off') return { ok: true };

  if (policy.mode === 'loopback' && isLoopback(req)) return { ok: true };

  const presented = presentedKey(req);
  if (presented !== undefined && policy.keys.some(key => keyMatches(presented, key))) return { ok: true };

  if (policy.keys.length === 0) {
    return {
      ok: false,
      status: 403,
      message: 'astra-a2a: inboundAuth=key but no key is configured (set inboundApiKeyEnv or inboundApiKeys)',
    };
  }
  if (presented === undefined) {
    return { ok: false, status: 401, message: 'astra-a2a: missing Authorization: Bearer <key>' };
  }
  return { ok: false, status: 401, message: 'astra-a2a: invalid bearer key' };
}

/** Resolve the policy from config + environment; empty key list means "no key configured". */
export function resolveInboundPolicy(
  config: { readonly inboundAuth?: InboundAuthMode; readonly inboundApiKeyEnv?: string; readonly inboundApiKeys?: readonly string[] },
  env: NodeJS.ProcessEnv = process.env,
): InboundPolicy {
  const mode: InboundAuthMode = config.inboundAuth ?? 'off';
  const keys: string[] = [];
  const envName = config.inboundApiKeyEnv;
  if (envName !== undefined) {
    const value = env[envName];
    if (typeof value === 'string' && value.trim() !== '') keys.push(value.trim());
  }
  for (const key of config.inboundApiKeys ?? []) {
    if (typeof key === 'string' && key.trim() !== '') keys.push(key.trim());
  }
  return { mode, keys };
}
