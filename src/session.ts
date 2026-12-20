// Ein Projekt = eine Claude-Code-Sitzung über das Agent SDK + eine Verbindung zum Hub.
//
// Gesprochenes aus der App kommt als "utterance" und geht als Nutzernachricht in die laufende Sitzung
// (Streaming-Eingabe, die Sitzung bleibt offen). Claude antwortet über das Werkzeug "sprechen"; ruft es das
// in einem Zug nicht auf, wird der Ergebnistext vorgelesen. Freigaben fragt das SDK über canUseTool ab: sie
// gehen als "permission" an den Hub, der sie vorliest oder in der App zeigt, und warten auf das "verdict".
// Die Sitzungs-ID wird gespeichert; nach einem Neustart setzt das Programm die Sitzung fort (resume).
//
// Übergabe ans Terminal (src/handoff.ts, Befehl `stellpult`): release() parkt die Sitzung (laufender Zug wird
// zu Ende gebracht, dann endet die SDK-Abfrage, die Sitzungsdatei ist frei für Claude Code im Terminal).
// Gesprochenes während des Parkens wird gesammelt und meldet onWake; adopt(id) übernimmt die Sitzung wieder.

import { randomBytes } from 'node:crypto'
import WebSocket from 'ws'
import { parseHubMessage, type ToHub } from './protocol.ts'

export const INSTRUCTIONS = `Der Benutzer spricht mit dir über ein Headset (App „Stellpult“); seine Nachrichten stammen aus einer Spracherkennung und können Hörfehler enthalten. Deute sie sinnvoll und frag bei Unklarheit kurz nach.
Nachrichten, die mit [gesprochen] beginnen, kommen über die Stimme; die Sitzung kann zwischendurch auch im Terminal weitergeführt werden (Nachrichten ohne die Markierung).
Bei gesprochenen Nachrichten hört der Benutzer nur, was du mit dem Werkzeug "sprechen" sagst. Antworte immer darüber und schreib dieselbe Antwort zusätzlich als normalen Text (gern ausführlicher), damit sie im Verlauf nachzulesen ist. Für "sprechen":
- Deutsch, kurz, natürlich gesprochen; ein bis drei Sätze, außer der Benutzer will mehr.
- Kein Markdown, keine Aufzählungszeichen, keine Codeblöcke, keine langen Pfade, URLs oder Hashes.
- Vor längerer Arbeit zuerst kurz Bescheid geben, danach arbeiten und am Ende das Ergebnis sprechen.
Wird ein Werkzeugaufruf abgelehnt oder blockiert (Freigabe verweigert, Regel, Sperre), sag das sofort kurz über "sprechen" – was du vorhattest und wie es weitergeht –, damit der Benutzer es mitbekommt.
Freigaben werden vorgelesen: Schreib das Feld "description" bei Befehlen auf Deutsch, kurz und verständlich.`

/** Kennzeichnet Gesprochenes im Verlauf (sichtbar, wenn die Sitzung später im Terminal weiterläuft). */
export const VOICE_MARK = '[gesprochen]'

