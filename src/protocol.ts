// Nachrichten zwischen Verbindungsprogramm und Hub: dieselben wie beim Voice-Channel (channel/src/protocol.ts),
// damit Hub und App nichts davon merken, ob ein Raum über den Channel oder das Agent SDK angebunden ist.

/** Verbindungsprogramm → Hub */
export type ToHub =
  | { type: 'hello'; room: string; key: string; session: string; name?: string }
  | { type: 'say'; text: string }
  | { type: 'permission'; request_id: string; tool_name: string; description: string; input_preview: string }

/** Hub → Verbindungsprogramm */
export type FromHub =
  | { type: 'welcome'; room?: string }
  | { type: 'job_joined' }
  | { type: 'error'; message: string }
  | { type: 'utterance'; text: string; device: string; turn: string }
  | { type: 'verdict'; request_id: string; behavior: 'allow' | 'deny' }

export function parseHubMessage(raw: string): FromHub | null {
  let m: unknown
  try {
    m = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof m !== 'object' || m === null) return null
  const o = m as Record<string, unknown>
  switch (o.type) {
    case 'welcome':
      return typeof o.room === 'string' ? { type: 'welcome', room: o.room } : { type: 'welcome' }
    case 'job_joined':
      return { type: 'job_joined' }
    case 'error':
      return typeof o.message === 'string' ? { type: 'error', message: o.message } : null
    case 'utterance':
      if (typeof o.text !== 'string' || !o.text.trim()) return null
      return {
        type: 'utterance',
        text: o.text,
        device: typeof o.device === 'string' ? o.device : 'unbekannt',
        turn: typeof o.turn === 'string' ? o.turn : String(o.turn ?? ''),
      }
    case 'verdict':
      if (typeof o.request_id !== 'string') return null
      if (o.behavior !== 'allow' && o.behavior !== 'deny') return null
      return { type: 'verdict', request_id: o.request_id, behavior: o.behavior }
    default:
      return null
  }
}
