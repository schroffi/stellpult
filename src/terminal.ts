#!/usr/bin/env node
// Befehl `stellpult`: Claude Code im Terminal, mit Übergabe an die Stimme und zurück – dieselbe Sitzung.
//
//   stellpult [weitere Optionen für claude]
//
// Im Projektordner (oder darunter) aufrufen. Das Programm meldet sich beim Connector (src/handoff.ts) und startet
// Claude Code mit der Sitzung des Projekts. Kommt Gesprochenes aus der App, wartet es, bis Claude im Terminal
// fertig ist, beendet es und der Connector führt dieselbe Sitzung über die Stimme weiter. Mit Enter holt man sie
// zurück ins Terminal (mit dem ganzen Verlauf). Ohne laufenden Connector startet einfach Claude Code.
//
// Sitzungs-ID und Arbeitszustand kommen über Hooks (nur für diesen Aufruf, per --settings):
//   SessionStart → session.json, UserPromptSubmit → busy anlegen, Stop/Notification(idle_prompt) → busy löschen.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { lines, write } from './handoff.ts'

const env = process.env
/** Socket des Connectors; Unix-Sockets vertragen nur ~100 Zeichen Pfad, sonst ein kurzer im Temp-Ordner. */
export function socketPath(): string {
  if (env.STELLPULT_SOCKET) return env.STELLPULT_SOCKET
  const p = `${env.XDG_STATE_HOME ?? `${homedir()}/.local/state`}/claude-voice/connector.sock`
  return Buffer.byteLength(p) <= 100 ? p : join(tmpdir(), `stellpult-${process.getuid?.() ?? 'u'}`, 'connector.sock')
}
export const SOCKET = socketPath()
const CLAUDE = env.STELLPULT_CLAUDE ?? 'claude'
const BUSY_MAX_MS = 30 * 60_000 // ein vergessenes busy (z. B. nach Abbruch mit Esc) blockiert nicht ewig

type Msg = { type: string; [k: string]: unknown }

const out = (s: string) => process.stderr.write(`\x1b[1;33m▌\x1b[0m ${s}\n`)

/** Hooks dieses Aufrufs. $STELLPULT_HANDOFF zeigt auf ein privates Zwischenverzeichnis. */
export function hookSettings(): string {
  const cmd = (c: string) => [{ hooks: [{ type: 'command', command: c }] }]
  return JSON.stringify({
    hooks: {
      SessionStart: cmd('cat > "$STELLPULT_HANDOFF/session.json"'),
      UserPromptSubmit: cmd('touch "$STELLPULT_HANDOFF/busy"'),
      Stop: cmd('rm -f "$STELLPULT_HANDOFF/busy"'),
      Notification: [{ matcher: 'idle_prompt', hooks: [{ type: 'command', command: 'rm -f "$STELLPULT_HANDOFF/busy"' }] }],
    },
  })
}

/** Terminal nach einem beendeten Vollbildprogramm wieder benutzbar machen. */
function resetTerminal(): void {
  if (!process.stdout.isTTY) return
  process.stdout.write('\x1b[?1049l\x1b[?25h\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[0m\n')
  spawnSync('stty', ['sane'], { stdio: 'inherit' })
}

/** Eine Zeile von der Tastatur; cancel() gibt die Eingabe wieder frei (bevor Claude Code sie bekommt). */
function readLine(): { line: Promise<string | null>; cancel: () => void } {
  const rl = createInterface({ input: process.stdin })
  let done = false
  const line = new Promise<string | null>((resolve) => {
    rl.once('line', (l) => {
      done = true
      rl.close()
      resolve(l)
    })
    rl.once('close', () => {
      if (!done) resolve(null)
    })
  })
  const cancel = () => {
    done = true
    rl.close()
    process.stdin.pause()
  }
  return { line, cancel }
}

class Link {
  private queue: Msg[] = []
  private waiters: ((m: Msg | null) => void)[] = []
  private closed = false
  onTakeover?: () => void
  readonly sock: Socket
  constructor(sock: Socket) {
    this.sock = sock
    lines(sock, (m) => {
      if (m.type === 'takeover') return this.onTakeover?.()
      const w = this.waiters.shift()
      if (w) w(m)
      else this.queue.push(m)
    })
    sock.on('close', () => {
      this.closed = true
      this.waiters.splice(0).forEach((w) => w(null))
    })
  }
  send(m: Msg): void {
    write(this.sock, m)
  }
  next(): Promise<Msg | null> {
    const m = this.queue.shift()
    if (m) return Promise.resolve(m)
    if (this.closed) return Promise.resolve(null)
    return new Promise((r) => this.waiters.push(r))
  }
}

function connectSocket(path: string): Promise<Socket | null> {
  return new Promise((resolve) => {
    if (!existsSync(path)) return resolve(null)
    const s = connect(path)
    s.once('connect', () => resolve(s))
    s.once('error', () => resolve(null))
  })
}

