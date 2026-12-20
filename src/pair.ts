#!/usr/bin/env node
// Diesen Rechner per QR-Code mit dem Hub koppeln: zeigt einen QR-Code, den man in der App scannt; danach
// legt der Hub den Rechner im Bereich der App an und dieses Programm bekommt seinen Rechner-Schlüssel.
//
//   node src/pair.ts <schlüsseldatei> [hub]      hub: wss://…/channel (Standard wie in configure.ts)
//
// Der Schlüssel wird nur in die Schlüsseldatei geschrieben (Rechte 600), nie angezeigt.

import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import QRCode from 'qrcode'
import { DEFAULT_HUB } from './configure.ts'

type Started = { code: string; secret: string; expires: number }
type Waited = { state: 'pending' } | { state: 'approved'; machine: string; key: string }

/** https-Basis des Hubs aus der Channel-Adresse (wss://host/channel → https://host). */
export function httpBase(hub: string): string {
  const u = new URL(hub)
  u.protocol = u.protocol === 'ws:' ? 'http:' : 'https:'
  u.pathname = ''
  u.search = ''
  return u.toString().replace(/\/$/, '')
}

/** Inhalt des QR-Codes: Hub (ohne Protokoll) und Kopplungscode. */
export function pairLink(base: string, code: string): string {
  return `stellpult://pair?hub=${encodeURIComponent(new URL(base).host)}&code=${encodeURIComponent(code)}`
}

async function getJson<T>(url: string): Promise<{ status: number; body: T }> {
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  return { status: r.status, body: (await r.json()) as T }
}

export async function pair(keyFile: string, hub: string, name = hostname(), log = console.log): Promise<string> {
  const base = httpBase(hub)
  const s = await getJson<Started>(`${base}/api/pair/start?name=${encodeURIComponent(name)}`)
  if (s.status !== 200) throw new Error(`Hub lehnt die Kopplung ab (${s.status})`)
  const link = pairLink(base, s.body.code)
  log('\nÖffne in der App Einstellungen → „Rechner hinzufügen“ und scanne diesen Code:\n')
  log(await QRCode.toString(link, { type: 'terminal', small: true }))
  log(`Ohne Kamera: Code in der App eingeben: ${s.body.code}`)
  log(`Gültig ${Math.round(s.body.expires / 60)} Minuten. Warte auf die Bestätigung in der App …`)

  const until = Date.now() + s.body.expires * 1000
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 2000))
    let w
    try {
      w = await getJson<Waited>(`${base}/api/pair/wait?code=${encodeURIComponent(s.body.code)}&secret=${encodeURIComponent(s.body.secret)}`)
    } catch {
      continue // Netz kurz weg: weiter versuchen
    }
    if (w.status === 404) break
    if (w.body.state === 'approved') {
      mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 })
      writeFileSync(`${keyFile}.tmp`, w.body.key + '\n', { mode: 0o600 })
      renameSync(`${keyFile}.tmp`, keyFile)
      log(`\nGekoppelt: Dieser Rechner heißt beim Hub „${w.body.machine}“.`)
      return w.body.machine
    }
  }
  throw new Error('Die Kopplung ist abgelaufen. Bitte noch einmal starten.')
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [keyFile, hub = DEFAULT_HUB] = process.argv.slice(2)
  if (!keyFile) {
    console.error('Aufruf: node src/pair.ts <schlüsseldatei> [hub]')
    process.exit(2)
  }
  pair(keyFile, hub).then(() => process.exit(0), (e: Error) => {
    console.error(e.message)
    process.exit(1)
  })
}
