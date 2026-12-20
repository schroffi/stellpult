#!/usr/bin/env node
// Verbindungsprogramm (Prototyp): bindet Projektordner über das Claude Agent SDK an den Voice-Hub an –
// ohne tmux, ohne Entwickler-Flag, ohne Rückfrage beim Start. Claude läuft mit dem API-Schlüssel des Kunden.
//
//   node src/connector.ts [konfig.json]
//
// Konfiguration (Standard ~/.config/claude-voice/connector.json):
//   { "hub": "wss://voice.dev-tool.eu/channel",
//     "projects": [ { "room": "shop", "name": "Shop", "dir": "/home/me/shop" } ],
//     "model": "claude-opus-5-5" }               // optional
// Schlüssel (nie im Klartext in der Konfiguration, Dateien mit Rechten 600):
//   Hub-Schlüssel des Rechners:   VOICE_CHANNEL_KEY_FILE   (Standard ~/.config/claude-voice/key)
//   Claude-API-Schlüssel:         ANTHROPIC_API_KEY oder ANTHROPIC_API_KEY_FILE (Standard ~/.config/claude-voice/anthropic.key)
// Sitzungs-IDs (zum Fortsetzen): ~/.local/state/claude-voice/connector-sessions.json
// Übergabe ans Terminal (Befehl `stellpult`): Unix-Socket ~/.local/state/claude-voice/connector.sock

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { createSdkMcpServer, query, tool, type McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { serveHandoff } from './handoff.ts'
import { INSTRUCTIONS, ProjectSession, type QueryFn } from './session.ts'
import { SOCKET } from './terminal.ts'

const env = process.env
const home = homedir()
const CONFIG = process.argv[2] ?? `${home}/.config/claude-voice/connector.json`
const KEY_FILE = env.VOICE_CHANNEL_KEY_FILE ?? `${home}/.config/claude-voice/key`
const API_KEY_FILE = env.ANTHROPIC_API_KEY_FILE ?? `${home}/.config/claude-voice/anthropic.key`
const STATE = `${env.XDG_STATE_HOME ?? `${home}/.local/state`}/claude-voice/connector-sessions.json`
const log = (m: string) => process.stderr.write(`[connector] ${m}\n`)

type Config = { hub: string; projects: { room: string; name?: string; dir: string }[]; model?: string }

function readSecret(file: string, what: string): string {
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    log(`${what} fehlt: ${file}`)
    process.exit(2)
  }
}

const config = JSON.parse(readFileSync(CONFIG, 'utf8')) as Config
if (!config.hub || !Array.isArray(config.projects) || config.projects.length === 0) {
  log(`Konfiguration ${CONFIG}: "hub" und mindestens ein Eintrag in "projects" nötig`)
  process.exit(2)
}
const hubKey = env.VOICE_CHANNEL_KEY?.trim() || readSecret(KEY_FILE, 'Hub-Schlüssel')
// Claude über den API-Schlüssel des Kunden (Abo-Anmeldung ist für Fremdprodukte nicht vorgesehen)
if (!env.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = readSecret(API_KEY_FILE, 'Claude-API-Schlüssel')

const sessions: Record<string, string> = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {}
function remember(room: string, id: string): void {
  sessions[room] = id
  mkdirSync(dirname(STATE), { recursive: true })
  writeFileSync(`${STATE}.tmp`, JSON.stringify(sessions, null, 2), { mode: 0o600 })
  renameSync(`${STATE}.tmp`, STATE)
}

/** MCP-Server aus der .mcp.json des Projekts, ohne den Voice-Channel (der würde sich als zweiter Raum anmelden). */
function projectMcpServers(dir: string): Record<string, McpServerConfig> {
  try {
    const servers = JSON.parse(readFileSync(`${dir}/.mcp.json`, 'utf8')).mcpServers ?? {}
    delete servers.voice
    return servers
  } catch {
    return {}
  }
}

/** Echte Sitzung über das Agent SDK. */
const sdkQuery: QueryFn = ({ prompt, cwd, resume, say, canUseTool, abortController }) => {
  const voice = createSdkMcpServer({
    name: 'voice',
    tools: [
      tool(
        'sprechen',
        'Spricht den Text dem Benutzer über sein Headset vor. Einzige Möglichkeit, ihm zu antworten. Kurz, auf Deutsch, ohne Markdown.',
        { text: z.string().describe('Was gesagt werden soll') },
        async ({ text }) =>
          say(text)
            ? { content: [{ type: 'text', text: 'gesprochen' }] }
            : { content: [{ type: 'text', text: 'Keine Verbindung zum Hub, nicht gesprochen.' }], isError: true },
      ),
    ],
  })
  return query({
    prompt,
    options: {
      cwd,
      resume,
      abortController,
      model: config.model,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: INSTRUCTIONS },
      settingSources: ['user', 'project', 'local'], // CLAUDE.md und Freigaberegeln des Projekts wie im Terminal
      // nur ausdrücklich genannte MCP-Server: der Voice-Channel aus ~/.claude.json bliebe sonst geladen
      mcpServers: { ...projectMcpServers(cwd), voice },
      strictMcpConfig: true,
      allowedTools: ['mcp__voice__sprechen'],
      permissionMode: 'default',
      canUseTool: (name, input, { signal }) => canUseTool(name, input, signal),
    },
  })
}

const running = config.projects.map((p) => {
  const s = new ProjectSession({
    room: p.room,
    name: p.name ?? p.room,
    dir: p.dir,
    hubUrl: config.hub,
    key: hubKey,
    query: sdkQuery,
    resume: sessions[p.room],
    onSessionId: (id) => remember(p.room, id),
  })
  s.start()
  log(`Projekt ${p.dir} → Raum "${p.room}"${sessions[p.room] ? ' (setzt Sitzung fort)' : ''}`)
  return { ...p, name: p.name ?? p.room, session: s }
})
const handoff = serveHandoff(SOCKET, running, log)

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    handoff.close()
    await Promise.all(running.map((p) => p.session.stop()))
    process.exit(0)
  })
}
