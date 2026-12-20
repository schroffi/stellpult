// Übergabe einer Sitzung zwischen Terminal (Befehl `stellpult`, src/terminal.ts) und Stimme (ProjectSession).
//
// Lokaler Unix-Socket (Rechte 600), je Zeile ein JSON-Objekt.
//   Terminal → Connector
//     {type:"attach", dir}          Terminal öffnet das Projekt, zu dem dir gehört → Antwort attached / error
//     {type:"session", id}          Claude Code im Terminal hat (neu) diese Sitzungs-ID (SessionStart-Hook)
//     {type:"busy"}                 Übernahme gewünscht, aber Claude arbeitet im Terminal noch (Hinweis an die Stimme)
//     {type:"released", id}         Terminal hat Claude Code beendet → Stimme übernimmt diese Sitzung
//     {type:"reclaim", force?}      Benutzer will zurück ins Terminal → Antwort waiting (optional), dann resume
//   Connector → Terminal
//     {type:"attached", room, name, dir, session?}
//     {type:"takeover"}             Gesprochenes ist da: Claude Code beenden, sobald es fertig ist
//     {type:"waiting"}              Stimme arbeitet noch an einem Zug
//     {type:"resume", session?}     Sitzung ist frei für das Terminal
//     {type:"error", message}
// Endet die Verbindung, während das Terminal die Sitzung hat, übernimmt die Stimme sie wieder.

import { chmodSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { dirname, sep } from 'node:path'
import type { ProjectSession } from './session.ts'

export type HandoffProject = { room: string; name: string; dir: string; session: ProjectSession }

type Msg = { type: string; [k: string]: unknown }

function real(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/** Projekt, zu dem der Ordner gehört (gleich oder darunter; das tiefste gewinnt). */
export function projectFor<T extends { dir: string }>(projects: T[], dir: string): T | undefined {
  const d = real(dir)
  return projects
    .filter((p) => {
      const r = real(p.dir)
      return d === r || d.startsWith(r.endsWith(sep) ? r : r + sep)
    })
    .sort((a, b) => real(b.dir).length - real(a.dir).length)[0]
}

export function lines(sock: Socket, on: (m: Msg) => void): void {
  let buf = ''
  sock.setEncoding('utf8')
  sock.on('data', (chunk: string) => {
    buf += chunk
    if (buf.length > 1_000_000) return sock.destroy()
    let i: number
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      try {
        const m = JSON.parse(line)
        if (m && typeof m.type === 'string') on(m)
      } catch {
        /* kaputte Zeile ignorieren */
      }
    }
  })
}

export function write(sock: Socket, m: Msg): void {
  if (!sock.destroyed) sock.write(`${JSON.stringify(m)}\n`)
}

export function serveHandoff(path: string, projects: HandoffProject[], log: (m: string) => void): Server {
  const attached = new Map<string, { sock: Socket; asked: boolean }>() // Raum → Terminal

  for (const p of projects) {
    const prev = p.session.onWake
    p.session.onWake = () => {
      prev?.()
      const t = attached.get(p.room)
      if (!t) return p.session.adopt() // kein Terminal (mehr): Stimme übernimmt sofort
      if (t.asked) return
      t.asked = true
      write(t.sock, { type: 'takeover' })
    }
  }

  const server = createServer((sock) => {
    let mine: HandoffProject | undefined
    let terminalHasIt = false
    let lastId: string | undefined

    lines(sock, async (m) => {
      if (m.type === 'attach' && !mine && typeof m.dir === 'string') {
        const p = projectFor(projects, m.dir)
        if (!p) return write(sock, { type: 'error', message: 'Dieser Ordner gehört zu keinem Sprach-Projekt.' })
        if (attached.has(p.room)) return write(sock, { type: 'error', message: `Projekt „${p.name}“ ist schon in einem anderen Terminal offen.` })
        mine = p
        attached.set(p.room, { sock, asked: false })
        if (p.session.isBusy) write(sock, { type: 'waiting' })
        lastId = await p.session.release()
        terminalHasIt = true
        log(`Projekt ${p.name}: Sitzung im Terminal`)
        return write(sock, { type: 'attached', room: p.room, name: p.name, dir: p.dir, session: lastId })
      }
      if (!mine) return
      const t = attached.get(mine.room)
      switch (m.type) {
        case 'session':
          if (typeof m.id === 'string' && terminalHasIt) {
            lastId = m.id
            mine.session.noteSessionId(m.id)
          }
          return
        case 'busy':
          mine.session.announce('Die Sitzung arbeitet gerade im Terminal. Ich übernehme, sobald sie fertig ist.')
          return
        case 'released':
          if (typeof m.id === 'string') lastId = m.id
          terminalHasIt = false
          if (t) t.asked = false
          log(`Projekt ${mine.name}: Sitzung über die Stimme`)
          mine.session.adopt(lastId)
          return
        case 'reclaim': {
          if (terminalHasIt) return write(sock, { type: 'resume', session: lastId })
          if (mine.session.isBusy && !m.force) write(sock, { type: 'waiting' })
          lastId = await mine.session.release(m.force === true)
          terminalHasIt = true
          log(`Projekt ${mine.name}: Sitzung zurück im Terminal`)
          return write(sock, { type: 'resume', session: lastId })
        }
      }
    })

    sock.on('close', () => {
      if (!mine) return
      if (attached.get(mine.room)?.sock === sock) attached.delete(mine.room)
      if (terminalHasIt) mine.session.adopt(lastId)
      log(`Projekt ${mine.name}: Terminal geschlossen, Sitzung über die Stimme`)
    })
    sock.on('error', () => {})
  })

  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  // Ordner muss uns gehören und privat sein (der Ersatzpfad liegt im gemeinsamen Temp-Ordner)
  const st = lstatSync(dirname(path))
  if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0) {
    throw new Error(`Ordner für den Übergabe-Socket ist nicht privat: ${dirname(path)}`)
  }
  rmSync(path, { force: true })
  const old = process.umask(0o177)
  server.listen(path, () => {
    process.umask(old)
    chmodSync(path, 0o600)
  })
  server.on('error', (e) => log(`Übergabe-Socket ${path}: ${e.message}`))
  return server
}
