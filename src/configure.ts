#!/usr/bin/env node
// Konfiguration des Verbindungsprogramms bearbeiten (vom Installer benutzt, auch von Hand nutzbar).
//
//   node src/configure.ts <konfig.json> hub <wss://…>             Hub-Adresse setzen
//   node src/configure.ts <konfig.json> add <ordner> [name]        Projekt hinzufügen (Raum aus dem Namen)
//   node src/configure.ts <konfig.json> remove <ordner|raum>       Projekt entfernen
//   node src/configure.ts <konfig.json> list                       Projekte zeigen
//   node src/configure.ts <konfig.json> session [ordner]           Sitzungs-ID des Projekts (Standard: aktueller Ordner)
//
// Schreibt atomar; die Datei enthält keine Schlüssel.

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, resolve } from 'node:path'

export type Project = { room: string; name: string; dir: string }
export type Config = { hub: string; projects: Project[]; model?: string }

export const DEFAULT_HUB = 'wss://voice.dev-tool.eu/channel'

/** Raumname wie ihn der Hub annimmt: klein, a–z, 0–9 und Bindestrich, höchstens 32 Zeichen. */
export function roomName(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '')
  return s || 'projekt'
}

export function load(file: string): Config {
  if (!existsSync(file)) return { hub: DEFAULT_HUB, projects: [] }
  const c = JSON.parse(readFileSync(file, 'utf8')) as Partial<Config>
  return { ...c, hub: c.hub || DEFAULT_HUB, projects: Array.isArray(c.projects) ? c.projects as Project[] : [] }
}

export function save(file: string, c: Config): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(`${file}.tmp`, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
}

/** Projekt hinzufügen; ein Ordner, der schon drin ist, wird nur umbenannt. Raumnamen bleiben eindeutig. */
export function addProject(c: Config, dir: string, name?: string): Project {
  const abs = resolve(dir)
  const label = (name ?? '').trim() || basename(abs)
  const existing = c.projects.find((p) => resolve(p.dir) === abs)
  if (existing) {
    existing.name = label
    return existing
  }
  const base = roomName(label)
  let room = base
  for (let i = 2; c.projects.some((p) => p.room === room); i++) room = `${base.slice(0, 29)}-${i}`
  const p = { room, name: label, dir: abs }
  c.projects.push(p)
  return p
}

export function removeProject(c: Config, what: string): boolean {
  const abs = resolve(what)
  const before = c.projects.length
  c.projects = c.projects.filter((p) => p.room !== what && resolve(p.dir) !== abs)
  return c.projects.length !== before
}

export const STATE = `${process.env.XDG_STATE_HOME ?? `${homedir()}/.local/state`}/claude-voice/connector-sessions.json`

/** Sitzungs-ID des Projekts, zu dem der Ordner gehört (auch aus einem Unterordner). */
export function sessionFor(c: Config, dir: string, state = STATE): { project?: Project; id?: string } {
  const abs = resolve(dir)
  const project = c.projects
    .filter((p) => abs === resolve(p.dir) || abs.startsWith(resolve(p.dir) + '/'))
    .sort((a, b) => b.dir.length - a.dir.length)[0]
  if (!project || !existsSync(state)) return { project }
  const ids = JSON.parse(readFileSync(state, 'utf8')) as Record<string, string>
  return { project, id: ids[project.room] }
}

export function main(argv: string[]): number {
  const [file, cmd, a, b] = argv
  const out = (m: string) => process.stdout.write(m + '\n')
  if (!file || !cmd) {
    out('Aufruf: configure.ts <konfig.json> hub|add|remove|list|session …')
    return 2
  }
  const c = load(file)
  switch (cmd) {
    case 'hub':
      if (!a || !/^wss?:\/\//.test(a)) {
        out('Hub-Adresse muss mit wss:// beginnen')
        return 2
      }
      c.hub = a
      break
    case 'add': {
      if (!a || !existsSync(a) || !statSync(a).isDirectory()) {
        out(`Ordner gibt es nicht: ${a ?? ''}`)
        return 2
      }
      const p = addProject(c, a, b)
      out(`Projekt „${p.name}“ (Raum ${p.room}): ${p.dir}`)
      break
    }
    case 'remove':
      if (!a || !removeProject(c, a)) {
        out(`Kein solches Projekt: ${a ?? ''}`)
        return 1
      }
      break
    case 'session': {
      const { project, id } = sessionFor(c, a ?? process.cwd())
      if (!project) {
        process.stderr.write('Dieser Ordner gehört zu keinem Sprach-Projekt (siehe list)\n')
        return 1
      }
      if (!id) {
        process.stderr.write(`Für „${project.name}“ gibt es noch keine Sitzung – erst einmal per App etwas sagen\n`)
        return 1
      }
      out(id)
      return 0
    }
    case 'list':
      for (const p of c.projects) out(`${p.room}\t${p.name}\t${p.dir}`)
      return 0
    default:
      out(`Unbekannter Befehl: ${cmd}`)
      return 2
  }
  save(file, c)
  return 0
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main(process.argv.slice(2)))