function runClaude(args: string[], cwd: string, extraEnv: Record<string, string> = {}): ChildProcess {
  return spawn(CLAUDE, args, { cwd, stdio: 'inherit', env: { ...env, ...extraEnv } })
}

const exited = (c: ChildProcess) =>
  new Promise<number>((r) => (c.exitCode !== null ? r(c.exitCode) : c.once('exit', (code, sig) => r(code ?? (sig ? 1 : 0)))))

export async function main(userArgs: string[]): Promise<number> {
  const sock = await connectSocket(SOCKET)
  if (!sock) {
    out('Stellpult-Connector läuft nicht – Claude Code startet ohne Übergabe an die Stimme.')
    return exited(runClaude(userArgs, process.cwd()))
  }
  const link = new Link(sock)
  link.send({ type: 'attach', dir: process.cwd() })
  let m = await link.next()
  if (m?.type === 'waiting') {
    out('Die Stimme arbeitet gerade in dieser Sitzung – ich warte, bis sie fertig ist …')
    m = await link.next()
  }
  if (m?.type !== 'attached') {
    if (m?.type === 'error') out(String(m.message))
    sock.destroy()
    out('Claude Code startet ohne Übergabe an die Stimme.')
    return exited(runClaude(userArgs, process.cwd()))
  }
  const name = String(m.name)
  const dir = String(m.dir)
  let session = typeof m.session === 'string' ? m.session : undefined

  const hand = mkdtempSync(join(tmpdir(), 'stellpult-'))
  const settings = hookSettings()
  const readSession = (): string | undefined => {
    try {
      const id = JSON.parse(readFileSync(join(hand, 'session.json'), 'utf8')).session_id
      return typeof id === 'string' ? id : undefined
    } catch {
      return undefined
    }
  }
  const busy = (): boolean => {
    try {
      return Date.now() - statSync(join(hand, 'busy')).mtimeMs < BUSY_MAX_MS
    } catch {
      return false
    }
  }

  // Ctrl+C gehört Claude Code; das Programm selbst ignoriert es, solange Claude läuft
  const ignore = () => {}
  try {
    out(`Projekt „${name}“ – Gesprochenes aus der App übernimmt diese Sitzung.`)
    for (;;) {
      rmSync(join(hand, 'busy'), { force: true })
      const args = [...(session ? ['--resume', session] : []), '--settings', settings, ...userArgs]
      const child = runClaude(args, dir, { STELLPULT_HANDOFF: hand })
      process.on('SIGINT', ignore)
      let takeover = false
      let lastSeen: string | undefined
      const watch = setInterval(() => {
        const id = readSession()
        if (id && id !== lastSeen) {
          lastSeen = id
          session = id
          link.send({ type: 'session', id })
        }
      }, 300)
      link.onTakeover = async () => {
        if (takeover) return
        takeover = true
        await new Promise((r) => setTimeout(r, 1000)) // gerade abgeschickte Eingabe: Hook braucht einen Moment
        if (busy()) {
          link.send({ type: 'busy' })
          while (busy() && child.exitCode === null) await new Promise((r) => setTimeout(r, 300))
        }
        if (child.exitCode === null) child.kill('SIGTERM')
        setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), 5000).unref()
      }
      const code = await exited(child)
      clearInterval(watch)
      process.off('SIGINT', ignore)
      session = readSession() ?? session
      if (!takeover) {
        link.send({ type: 'released', id: session }) // Terminal zu Ende: Stimme führt die Sitzung weiter
        sock.end()
        return code
      }

      resetTerminal()
      link.send({ type: 'released', id: session })
      out(`Die Sitzung „${name}“ läuft jetzt über die Stimme.`)
      out('Enter: zurück ins Terminal · Strg+C: beenden (die Stimme macht weiter)')
      const line = await readLine().line
      process.stdin.pause()
      if (line === null) {
        sock.end()
        return 0
      }
      link.send({ type: 'reclaim' })
      let r = await link.next()
      if (r?.type === 'waiting') {
        out('Die Stimme arbeitet noch an einem Schritt – ich warte. Enter: sofort abbrechen und übernehmen')
        const enter = readLine()
        void enter.line.then((l) => l !== null && link.send({ type: 'reclaim', force: true }))
        r = await link.next()
        enter.cancel()
      }
      if (r?.type !== 'resume') {
        out('Verbindung zum Connector verloren.')
        return 1
      }
      if (typeof r.session === 'string') session = r.session
      out('Sitzung zurück im Terminal.')
    }
  } finally {
    rmSync(hand, { recursive: true, force: true })
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      out(`Fehler: ${(e as Error).message}`)
      process.exit(1)
    },
  )
}
