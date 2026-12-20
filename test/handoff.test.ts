// Übergabe zwischen Terminal (src/terminal.ts mit einer Attrappe für Claude Code) und Stimme (ProjectSession mit
// SDK-Attrappe) über den lokalen Socket: dieselbe Sitzung wandert hin und her.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocketServer, type WebSocket } from 'ws'
import { projectFor, serveHandoff } from '../src/handoff.ts'
import { ProjectSession, type QueryFn } from '../src/session.ts'

const until = async (cond: () => boolean, what: string, ms = 5000) => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error(`Zeitüberschreitung: ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

test('projectFor: Ordner und Unterordner, tiefstes Projekt gewinnt', () => {
  const ps = [{ dir: '/a/shop' }, { dir: '/a/shop/app' }, { dir: '/a/blog' }]
  assert.equal(projectFor(ps, '/a/shop')?.dir, '/a/shop')
  assert.equal(projectFor(ps, '/a/shop/src')?.dir, '/a/shop')
  assert.equal(projectFor(ps, '/a/shop/app/lib')?.dir, '/a/shop/app')
  assert.equal(projectFor(ps, '/a/shopping'), undefined)
})

test('Sitzung wandert zwischen Terminal und Stimme', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'handoff-test-'))
  const proj = join(tmp, 'shop')
  const fake = join(tmp, 'fake')
  mkdirSync(join(proj, 'src'), { recursive: true })
  mkdirSync(fake)
  const claudeBin = join(tmp, 'claude')
  writeFileSync(claudeBin, `#!/bin/sh\nexec node ${join(import.meta.dirname, 'fake-claude.mjs')} "$@"\n`, { mode: 0o755 })
  const calls = () =>
    existsSync(join(fake, 'log')) ? readFileSync(join(fake, 'log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []

  // Hub
  const wss = new WebSocketServer({ port: 0 })
  await new Promise((r) => wss.on('listening', r))
  let client: WebSocket | undefined
  const said: string[] = []
  wss.on('connection', (ws) => {
    client = ws
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString())
      if (m.type === 'hello') ws.send(JSON.stringify({ type: 'welcome', room: m.room }))
      if (m.type === 'say') said.push(m.text)
    })
  })
  const speak = (text: string) => client!.send(JSON.stringify({ type: 'utterance', text, device: 'ip', turn: '1' }))

  // SDK-Attrappe: merkt sich, mit welcher Sitzung sie fortgesetzt wurde, und antwortet
  const resumes: (string | undefined)[] = []
  const sdk: QueryFn = async function* ({ prompt, resume, say }) {
    resumes.push(resume)
    const id = resume ?? 'sdk-1'
    yield { type: 'system', subtype: 'init', session_id: id }
    for await (const m of prompt) {
      say(`Stimme: ${m.message.content}`)
      yield { type: 'result', subtype: 'success', session_id: id, result: '' }
    }
  }
  const ids: string[] = []
  const session = new ProjectSession({
    room: 'shop', name: 'Shop', dir: proj, hubUrl: `ws://127.0.0.1:${(wss.address() as { port: number }).port}`,
    key: 'k', query: sdk, onSessionId: (id) => ids.push(id), log: () => {},
  })
  session.start()
  await until(() => client !== undefined && session.id === 'sdk-1', 'Sitzung bereit')

  const sock = join(tmp, 'c.sock')
  const server = serveHandoff(sock, [{ room: 'shop', name: 'Shop', dir: proj, session }], () => {})
  await new Promise((r) => server.on('listening', r))

  // 1. Terminal öffnen (aus einem Unterordner): Claude Code setzt die Sitzung der Stimme fort, im Projektordner
  writeFileSync(join(fake, 'next-id'), 'tui-2') // Claude Code vergibt beim Fortsetzen eine neue ID
  const term = spawn(process.execPath, [join(import.meta.dirname, '../src/terminal.ts')], {
    cwd: join(proj, 'src'),
    env: { ...process.env, STELLPULT_SOCKET: sock, STELLPULT_CLAUDE: claudeBin, FAKE_DIR: fake },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let termOut = ''
  term.stderr.on('data', (d) => (termOut += d))
  const ready = () => {
    if (!existsSync(join(fake, 'ready'))) return false
    rmSync(join(fake, 'ready'))
    return true
  }
  await until(ready, 'Claude Code gestartet')
  assert.deepEqual(calls()[0].slice(0, 2), ['--resume', 'sdk-1'])
  assert.ok(session.isParked)
  await until(() => session.id === 'tui-2', 'neue Sitzungs-ID aus dem Terminal')

  // 2. Gesprochenes: Terminal-Claude wird beendet, die Stimme setzt tui-2 fort und antwortet
  speak('Wie weit sind wir?')
  await until(() => said.includes('Stimme: [gesprochen] Wie weit sind wir?'), 'Antwort über die Stimme')
  assert.equal(calls()[1], 'SIGTERM')
  assert.equal(resumes.at(-1), 'tui-2')
  assert.ok(!session.isParked)
  await until(() => /läuft jetzt über die Stimme/.test(termOut), 'Hinweis im Terminal')

  // 3. Enter im Terminal: zurück, Claude Code setzt dieselbe Sitzung fort
  writeFileSync(join(fake, 'busy-start'), '') // diesmal arbeitet Claude im Terminal gerade
  term.stdin.write('\n')
  await until(ready, 'Claude Code wieder gestartet')
  assert.deepEqual(calls()[2].slice(0, 2), ['--resume', 'tui-2'])
  assert.ok(session.isParked)

  // 4. Gesprochenes, während Claude im Terminal arbeitet: Hinweis, Übernahme erst nach dem Zug
  speak('Und jetzt?')
  await until(() => said.some((s) => s.includes('arbeitet gerade im Terminal')), 'Hinweis „arbeitet gerade“')
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(calls().length, 3, 'nicht mitten im Zug beendet')
  writeFileSync(join(fake, 'stop-busy'), '')
  await until(() => said.includes('Stimme: [gesprochen] Und jetzt?'), 'Antwort nach dem Zug')
  assert.equal(calls()[3], 'SIGTERM')

  // 5. Zurück ins Terminal und dort normal beenden: Stimme übernimmt wieder, Programm endet
  term.stdin.write('\n')
  await until(ready, 'Claude Code ein drittes Mal')
  writeFileSync(join(fake, 'quit'), '')
  const code = await new Promise((r) => term.on('exit', r))
  assert.equal(code, 0)
  await until(() => !session.isParked, 'Stimme hat die Sitzung wieder')
  speak('Noch da?')
  await until(() => said.includes('Stimme: [gesprochen] Noch da?'), 'Antwort nach Terminal-Ende')

  assert.deepEqual(ids, ['sdk-1', 'tui-2'])

  server.close()
  await session.stop()
  wss.close()
  rmSync(tmp, { recursive: true, force: true })
})
