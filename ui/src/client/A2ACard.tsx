/** A2A status card body. */

import { useEffect, useState } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

interface PeerStatus {
  readonly name: string
  readonly url: string
  readonly connected: boolean
  readonly tools: readonly string[]
}

interface A2AStatus {
  readonly enabled: boolean
  readonly endpointPath: string
  readonly cardUrl: string
  readonly advertiseUrl: string
  readonly inboundTasks: { readonly total: number; readonly working: number }
  readonly peers: readonly PeerStatus[]
}

function useStatus(): { status: A2AStatus | null; error: string | null } {
  const [status, setStatus] = useState<A2AStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    fetch('/a2a/status', { credentials: 'include' })
      .then(async response => response.ok
        ? await response.json() as A2AStatus
        : Promise.reject(new Error(`HTTP ${response.status}`)))
      .then((value) => { if (alive) setStatus(value) })
      .catch((cause: unknown) => { if (alive) setError(String(cause)) })
    return () => { alive = false }
  }, [])
  return { status, error }
}

/** Settings card body. */
export function A2ACard(props: PropsRuntime<'plugins.item'>) {
  const { status, error } = useStatus()
  if (props.view === 'summary') return <>A2A server, peers and inbound tasks.</>
  if (error !== null) return <p>A2A status unavailable: {error}</p>
  if (status === null) return <p>Loading A2A status…</p>
  return (
    <div>
      <h3>A2A</h3>
      <p>Server: {status.enabled ? 'enabled' : 'disabled'} · endpoint {status.endpointPath}</p>
      <p>Advertised: {status.advertiseUrl} · card {status.cardUrl}</p>
      <p>Inbound tasks: {status.inboundTasks.total} (working {status.inboundTasks.working})</p>
      <h4>Peers</h4>
      {status.peers.length === 0
        ? <p>No outbound peers configured.</p>
        : (
          <ul>
            {status.peers.map(peer => (
              <li key={peer.name}>
                {peer.name} — {peer.connected ? 'connected' : 'disconnected'} · {peer.url}
                {peer.tools.length > 0 ? ` · tools: ${peer.tools.join(', ')}` : ''}
              </li>
            ))}
          </ul>
        )}
    </div>
  )
}
