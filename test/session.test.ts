// Ablauf eines Projekts ohne echtes Claude: nachgebauter Hub (WebSocket-Server) und eine Attrappe für das SDK.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WebSocketServer, type WebSocket } from 'ws'
import { describe, ProjectSession, type QueryFn } from '../src/session.ts'

function fakeHub() {
  const wss = new WebSocketServer({ port: 0 })
  const got: Record<string, unknown>[] = []
  let client: WebSocket | undefined
  const waiters: (() => void)[] = []
  wss.on('connection', (ws) => {
    client = ws
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString())
      got.push(m)
      if (m.type === 'hello') ws.send(JSON.stringify({ type: 'welcome', room: `m-${m.room}` }))
      waiters.splice(0).forEach((w) => w())
    })
  })
  const next = async (type: string) => {
    for (;;) {
      const i = got.findIndex((m) => m.type === type)
      if (i >= 0) return got.splice(i, 1)[0]
      await new Promise<void>((r) => waiters.push(r))
    }
  }
  const url = () => `ws://127.0.0.1:${(wss.address() as { port: number }).port}`
  return { wss, next, url, send: (m: object) => client!.send(JSON.stringify(m)), close: () => wss.close() }
}

test('Gesprochenes geht in die Sitzung, Antwort und Freigabe zurück an den Hub', async () => {
  const hub = fakeHub()
  await new Promise((r) => hub.wss.on('listening', r))
  const seen: { resume?: string; cwd: string }[] = []
  let decision: unknown

  // Attrappe: liest Nutzernachrichten, fragt bei „lösch“ eine Freigabe an, antwortet per sprechen
  const fake: QueryFn = async function* ({ prompt, cwd, resume, say, canUseTool }) {
    seen.push({ resume, cwd })
    yield { type: 'system', subtype: 'init', session_id: 'sess-1' }
    for await (const m of prompt) {
      const text = m.message.content
      assert.equal(m.origin.kind, 'human')
      if (text.includes('lösch')) {
        decision = await canUseTool('Bash', { command: 'rm -rf build', description: 'Build-Ordner löschen' }, new AbortController().signal)
        say(decision && (decision as { behavior: string }).behavior === 'allow' ? 'Gelöscht.' : 'Nicht gelöscht.')
        yield { type: 'result', subtype: 'success', session_id: 'sess-1', result: 'egal' }
      } else {
        yield { type: 'result', subtype: 'success', session_id: 'sess-1', result: `Antwort auf: ${text}` } // ohne sprechen
      }
    }
  }

  const ids: string[] = []
  const s = new ProjectSession({
    room: 'shop', name: 'Shop', dir: '/tmp/shop', hubUrl: hub.url(), key: 'k', query: fake,
    resume: 'alt', onSessionId: (id) => ids.push(id), log: () => {},
  })
  s.start()
  const hello = await hub.next('hello')
  assert.deepEqual([hello.room, hello.key, hello.name], ['shop', 'k', 'Shop'])
  assert.deepEqual(seen[0], { resume: 'alt', cwd: '/tmp/shop' })

  // ohne sprechen: der Ergebnistext wird vorgelesen; neue Sitzungs-ID gemerkt
  hub.send({ type: 'utterance', text: 'Wie geht es?', device: 'ip', turn: '1' })
  assert.equal((await hub.next('say')).text, 'Antwort auf: [gesprochen] Wie geht es?')
  assert.deepEqual(ids, ['sess-1'])

  // Freigabe: geht an den Hub, nach Neuverbinden erneut, Entscheidung kommt zurück
  hub.send({ type: 'utterance', text: 'lösch den Build', device: 'ip', turn: '2' })
  const perm = await hub.next('permission')
  assert.deepEqual([perm.tool_name, perm.description, perm.input_preview], ['Bash', 'Build-Ordner löschen', 'rm -rf build'])
  hub.send({ type: 'job_joined' })
  assert.equal((await hub.next('permission')).request_id, perm.request_id)
  hub.send({ type: 'verdict', request_id: 'falsch', behavior: 'allow' }) // unbekannte ID: ignoriert
  hub.send({ type: 'verdict', request_id: perm.request_id, behavior: 'allow' })
  assert.equal((await hub.next('say')).text, 'Gelöscht.')
  assert.deepEqual(decision, { behavior: 'allow', updatedInput: { command: 'rm -rf build', description: 'Build-Ordner löschen' } })

  await s.stop()
  hub.close()
})

test('Ablehnen per Hub und Neustart der Sitzung mit resume', async () => {
  const hub = fakeHub()
  await new Promise((r) => hub.wss.on('listening', r))
  const resumes: (string | undefined)[] = []
  let runs = 0
  const fake: QueryFn = async function* ({ prompt, resume, canUseTool, say }) {
    resumes.push(resume)
    runs++
    yield { type: 'system', subtype: 'init', session_id: `s${runs}` }
    if (runs === 1) throw new Error('Prozess beendet') // erster Lauf bricht ab
    for await (const _ of prompt) {
      const d = await canUseTool('Write', { file_path: '/etc/x' }, new AbortController().signal)
      say(d.behavior)
      yield { type: 'result', subtype: 'success', session_id: `s${runs}` }
    }
  }
  const s = new ProjectSession({ room: 'r', name: 'R', dir: '/tmp', hubUrl: hub.url(), key: 'k', query: fake, log: () => {} })
  s.start()
  await hub.next('hello')
  // Neustart nach 5 s mit der Sitzungs-ID aus dem ersten Lauf
  for (let i = 0; i < 80 && runs < 2; i++) await new Promise((r) => setTimeout(r, 100))
  assert.deepEqual(resumes, [undefined, 's1'])
  hub.send({ type: 'utterance', text: 'schreib', device: 'ip', turn: '1' })
  const perm = await hub.next('permission')
  assert.equal(perm.input_preview, '/etc/x')
  hub.send({ type: 'verdict', request_id: perm.request_id, behavior: 'deny' })
  assert.equal((await hub.next('say')).text, 'deny')
  await s.stop()
  hub.close()
})

test('Beschreibung der Freigabe', () => {
  assert.equal(describe('Bash', { command: 'ls', description: 'Dateien auflisten' }), 'Dateien auflisten')
  assert.equal(describe('Write', { file_path: '/root/p/notiz.txt' }), 'notiz.txt')
  assert.equal(describe('Edit', { file_path: 'a/b.ts' }), 'b.ts')
  assert.equal(describe('WebFetch', { url: 'https://x' }), 'WebFetch')
})
