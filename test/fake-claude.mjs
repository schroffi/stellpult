// Attrappe für Claude Code im Terminal: protokolliert die Aufrufe, führt die Hooks aus --settings aus und
// reagiert auf Steuerdateien in $FAKE_DIR (next-id, busy-start, stop-busy, quit).
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'

const args = process.argv.slice(2)
const dir = process.env.FAKE_DIR
fs.appendFileSync(`${dir}/log`, `${JSON.stringify(args)}\n`)
const settings = JSON.parse(args[args.indexOf('--settings') + 1])
const ri = args.indexOf('--resume')
let id = ri >= 0 ? args[ri + 1] : 'neu'
if (fs.existsSync(`${dir}/next-id`)) {
  id = fs.readFileSync(`${dir}/next-id`, 'utf8').trim()
  fs.rmSync(`${dir}/next-id`)
}
const run = (ev, input) => {
  for (const h of settings.hooks[ev] ?? []) for (const x of h.hooks) spawnSync('sh', ['-c', x.command], { input: JSON.stringify(input) })
}
run('SessionStart', { session_id: id, source: ri >= 0 ? 'resume' : 'startup' })
if (fs.existsSync(`${dir}/busy-start`)) {
  fs.rmSync(`${dir}/busy-start`)
  run('UserPromptSubmit', {})
}
setInterval(() => {
  if (fs.existsSync(`${dir}/stop-busy`)) {
    fs.rmSync(`${dir}/stop-busy`)
    run('Stop', {})
  }
  if (fs.existsSync(`${dir}/quit`)) {
    fs.rmSync(`${dir}/quit`)
    process.exit(0)
  }
}, 50)
process.on('SIGTERM', () => {
  fs.appendFileSync(`${dir}/log`, '"SIGTERM"\n')
  process.exit(143)
})
fs.writeFileSync(`${dir}/ready`, String(process.pid)) // Hooks gelaufen, SIGTERM-Behandlung steht
