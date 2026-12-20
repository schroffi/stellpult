# Stellpult

Mit Claude Code sprechen. Stellpult verbindet die Claude-Code-Sitzungen auf deinem Rechner oder Server mit der Stellpult-App: Du redest über Kopfhörer mit der Sitzung eines Projekts, Claude antwortet mit Stimme, und Freigaben bestätigst du in der App. Im Terminal arbeitest du mit **derselben Sitzung** weiter, mit dem ganzen Verlauf.

Spracherkennung und Sprachausgabe laufen auf dem Telefon. Über das Netz gehen nur Text und Freigaben.

## Installieren

Voraussetzungen: Linux oder macOS, [Node.js](https://nodejs.org) 24 oder neuer, ein Claude-API-Schlüssel ([console.anthropic.com](https://console.anthropic.com) → API Keys) und die Stellpult-App.

```
npm install -g stellpult
stellpult setup
```

`stellpult setup` führt dich durch alles:

1. **Koppeln:** Ein QR-Code erscheint im Terminal. In der App: Einstellungen → „Rechner hinzufügen“ → scannen.
2. **Claude-API-Schlüssel** eingeben (wird nicht angezeigt).
3. **Projektordner** angeben, die per Sprache erreichbar sein sollen.
4. Ein **Hintergrunddienst** wird eingerichtet (Linux: systemd, macOS: launchd) und startet mit dem Rechner.

Auf einem Linux-Server als normaler Benutzer einmal `loginctl enable-linger $USER`, damit der Dienst auch ohne Anmeldung läuft.

## Benutzen

- **Sprechen:** In der App das Projekt wählen und lossprechen.
- **Im Terminal:** Im Projektordner `stellpult` statt `claude` aufrufen (weitere Optionen gehen an `claude`). Claude Code startet mit der Sitzung, die auch die Stimme führt.
  - Sprichst du in der App, wartet Stellpult, bis Claude im Terminal mit dem laufenden Schritt fertig ist, und übergibt die Sitzung an die Stimme. Im Terminal steht dann „läuft jetzt über die Stimme“.
  - **Enter** holt sie zurück ins Terminal, mit allem, was per Stimme passiert ist. Arbeitet die Stimme gerade, wird gewartet; ein zweites Enter bricht den Schritt ab.
  - Beendest du Claude Code im Terminal, macht die Stimme weiter.
  - Gesprochenes steht im Verlauf mit der Markierung `[gesprochen]`.

```
stellpult projekte                          eingetragene Projekte
stellpult projekte add ~/shop Shop          Projekt hinzufügen
stellpult projekte remove shop              Projekt entfernen
stellpult neustart                          Dienst neu starten (nach Änderungen an Projekten)
stellpult setup --pair                      Rechner neu koppeln
stellpult entfernen                         Dienst abmelden; danach: npm uninstall -g stellpult
stellpult hilfe
```

Aktualisieren: `npm update -g stellpult`, dann `stellpult neustart`.

## Was Stellpult auf deinem Rechner tut

Damit du weißt, was du installierst:

- **Nur ausgehende Verbindung** zum Stellpult-Hub (WebSocket über TLS). Es wird kein Port geöffnet.
- **Kein root nötig.** Programm, Dienst und Daten liegen in deinem Benutzerkonto.
- **Schlüssel** liegen nur in `~/.config/claude-voice/` mit Rechten 600. Sie stehen nie in der Konfiguration oder im Protokoll. Gesprochenes wird nicht protokolliert.
- **Claude Code mit deinen Regeln:** Je Projekt läuft eine Claude-Code-Sitzung im Projektordner, über das offizielle [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) mit deinem API-Schlüssel. Es gelten deine `CLAUDE.md` und deine Freigaberegeln wie im Terminal. Was Claude freigeben lassen muss, landet in der App. Riskante Aktionen lassen sich nur per Tippen freigeben, nicht per Stimme.
- **Terminal-Übergabe** über einen lokalen Unix-Socket (Rechte 600). Die Hooks, mit denen Claude Code Sitzung und Arbeitszustand meldet, gelten nur für den einen `stellpult`-Aufruf und ändern deine Einstellungen nicht.
- **Abhängigkeiten:** Claude Agent SDK, `ws`, `zod`, `qrcode`, in festen Versionen.
- **Herkunft prüfbar:** Jede Version wird von GitHub Actions aus diesem Repository gebaut und mit einem Herkunftsnachweis veröffentlicht (`npm audit signatures`).

Dateien: Konfiguration `~/.config/claude-voice/connector.json`, Sitzungen `~/.local/state/claude-voice/`, Protokoll unter Linux `journalctl --user -u claude-voice-connector -f`, unter macOS `~/Library/Logs/claude-voice-connector.log`.

## Entwicklung

```
npm ci
npm test            # nachgebauter Hub, Attrappen für SDK und Claude Code
npm run typecheck
node src/cli.ts …   # direkt aus den Quellen (Node 24 führt TypeScript aus)
./install.sh        # aus den Quellen installieren statt über npm
```

Aufbau: `src/cli.ts` (Befehl), `src/connector.ts` (Dienst: Projekte, Hub, Sitzungen), `src/session.ts` (eine Claude-Sitzung, Übergabe), `src/handoff.ts` (Socket zum Terminal), `src/terminal.ts` (Claude Code im Terminal), `src/pair.ts` (Kopplung per QR-Code), `src/configure.ts` (Konfiguration), `src/protocol.ts` (Nachrichten mit dem Hub).

Veröffentlichen: Version in `package.json` erhöhen, committen, Tag `v<version>` pushen. Der Workflow `veroeffentlichen.yml` testet und veröffentlicht.

## Lizenz

Apache-2.0. Siehe [LICENSE](LICENSE).
