#!/usr/bin/env node
// Befehl `stellpult` – ein Einstieg für alles:
//
//   stellpult [optionen für claude]        Claude Code im Projekt, dieselbe Sitzung wie die Stimme (terminal.ts)
//   stellpult setup [--pair|--key|…]       einrichten: koppeln, Claude-Schlüssel, Projekte, Hintergrunddienst
//   stellpult projekte [add|remove|list]   Projekte ansehen oder ändern (danach: stellpult neustart)
//   stellpult neustart                     Hintergrunddienst neu starten
//   stellpult entfernen                    Hintergrunddienst abmelden (danach: npm uninstall -g stellpult)
//   stellpult connector                    der Hintergrunddienst selbst (startet setup als Dienst)
//   stellpult --version
//
// Alles, was kein eigener Befehl ist, geht unverändert an `claude`.

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..')
const CONF = `${homedir()}/.config/claude-voice/connector.json`
const version = () => (JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8')) as { version: string }).version

/** install.sh aus dem Paket, im Paketmodus: nichts kopieren, nichts nachinstallieren. */
function setup(args: string[]): number {
  const r = spawnSync('bash', [join(PKG, 'install.sh'), ...args], {
    stdio: 'inherit',
    env: {
      ...process.env,
      STELLPULT_PKG: PKG,
      STELLPULT_ENTRY: fileURLToPath(import.meta.url),
      // aus npm (dist/) gibt npm den Befehl vor; aus dem Repo legt install.sh ihn in ~/.local/bin an
      STELLPULT_NPM: import.meta.url.endsWith('/dist/cli.js') ? '1' : '',
    },
  })
  return r.status ?? 1
}

const HELP = `stellpult {v} – mit Claude Code sprechen, im Terminal weiterarbeiten

  stellpult                       im Projektordner: Claude Code mit der Sitzung der Stimme
  stellpult setup                 einrichten (QR-Code, Claude-Schlüssel, Projekte, Dienst)
  stellpult setup --pair          Rechner neu koppeln
  stellpult projekte              eingetragene Projekte
  stellpult projekte add <ordner> [name]   |   remove <raum>
  stellpult neustart              Hintergrunddienst neu starten (nach Änderungen an Projekten)
  stellpult entfernen             Hintergrunddienst abmelden
  stellpult --version

Weitere Optionen gehen an claude, z. B. stellpult --model opus.
`

export async function run(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv
  switch (cmd) {
    case 'setup':
      return setup(rest)
    case 'entfernen':
    case 'uninstall':
      return setup(['--uninstall'])
    case 'neustart':
      return setup(['--restart'])
    case 'projekte': {
      const { main } = await import('./configure.ts')
      return main([CONF, ...(rest.length ? rest : ['list'])])
    }
    case 'connector':
      // connector.ts liest die Konfiguration aus argv[2] und läuft beim Import los
      process.argv.splice(2, 1)
      await import('./connector.ts')
      return -1 // läuft weiter, bis ein Signal kommt
    case '_pair': {
      const { pair } = await import('./pair.ts')
      const { DEFAULT_HUB } = await import('./configure.ts')
      const [keyFile, hub = DEFAULT_HUB] = rest
      await pair(keyFile!, hub)
      return 0
    }
    case '_config': {
      const { main } = await import('./configure.ts')
      return main(rest)
    }
    case '--version':
    case '-v':
      console.log(version())
      return 0
    case 'hilfe':
    case '--hilfe':
      process.stdout.write(HELP.replace('{v}', version()))
      return 0
    default: {
      const { main } = await import('./terminal.ts')
      return main(argv)
    }
  }
}

run(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exit(code)
  },
  (e: Error) => {
    console.error(`Fehler: ${e.message}`)
    process.exit(1)
  },
)
