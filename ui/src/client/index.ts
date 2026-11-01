/**
 * A2A settings page, browser half: registers a read-only status card on the
 * Plugins page. Status comes from the host route `/a2a/status`.
 */

import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { A2ACard } from './A2ACard.tsx'

/** Required services (cordis fiber inject). */
export const inject = ['slots']

/** Mount the A2A status card on the Plugins page. */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.slots.inject('plugins.item', () => ctx.slots.register({
    name: 'plugins.item',
    id: 'a2a-next',
    order: 40,
    label: () => 'A2A',
  }, A2ACard)), 'a2a-next-ui: page')
}