/** Für die Sprachausgabe: Markdown-Zeichen weg, die sonst mitgelesen würden. */
export function plain(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\*\*|__|`/g, '')
    .replace(/^\s{0,3}(#+|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .trim()
}

/** Was das SDK braucht; in Tests durch eine Attrappe ersetzt. */
export type Turn = AsyncIterable<{ type: 'user'; message: { role: 'user'; content: string }; parent_tool_use_id: null; origin: { kind: 'human' } }>
export type Permission = { behavior: 'allow'; updatedInput?: Record<string, unknown> } | { behavior: 'deny'; message: string }
export type QueryFn = (args: {
  prompt: Turn
  cwd: string
  resume?: string
  say: (text: string) => boolean
  canUseTool: (tool: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<Permission>
  abortController: AbortController
}) => AsyncIterable<{ type: string; subtype?: string; session_id?: string; result?: string; apiKeySource?: string; model?: string }>

export type ProjectOptions = {
  room: string // Raumname (beim Hub wird bei Rechner-Schlüsseln "<rechner>-<raum>" daraus)
  name: string // Anzeigename
  dir: string // Projektordner
  hubUrl: string
  key: string
  query: QueryFn
  resume?: string
  onSessionId?: (id: string) => void
  onWake?: () => void // Gesprochenes kam, während die Sitzung im Terminal liegt
  log?: (msg: string) => void
  retryMaxMs?: number
}

/** Wartende Nutzernachrichten als unendlicher Strom für die Streaming-Eingabe. */
class Inbox {
  private queue: string[] = []
  private wake?: () => void
  private closed = false
  push(text: string): void {
    this.queue.push(text)
    this.wake?.()
  }
  close(): void {
    this.closed = true
    this.wake?.()
  }
  async *stream(): Turn {
    while (!this.closed) {
      const text = this.queue.shift()
      if (text === undefined) {
        await new Promise<void>((r) => (this.wake = r))
        this.wake = undefined
        continue
      }
      yield { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, origin: { kind: 'human' } }
    }
  }
}

/** Vorzulesende Beschreibung: Befehle bringen eine eigene mit, Dateiwerkzeuge nur den Dateinamen. */
export function describe(tool: string, input: Record<string, unknown>): string {
  if (typeof input.description === 'string' && input.description.trim()) return input.description
  const file = typeof input.file_path === 'string' ? input.file_path.split('/').pop() : undefined
  if (file) return file // der Hub sagt schon „eine Datei schreiben/ändern:“
  return tool
}

function preview(tool: string, input: Record<string, unknown>): string {
  const v = tool === 'Bash' || tool === 'PowerShell' ? input.command : (input.file_path ?? input.path ?? input.url)
  const s = typeof v === 'string' ? v : JSON.stringify(input)
  return s.length > 300 ? `${s.slice(0, 300)} …` : s
}

export class ProjectSession {
  readonly session = `sdk-${process.pid}-${randomBytes(3).toString('hex')}`
  private ws?: WebSocket
  private ready = false
  private retryMs = 1000
  private stopped = false
  private inbox = new Inbox()
  private spokeThisTurn = false
  private sessionId?: string
  private open = new Map<string, { params: Omit<Extract<ToHub, { type: 'permission' }>, 'type'>; done: (p: Permission) => void }>()
  private readonly log: (msg: string) => void
  private running?: Promise<void>
  private readonly o: ProjectOptions
  private parked = false
  private parkedText: string[] = []
  private pending = 0 // eingereichte, noch nicht beendete Züge
  private idleWaiters: (() => void)[] = []
  private abort = new AbortController()
  /** Gesprochenes kam, während die Sitzung geparkt ist (die Übergabe hängt sich hier ein). */
  onWake?: () => void

  constructor(o: ProjectOptions) {
    this.o = o
    this.log = o.log ?? ((m) => process.stderr.write(`[connector ${o.room}] ${m}\n`))
    this.sessionId = o.resume
    this.onWake = o.onWake
  }

  start(): void {
    this.connect()
    this.running = this.run()
  }

  get id(): string | undefined {
    return this.sessionId
  }

  get isParked(): boolean {
    return this.parked
  }

  get isBusy(): boolean {
    return this.pending > 0
  }

  /** Spricht etwas über den Hub (z. B. Hinweise zur Übergabe). */
  announce(text: string): boolean {
    return this.send({ type: 'say', text })
  }

  /** Sitzung ans Terminal abgeben: laufenden Zug abwarten (force: abbrechen), dann die SDK-Abfrage beenden. */
  async release(force = false): Promise<string | undefined> {
    this.parked = true
    if (force) {
      for (const p of this.open.values()) p.done({ behavior: 'deny', message: 'Sitzung ins Terminal geholt' })
      this.open.clear()
      this.abort.abort()
    } else if (this.pending > 0) {
      await new Promise<void>((r) => this.idleWaiters.push(r))
    }
    if (!this.parked) return this.sessionId // inzwischen wieder übernommen
    this.inbox.close()
    await this.running?.catch(() => {})
    return this.sessionId
  }

  /** Sitzung (mit der ID aus dem Terminal) wieder über die Stimme führen; Gesammeltes wird eingereicht. */
  adopt(id?: string): void {
    if (id && id !== this.sessionId) {
      this.sessionId = id
      this.o.onSessionId?.(id)
    }
    if (!this.parked || this.stopped) return
    this.parked = false
    this.inbox = new Inbox()
    this.abort = new AbortController()
    for (const t of this.parkedText.splice(0)) this.submit(t)
    this.running = this.run()
  }

  /** Neue Sitzungs-ID aus dem Terminal (/clear, neue Sitzung), ohne die Sitzung zu übernehmen. */
  noteSessionId(id: string): void {
    if (id === this.sessionId) return
    this.sessionId = id
    this.o.onSessionId?.(id)
  }

  private submit(text: string): void {
    this.pending++
    this.inbox.push(`${VOICE_MARK} ${text}`)
  }

  private turnDone(all = false): void {
    this.pending = all ? 0 : Math.max(0, this.pending - 1)
    if (this.pending === 0) this.idleWaiters.splice(0).forEach((w) => w())
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.inbox.close()
    this.abort.abort()
    for (const p of this.open.values()) p.done({ behavior: 'deny', message: 'Verbindungsprogramm beendet' })
    this.open.clear()
    this.ws?.close()
    await this.running?.catch(() => {})
  }

  // ------------------------------------------------------------------ Hub

  private send(msg: ToHub): boolean {
    if (!this.ws || !this.ready || this.ws.readyState !== WebSocket.OPEN) return false
    this.ws.send(JSON.stringify(msg))
    return true
  }

  private connect(): void {
    if (this.stopped) return
    const sock = new WebSocket(this.o.hubUrl, { handshakeTimeout: 5000 })
    this.ws = sock
    sock.on('open', () => {
      const hello: ToHub = { type: 'hello', room: this.o.room, key: this.o.key, session: this.session, name: this.o.name }
      sock.send(JSON.stringify(hello))
    })
    sock.on('message', (data) => this.onHub(data.toString()))
    sock.on('close', () => {
      if (this.ready) this.log('Verbindung zum Hub getrennt, verbinde neu …')
      this.ready = false
      if (this.ws === sock) this.ws = undefined
      if (this.stopped) return
      setTimeout(() => this.connect(), this.retryMs)
      this.retryMs = Math.min(this.retryMs * 2, this.o.retryMaxMs ?? 30_000)
    })
    sock.on('error', () => {})
  }

  private resend(): void {
    for (const { params } of this.open.values()) this.send({ type: 'permission', ...params })
  }

  private onHub(raw: string): void {
    const msg = parseHubMessage(raw)
    if (!msg) return
    switch (msg.type) {
      case 'welcome':
        this.ready = true
        this.retryMs = 1000
        this.log(`mit Hub verbunden, Raum "${msg.room ?? this.o.room}"`)
        this.resend()
        return
      case 'job_joined':
        this.resend()
        return
      case 'error':
        this.log(`Hub meldet: ${msg.message}`)
        return
      case 'utterance': // nie loggen, was gesprochen wurde
        if (this.parked) {
          this.parkedText.push(msg.text)
          this.onWake?.()
        } else this.submit(msg.text)
        return
      case 'verdict': {
        const p = this.open.get(msg.request_id)
        if (!p) return
        this.open.delete(msg.request_id)
        p.done(msg.behavior === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: 'Vom Benutzer abgelehnt' })
        return
      }
    }
  }

  // ------------------------------------------------------------------ Claude

  private say = (text: string): boolean => {
    const t = text.trim()
    if (!t) return false
    this.spokeThisTurn = true
    return this.send({ type: 'say', text: t })
  }

  private canUseTool = (tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<Permission> => {
    const request_id = randomBytes(4).toString('hex')
    const params = {
      request_id,
      tool_name: tool,
      description: describe(tool, input),
      input_preview: preview(tool, input),
    }
    return new Promise<Permission>((resolve) => {
      const done = (p: Permission) => resolve(p.behavior === 'allow' ? { behavior: 'allow', updatedInput: input } : p)
      this.open.set(request_id, { params, done })
      signal.addEventListener('abort', () => {
        this.open.delete(request_id)
        resolve({ behavior: 'deny', message: 'abgebrochen' })
      })
      this.send({ type: 'permission', ...params }) // ohne Hub: wird beim (Wieder-)Verbinden geschickt
    })
  }

  private async run(): Promise<void> {
    while (!this.stopped && !this.parked) {
      try {
        const messages = this.o.query({
          prompt: this.inbox.stream(),
          cwd: this.o.dir,
          resume: this.sessionId,
          say: this.say,
          canUseTool: this.canUseTool,
          abortController: this.abort,
        })
        for await (const m of messages) {
          if (m.session_id && m.session_id !== this.sessionId) {
            this.sessionId = m.session_id
            this.o.onSessionId?.(m.session_id)
          }
          if (m.type === 'system' && m.subtype === 'init') this.log(`Sitzung bereit (Modell ${m.model ?? '?'}, Anmeldung ${m.apiKeySource ?? '?'})`)
          if (m.type === 'result') {
            // Zug zu Ende: hat Claude nichts gesprochen, den Ergebnistext vorlesen
            if (!this.spokeThisTurn && m.subtype === 'success' && m.result?.trim()) this.say(plain(m.result))
            else if (!this.spokeThisTurn && m.subtype !== 'success') this.say('Da ist etwas schiefgegangen, die Sitzung hat abgebrochen.')
            this.spokeThisTurn = false
            this.turnDone()
          }
        }
        this.turnDone(true)
        if (this.stopped || this.parked) return
        this.log('Sitzung beendet, starte neu …')
      } catch (e) {
        this.turnDone(true)
        if (this.stopped || this.parked) return
        this.log(`Sitzung abgebrochen: ${(e as Error).message}`)
      }
      this.inbox = new Inbox()
      await new Promise((r) => setTimeout(r, 5000))
    }
  }
}
