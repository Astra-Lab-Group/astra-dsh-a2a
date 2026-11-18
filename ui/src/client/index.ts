/**
 * A2A settings page, browser half: registers a status card inside this bundle's own
 * page on the Plugins page. Status comes from the host route `/a2a/status`.
 *
 * `plugins.bundle.config` (keyed by package name), not `plugins.item`: that list slot
 * belongs to the official settings pages, so registering there made the bundle appear
 * twice — once as the package and once as an "A2A" entry that looked official.
 */

import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { A2ACard } from './A2ACard.tsx'

/** This bundle's package name: the entry key the Plugins page looks the card up by. */
const BUNDLE = 'astra-dsh-a2a'

/** Required services (cordis fiber inject). */
export const inject = ['slots']

/** Mount the A2A status card on this bundle's page. */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config',
    key: BUNDLE,
  }, A2ACard)), 'astra-a2a-ui: bundle page')
}
