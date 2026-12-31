---
title: Die tale-CLI installieren
description: Installiere die tale-CLI, wähle die richtige Umgebung und finde die Befehle für Bereitstellung, Konfiguration und Wartung.
# The CLI's deployment workspace (`tale init`) keeps its English name in German,
# and terminology-ui-label cannot tell it from the app's Arbeitsbereich.
i18nLintExclude:
  - terminology-ui-label
---

Mit der `tale`-CLI installierst und betreibst du Tale und stellst neue Versionen bereit. Installiere sie dort, wo du deine Betriebsbefehle ausführen möchtest. Danach hilft dir der [lokale Schnellstart](/de/self-hosted/install/quickstart) oder der unten beschriebene Deployment-Ablauf weiter.

Dieselbe CLI übernimmt Container-Operationen im Workspace, verwaltete Deployments aus exakten Quell-Commits und Client-Konfigurations-Releases. Deine Deployment-Automatisierung wählt Ziel, Referenzen und Zugangsdatenverweise und ruft die CLI auf. [Client-Konfigurationen veröffentlichen](/de/self-hosted/configuration/config-releases) behandelt die Inhalte im eigenen Repository des Clients.

Für deine erste Instanz nutze den [Schnellstart](/de/self-hosted/install/quickstart). Der übliche Ablauf ist `tale init` und danach `tale dev`. Eine Spezifikation für verwaltete Deployments brauchst du erst, wenn deine Automatisierung exakte Quell-Commits für Laufzeit und Client festlegen muss.

## Bevor du beginnst

Du brauchst:

- Einen Rechner mit macOS, Linux oder Windows mit PowerShell.
- Für lokale Container unter der Docker-Laufzeit, dem Standard: Docker Engine 24.0 oder neuer mit Compose und einen laufenden Docker-Daemon. Die Schichten der Tale-Images sind mit zstd komprimiert, und Docker lädt solche Schichten ab Engine 23.0. `tale doctor` meldet eine ältere Engine; `tale dev` und `tale deploy`, auch mit einem Bundle, brechen dann ab, bevor sie Images herunterladen.
- Für einen Workspace oder ein verwaltetes Deployment unter der experimentellen [Incus-Laufzeit](/de/self-hosted/install/incus): stattdessen einen Linux-Host mit Incus; weder das Deployment noch die Vorbereitung eines verwalteten Bundles braucht Docker.
- Für einen entfernten Workspace: Zugriff auf dessen Docker-Daemon mit Docker Engine 24.0 oder neuer, üblicherweise über einen SSH-Docker-Kontext. Der Benutzer auf dem Zielhost muss Docker ausführen dürfen.

Den mitgelieferten Objektspeicher gibt es derzeit nur als `linux/amd64`-Image. Auf ARM64-Hosts brauchen lokale Entwicklung und Workspace-Deployments deshalb eine funktionierende amd64-Emulation: Docker Desktop bringt sie mit; auf einem eigenständigen Linux-Docker-Host muss [QEMU auf dem Host registriert sein](https://docs.docker.com/build/building/multi-platform/#install-qemu-manually). Tale wählt das amd64-Image aus, installiert aber keine Emulation. Verwaltete Bundles benötigen weiterhin native Images für ihre deklarierte Architektur. Ein verwaltetes ARM64-Deployment ist daher erst mit einem nativen Objektspeicher-Image möglich.

Der Installer lädt die ausführbare Datei von GitHub herunter. Dafür braucht er Zugriff auf `raw.githubusercontent.com`, `api.github.com`, `github.com` und die Download-Ziele, auf die GitHub weiterleitet.

## install-cli.sh oder install-cli.ps1 ausführen

Auf macOS oder Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/tale-project/tale/main/scripts/install-cli.sh | bash
```

Auf Windows PowerShell:

```powershell
irm https://raw.githubusercontent.com/tale-project/tale/main/scripts/install-cli.ps1 | iex
```

Der Unix-Installer wählt die Datei für dein Betriebssystem und deine CPU. Er ersetzt standardmäßig eine vorhandene `tale`-Datei im `PATH` oder installiert sie unter `/usr/local/bin`. Nur wenn das Verzeichnis sonst nicht beschreibbar ist, fordert er `sudo` an. Unter Windows nutzt der Installer standardmäßig `%LOCALAPPDATA%\Programs\tale` und ergänzt den `PATH` deines Benutzers.

Fertige Binärdateien gibt es für macOS mit Apple Silicon oder Intel, Linux mit x86_64 oder arm64 sowie Windows x64. Windows ARM benötigt die x64-Emulation. Auf einem anderen Unix-System oder einer anderen Architektur nennt der Installer die Schritte, mit denen du die CLI auf diesem Rechner mit Bun aus dem Quellcode baust, und wohin sie gehört.

Mit `VERSION` legst du eine Release-Version fest, mit `INSTALL_DIR` ein anderes Zielverzeichnis. **Exportiere** diese Variablen in einer Unix-Shell vor dem Aufruf der Pipeline, damit auch `bash` sie erhält. Eine Zuweisung nur vor `curl` erreicht den Installer nicht. In PowerShell nutzt du `$env:VERSION` und `$env:INSTALL_DIR`.

| OS      | Installer-Skript          |
| ------- | ------------------------- |
| macOS   | `scripts/install-cli.sh`  |
| Linux   | `scripts/install-cli.sh`  |
| Windows | `scripts/install-cli.ps1` |

## Verifizieren

```bash
tale --version
```

Die CLI zeigt die installierte Version. Falls der Befehl nicht gefunden wird, prüfe das Zielverzeichnis in der Installer-Ausgabe und ergänze es im `PATH`. Falls ein bereits geöffnetes Windows-Terminal `tale` weiterhin nicht findet, öffne es neu. Schlägt der Download fehl, prüfe die oben genannten Netzwerkziele. Mit der optionalen Umgebungsvariable `GITHUB_TOKEN` authentifizierst du die Release-Abfrage, falls GitHub anonyme API-Anfragen begrenzt.

## Konfiguration prüfen

Nutze für Container-Befehle den Workspace, den du mit `tale init` im [Schnellstart](/de/self-hosted/install/quickstart) erstellt hast. Die CLI sucht im aktuellen Verzeichnis und seinen Eltern nach `tale.json`. Prüfe das gewählte Projekt, bevor du es veränderst:

```bash
tale config show
```

Konfigurations-Releases und [verwaltete Deployments](#managed-deployments) wählen Quellen und Ziele explizit und gleichen sich nicht an einen benachbarten Workspace an. `config show` behält sein bisheriges Verhalten für lokale Projekte.

Bei Workspace-Deployments liegen Proxy-Host, TLS-Einstellungen und Secrets in der `.env` des Projekts. Setze für die Produktion dort `HOST` und `SITE_URL`, oder starte `tale deploy` in einem Terminal und gib die Domain ein, wenn es danach fragt. `tale deploy --host` stellt für einen Lauf einen anderen Host bereit und lässt `.env` unverändert. Lokal verwendet `tale dev` standardmäßig `localhost`; seine Optionen `--host` und `--port` gelten nur für diesen Lauf. Für entfernte Workspace-Hosts nutzt du den Docker-Kontext deiner Shell oder `DOCKER_HOST`. Ein verwaltetes Bundle-Deployment läuft dagegen auf dem festgelegten Ziel mit dessen lokalem Docker-Daemon.

## tale deploy ausführen

```bash
tale deploy
```

Ohne `--bundle` stellt `tale deploy` die Version der CLI bereit: Es lädt deren Images, startet betroffene Container in der vorgesehenen Reihenfolge und führt Schema-Migrationen aus. Wähle eine andere Workspace-Version vorher mit `tale update`. Für getrennt festgelegte Runtime- und Client-Quell-Commits nutze [Verwaltete Deployments](#managed-deployments).

## Befehlsreferenz

Die CLI gruppiert ihre Befehle danach, was du gerade tust — genau wie `tale --help`. Jeder Befehl und seine Argumente sind unten aufgeführt. So liest du die Notation:

- Ein positionales Argument in `[eckigen Klammern]` ist **optional**, eines in `<spitzen Klammern>` ist **erforderlich**.
- Pflichtoptionen für Konfigurations-Releases sind ausdrücklich benannt; andere Flags sind optional, sofern die Befehlshilfe sie nicht als erforderlich markiert.
- Ein Flag der Form `--flag <wert>` **erfordert einen Wert**, wenn du es nutzt (z. B. `--port 8443`); ein bloßes Flag wie `--detach` ist ein boolescher Schalter.
- **Standardwerte** stehen in Klammern hinter der Beschreibung. Kein Standard bedeutet, das Flag ist aus oder der Wert wird aus `.env` / Kontext aufgelöst.

Diese Referenz beschreibt auch Befehle aus dem aktuellen Quellcode. Die veröffentlichte CLI-Version v0.5.70 enthält weder `tale doctor` noch `tale dev --stop`. Mit `tale --help` und `tale <befehl> --help` prüfst du, welche Befehle und Optionen deine installierte Version unterstützt.

**Globale Flags** funktionieren bei jedem Befehl:

- `--verbose` — ausführliche Ausgabe: Debug-Logs und der rohe Subprozess-Stream (nur die Langform; ein `-v` gibt es nicht).
- `-q, --quiet` — nur Warnungen und Fehler.
- `-y, --yes` — bei allen Rückfragen «ja» annehmen (nicht-interaktiv).
- `--no-color` — ANSI-Farben deaktivieren (berücksichtigt auch `NO_COLOR` / `FORCE_COLOR`).
- `--json` — maschinenlesbares JSON auf stdout; unterstützt von `doctor`, `status`, `sandbox status`, allen `config`-Unterbefehlen und verwalteten Deployment-Befehlen.
- `--ci` — erzwingt nicht-interaktive, rein anhängende Ausgabe (keine Cursor-Steuerung).

Befehle beenden mit `0` bei Erfolg, `2` bei einem Nutzungsfehler, `3` bei einer nicht erfüllten Voraussetzung (kein Projekt, Docker läuft nicht, Port belegt), `4` bei einem Abbruch durch dich (Ctrl-C oder eine erforderliche Rückfrage ohne Terminal) und `5` beim Fehler einer externen Abhängigkeit — so können Skripte anhand der Ursache verzweigen.

### Einrichtung

`tale doctor` — prüft die Voraussetzungen für einen lokalen Start, ohne ein Projekt anzulegen, Software zu installieren oder Konfiguration zu ändern. Der Befehl prüft Docker-Daemon, die Version der Docker Engine, Compose-Unterstützung und Linux-Container-Modus, meldet die Daemon-Architektur und untersucht lokale Ports. Bei einem entfernten Docker-Kontext entfällt die lokale Portprüfung. Prüfe Warnungen zu ARM64 oder belegten Ports; eine bestehende Instanz kann den Port bereits verwenden.

- `-p, --port <port>` — zu prüfender HTTPS-Port (Standard `443`); Sandbox-Port `8003` wird ebenfalls geprüft.
- `--json` — gibt die Prüfergebnisse als maschinenlesbares JSON aus.
- `--offline` — kein Netzwerkzugriff: In einem Incus-Workspace entfallen die Prüfung der Incus-API und der Bericht über die Instanzen.

Fehler bei Docker, Compose, einer Docker Engine älter als 24.0, einem nicht unterstützten Container-Modus oder die Wahl von HTTPS-Port `8003` führen zum Exit-Code `3`. Warnungen allein ergeben `0`; Image-Downloads, Speicherkapazität und Modellanbieter sind damit nicht geprüft. Prüfe einen anderen Port mit `tale doctor --port 8443` und verwende denselben Port bei `tale dev`.

Die erste Zeile nennt die Laufzeit, die der Workspace deklariert. In einem Workspace, dessen `tale.json` `runtime.engine` `incus` deklariert (experimentell), prüft `tale doctor` Incus statt Docker: die Zugangsdaten in `.tale/incus/` (oder `TALE_INCUS_DIR`), die Incus-API mit dem eingeschränkten Zertifikat des Stacks und jede Instanz des Stacks, die Incus nach wiederholten Abstürzen gestoppt gelassen hat, mit den letzten Konsolenzeilen, die Incus behalten hat. Er liest nur die Konsole einer gestoppten Instanz. `tale incus check` prüft den vollständigen Knotenvertrag.

`tale init [directory]` — ein Projekt anlegen: erzeugt die Beispiel-Configs, `AGENTS.md` + einen `CLAUDE.md`-Verweis sowie eine lokale Standard-`.env` (localhost, selbstsigniertes Zertifikat, generierte Secrets). Docker braucht es nicht; Produktiv-Domain und TLS werden später bei `tale deploy` gewählt. Im Terminal fragt es nach einem Projektnamen, wenn `directory` fehlt, bestätigt vor dem Überschreiben eines bestehenden Projekts und fragt einmal, ob Agents in Sandboxes `docker` ausführen dürfen (Standard: nein — die Freigabe startet einen privilegierten inneren Docker); nicht-interaktive Läufe überspringen alle Rückfragen. `directory` ist optional (Standard: das aktuelle Verzeichnis).

- `-f, --force` — eine vorhandene `tale.json` überschreiben statt abzubrechen.
- `--no-env` — das Projekt anlegen, aber die `.env`-Generierung überspringen.
- `--runtime <engine>` — die [Container-Laufzeit](#container-runtime) in `tale.json` festlegen: `docker` oder `incus`. Ohne die Option legt ein neues Projekt nichts fest (Docker), und ein neu initialisiertes behält seinen `runtime`-Block.
- `--incus-project <name>`, `--incus-pool <name>`, `--incus-network <name>`, `--incus-subnet <cidr>`, `--incus-sessions-subnet <cidr>` — mit `--runtime incus` erforderlich: Incus-Projekt, Speicherpool und Bridge des Stacks, das IPv4-Subnetz der Bridge und das Subnetz der Sessions.
- `--incus-endpoint <url>`, `--incus-gateway <address>`, `--incus-block <cidr>`, `--incus-ingress <mode>`, `--incus-listen <address>` — mit `--runtime incus` optional: die Incus-API (Standard: das Gateway der Bridge auf Port 8443), das Gateway der Bridge (Standard: der erste Host des Subnetzes), das /24, aus dem die CLI Adressen vergibt (Standard: das Subnetz, wenn es ein /24 ist), `proxy-device` (Standard) oder `routed` sowie die Host-Adresse, auf der die Proxy-Geräte lauschen (Standard: jede Adresse).

`tale dev` — alle Dienste lokal mit selbstsigniertem Zertifikat starten. Der Befehl läuft nur auf Docker und verweigert den Start in einem Workspace, der die Incus-Laufzeit deklariert. Der gewählte Host und Port bestimmen die lokale Anwendungsadresse für diesen Lauf, ohne die Produktionseinstellungen in `.env` umzuschreiben. Die Bereitschaftsprüfung wartet, bis Dienste mit Gesundheitsprüfungen gesund sind und die übrigen Dienste laufen. Läuft sie ab, prüfe vor dem nächsten Versuch die Protokolle der gemeldeten Dienste.

- `-d, --detach` — im Hintergrund laufen statt Logs zu streamen.
- `--stop` — stoppt die lokalen Entwicklungscontainer dieses Projekts und erhält ihre Daten. Mit `tale dev` setzt du den Betrieb fort.
- `-p, --port <port>` — auszugebender HTTPS-Port (Standard `443`).
- `--host <hostname>` — Host-Alias für den Proxy (Standard `localhost`).
- `-y, --yes` — nicht-interaktiv: Abfragen automatisch akzeptieren (z. B. Docker installieren oder starten).

`tale deploy` — die aktuelle CLI-Version bereitstellen und Anwendungsrollen per Blue-Green-Verfahren ersetzen. Gemeinsame Ausführungsdienste werden direkt ersetzt; Datenbank und Proxy brauchen dafür `--stop`. Beim ersten Deployment in einem Terminal fragt die CLI nach Produktiv-Domain und TLS-E-Mail, solange `HOST` in `.env` noch lokal ist, und speichert beides in `.env`. Lies vor Änderungen einer bestehenden Installation [Upgrades](/de/self-hosted/operate/upgrades).

- `--stop` — auch die stop-gebundene Schicht (`db`, `proxy`) aktualisieren — sie wird neu erstellt, also nimm eine kurze Ausfallzeit in Kauf; ohne das Flag bleiben laufende `db`/`proxy` unangetastet.
- `-s, --services <list>` — nur diese kommagetrennten Dienste aktualisieren (Standard: alle rotierbaren Dienste).
- `--host <hostname>` — diesen Host für diesen Lauf statt `HOST` aus `.env` bereitstellen; Schema und Port von `SITE_URL` bleiben, `.env` wird nicht geändert. Container, die dieses Deployment nicht neu erstellt, behalten ihren Host; ein laufender `proxy` braucht dafür `--stop`.
- `--override` — Container-Config aus dem Host-Workspace überschreiben (verschlüsselte `*.secrets.json` und `.history/` bleiben stets erhalten).
- `--override-all` — den Builtin-Katalog serverseitig in jede Organisation zurücksetzen; impliziert `--stop`. Die Bestätigung wird abgefragt, bevor das Deployment etwas ändert; ohne Terminal braucht es `--yes`.
- `-q, --quiet` — Container-Logs während des Deployments unterdrücken.
- `-y, --yes` — Abfragen automatisch akzeptieren (z. B. Docker installieren oder `--override-all` bestätigen).
- `--skip-backup` — den automatischen Pre-Deploy-Snapshot überspringen.
- `--configuration-only` — wendet nur verwaltete Konfiguration (Anweisungen, Tools und Modelle der Agenten, Review-Kontexte, Automatisierungen und die Arbeitsverteilung von Projekten) im laufenden Betrieb auf die exakt passende, gesunde Runtime eines bereits bereiten Deployments an. Erfordert `--bundle <directory>` und überspringt den Snapshot vor dem Deployment sowie den Neustart. Nutze die Option, wenn sich nur diese Ressourcen ändern; Runtime- und Identitätsangaben müssen unverändert bleiben, und es darf kein Runtime-Rollout ausstehen.
- `--dry-run` — Vorschau ohne Änderungen: `.env` und `tale.json` bleiben, wie sie sind, und die Vorschau nennt, was ein echter Lauf dort schreiben würde. Sie endet mit Exit-Code `3`, wenn der Deploy-Preflight ein echtes Deployment blockieren würde, und mit `0`, wenn nichts blockiert. Mit `--json` ist `data.preflight.ok` dann `false`, und `data.preflight.blocking` nennt die Gründe. Das gilt auch für `--plan-only`, nicht für `--bundle`.
- `--plan-only` — auf der Incus-Laufzeit (ein [Workspace](#container-runtime) oder `--bundle <directory>` eines [verwalteten Deployments](#managed-incus-runtime)): gibt den Plan jeder Incus-Ressource aus und ändert nichts; `--json` gibt den Plan selbst aus. Ein Workspace gibt einen Plan je Bereich aus: Volumes, Infrastruktur, zustandsbehaftete Dienste und die Farbe, die er startet.
- `--plan <file>` — auf der Incus-Laufzeit: wendet den Plan an, den `--plan-only --json` ausgegeben hat, und nur, solange der Knoten noch genau ihn braucht; ein Workspace prüft jeden Bereich, bevor er etwas ändert. Mit `--bundle` auf Incus nimmt `--stop` die Ausfallzeit an, die der Plan nennt; Docker Compose lehnt beide Optionen ab.
- `--clear-sandbox-placement` — auf der Incus-Laufzeit, wenn das Deployment [`runtime.incus.sandboxHosts`](#managed-incus-runtime) nicht mehr deklariert, der Sandbox-Spawner aber seine Aufzeichnung des Hosts jeder Session behalten hat (das Volume `sandbox-state`): löscht diese Aufzeichnung, sobald der Spawner sie nicht mehr einhängt. Ohne die Option wird ein solches Deployment abgelehnt; Docker Compose lehnt die Option ab.

#### Die Container-Laufzeit festlegen {#container-runtime}

`tale.json` nennt in `runtime.engine` die Container-Laufzeit, auf der ein Workspace deployt: `docker` (Docker Compose) oder `incus`. Ohne `runtime` oder mit `"engine": "docker"` läuft der Workspace auf Docker Compose, wie jeder Workspace vor diesem Feld. Die Laufzeit ist eine geprüfte Festlegung, nie eine Option pro Befehl: Ein Deployment auf der falschen Laufzeit würde einen zweiten Stack neben dem ersten aufbauen. Einen Wert, den diese CLI nicht kennt, lehnt sie ab, statt ihn als Docker zu lesen; ebenso einen `incus`-Block ohne `"engine": "incus"` und diese Laufzeit ohne ihren Block. `tale update` lässt den Block, wie er ist.

**Einen Workspace auf Incus betreiben.** Die CLI erreicht die deklarierte Incus-API mit den Zertifikaten in `.tale/incus/` (`client.crt`, `client.key` und `server.crt`, Modus `0600`; `TALE_INCUS_DIR` verlegt sie), und der Sandbox-Spawner bekommt seine eigenen aus `.tale/sandbox-incus/`; `tale incus bootstrap` schreibt beide. Ein Befehl, der den Stack steuert, lehnt ohne sie ab. Bevor es etwas ändert, prüft `tale deploy` den Knoten gegen den Vertrag des Stacks, wie `tale incus check` ohne seine Weiterleitungsproben, und lehnt ein Projekt ab, dessen Limits, Profil, Bridge oder Vertrauen nicht mehr passen (nach einer Änderung der Replikzahlen führe `tale incus bootstrap` erneut aus). Dann bringt es den Stack Bereich für Bereich in den Zielzustand: Volumes, die Resolver und die Verkehrsweiche, die zustandsbehafteten Dienste (ein laufender `db`, `object-store`, `proxy`, Resolver oder die Weiche behält sein Image bis `--stop`), dann die freie Farbe. Jede neue Replik bekommt Verkehr, sobald die Weiche sie aufnimmt; danach wird die alte Farbe abgezogen, geleert, gestoppt und gelöscht, und die Weiche wird nie neu geladen. Ein unterbrochener Farbwechsel läuft beim nächsten `tale deploy` dort weiter, wo er stehen blieb, und `tale status` sagt das. `--services` ersetzt die Repliken der aktiven Farbe einzeln nacheinander. Solange eine Wiederherstellung aussteht, lehnen `deploy`, `rollback`, `start` und `migrate` ab.

`TALE_RUNTIME` sichert die Festlegung nur ab: Auf `docker` oder `incus` gesetzt, lässt es einen Befehl abbrechen, wenn die Festlegung die andere Laufzeit nennt. Eine Laufzeit wählt es nie.

**Einen Docker-Workspace auf Incus umziehen.** Lege die Incus-Laufzeit in `runtime.next` fest, führe `tale incus bootstrap` (als root) und `tale incus check` aus, dann `tale runtime migrate --to incus` (siehe unten). Der Umzug bringt das Deployment so, wie es läuft, mit derselben Version und derselben `.env` hinüber und setzt dann `runtime.engine` auf `incus`; der Docker-Stack bleibt gestoppt, bis du ihn entfernst.

```json
{
  "version": 1,
  "cliVersion": "0.5.95",
  "createdAt": "2026-11-12T00:00:00.000Z",
  "id": "acme-a3f1b2",
  "runtime": {
    "engine": "incus",
    "incus": {
      "endpoint": "https://10.30.0.1:8443",
      "project": "tale-acme",
      "pool": "tank",
      "network": {
        "name": "tale-acme",
        "subnet": "10.30.0.0/24",
        "gateway": "10.30.0.1",
        "block": "10.30.0.0/24"
      },
      "sessions": { "subnet": "10.31.0.0/24" },
      "ingress": { "mode": "proxy-device" },
      "volumes": { "db-data": { "size": "100GiB" } }
    }
  }
}
```

| Feld | Was es festlegt |
| --- | --- |
| `incus.endpoint` | Die Incus-API als `https://<host>:<port>`. Standard: das Gateway der Bridge auf Port 8443. |
| `incus.project`, `incus.pool` | Das eingeschränkte Incus-Projekt der Instanzen und den Speicherpool ihrer Volumes. |
| `incus.network` | Die Bridge (`name`, höchstens 15 Zeichen), ihr `subnet` und `gateway` sowie den `block`: das /24 im Subnetz, aus dem die CLI Adressen vergibt. Das Gateway ist der erste Host des Blocks oder liegt außerhalb des Blocks. |
| `incus.sessions.subnet` | Das Netz der Sandbox-Sessions, getrennt vom Subnetz des Stacks. |
| `incus.ingress` | `proxy-device` (Incus veröffentlicht die Ports 80 und 443 auf dem Host, auf `listen` oder auf jeder Adresse) oder `routed` (deine eigene Weiterleitung erreicht den Proxy auf Port 80). |
| `incus.registryMirror`, `incus.rootSize` | Den Registry-Host, der Docker Hub vertritt, geschrieben wie in der Remote-URL (`mirror.gcr.io:443`), und die Größe der Root-Disk jeder Instanz (`10GiB`). |
| `incus.registryMirrors` | Je Registry außer Docker Hub den Host, der ihre Repositorys an ihrer Stelle ausliefert, etwa die eigene Registry eines Knotens ohne Internetzugang (`{"ghcr.io": "registry.internal:5000"}`). Images bleiben an den Digest gebunden, den der Mirror nachgewiesen hat, und das Projekt darf nur vom Mirror laden. |
| `incus.volumes` | Pro Daten-Volume: seine `size` und seine Einstellungen `snapshots.*` und `zfs.*`. Andere Einstellungen sind nicht erlaubt. |
| `incus.operatorReach` | Ziele außerhalb des Stacks, die seine Instanzen erreichen müssen (`destination`, `protocol`, `ports`), etwa ein Inferenz-Router. |
| `incus.sandboxHosts` | Mehrere Incus-Hosts, auf die der Sandbox-Spawner seine Sessions verteilt, anstelle des einen unter `endpoint`: einer bis 64, jeder mit `name`, seinem `endpoint`, eigenem `egressProxy` und `dns` (im Sandbox-Netz dieses Hosts; ein Host ohne sie wird abgelehnt) und optional eigenem `project`, `profile`, `network`, `storagePool`, `maxSessions`, `poolSize` und `drained`. Das eingeschränkte Zertifikat, der Schlüssel und das gepinnte Serverzertifikat jedes Hosts sind Dateien in `sandbox-incus/<name>/`. Jeder Host muss einer Session dieselbe Form geben. |
| `next` | Die Laufzeit, auf die `tale runtime migrate` den Workspace umzieht: `engine` (die, auf der er noch nicht läuft) und deren Block, etwa `"next": { "engine": "incus", "incus": { … } }` in einem Docker-Workspace. `tale incus bootstrap`, `check` und `contract` lesen ihn, solange der Workspace noch auf Docker läuft. |

Die Zertifikate sind Dateien, nie `tale.json` oder `.env`: `client.crt`, `client.key` und `server.crt` in `.tale/incus/` des Workspace (das `.gitignore` aus Git heraushält) oder in dem absoluten Verzeichnis, das `TALE_INCUS_DIR` nennt. Das Verzeichnis muss für Gruppe und andere geschlossen sein (0700), ebenso jede Datei (0600); die CLI liest es unter Linux und macOS. Das Serverzertifikat muss eines sein, das die Verbindung fest verankern kann: sein eigener Vertrauensanker (`CA:TRUE`).

### Verwaltete Deployments {#managed-deployments}

Nutze eine geprüfte Deployment-Deklaration, wenn Runtime und Client-Konfigurationen exakten Quell-Commits folgen sollen. Deine Deployment-Automatisierung wählt Ziel, Zugangsdaten und Referenzen und ruft die Tale-CLI auf. Die CLI beschafft Quellen, ermittelt und prüft Image-Digests, bereitet den Transfer vor, erhält unterstützten Bestandszustand, erstellt erforderliche Wiederherstellungssnapshots, rollt den Stack aus, provisioniert die native Instanz und prüft die Konfiguration. Diese Deployment-Logik bleibt in Tale.

#### Laufzeit und Quellstände vorbereiten

Führe die Vorbereitung unter Linux mit einer kompilierten CLI aus einem sauberen, committeten Tale-Checkout aus. Die Architektur muss zum Ziel passen: `linux/amd64` oder `linux/arm64`. Dasselbe Binary reist für die lokale Provisionierung im Backend mit. Die Vorbereitung braucht Git und Docker zur Quellen- und Image-Prüfung. Anwenden läuft auf dem Ziel mit dessen lokalem Docker-Daemon, erhaltenem Zustandsverzeichnis und Umgebung. Unter der [Incus-Laufzeit](#managed-incus-runtime) liest die Vorbereitung die Images aus ihren Registries, und das Anwenden steuert die Incus-API, sodass keines von beiden Docker braucht. Vollständiger CLI-Commit, Runtime-Quell-Commit und Quell-Commit der Client-Konfiguration sind getrennte Referenzen. Auf dem Ziel veröffentlicht die vorbereitete Runtime nur die Ports 80 und 443 des Proxys sowie die beiden Datenbanken auf `127.0.0.1:5432` und `127.0.0.1:5433`; der Sandbox-Spawner (8003) und sein Geräte-Hub (8004) bleiben im internen Netzwerk, wo Backend und Proxy sie erreichen. Ein Deployment, das [`sandbox` deklariert](#managed-incus-sandbox), veröffentlicht außerdem die Backend-API und das Modell-Gateway auf einer Adresse.

Ein verwaltetes Deployment hält seinen Wiederherstellungspunkt fest, bevor es etwas ändert: den Snapshot vor dem Deployment und das Bundle, das gerade angewendet wird, beides im Zustandsverzeichnis, bis der Ready-Beleg geschrieben ist. Ein unterbrochenes Deployment erwartet beim nächsten Versuch deshalb dasselbe Bundle und lehnt ein anderes ab; die Ablehnung nennt den sha256 des ausstehenden Bundles. Kann dieses Bundle nicht mehr abschließen — etwa weil inzwischen eine korrigierte CLI gepinnt ist —, trägst du den genannten sha256 als `supersedesPendingBundle` in die Deployment-Deklaration ein und bereitest erneut vor: Das geprüfte Bundle übernimmt denselben Snapshot, der Ready-Beleg führt es unter `supersededBundles`, und danach nimmst du den Eintrag wieder heraus. Diese Übernahme gilt für den Wiederherstellungspunkt des Deployments, nicht für einen laufenden Runtime-Rollout. Ein Rollout, der nach der Prüfung seiner Images angehalten hat — beim Compose-Start oder beim Warten auf die Gesundheitsprüfungen —, läuft nur mit derselben vorbereiteten Runtime (`runtime/runtime.json`) und denselben Einstellungen für Origin, TLS und Umgebung weiter. Ein Bundle mit abweichender Runtime oder abweichenden Einstellungen lehnt er ab, ob mit `supersedesPendingBundle` oder ohne, und zwar mit `A different runtime operation is pending; recover that exact operation first.` Schließe ihn mit dem Bundle ab, das ihn begonnen hat, bevor du die gepinnte CLI in eine der beiden Richtungen wechselst: Eine andere CLI kann aus demselben Runtime-Commit eine andere Runtime vorbereiten. Die backendlokalen Phasen (`deploy provision`, `deploy export-client-native`) laufen im Backend unter dessen eigenem Benutzer, dem Eigentümer seines Datenverzeichnisses; schlägt eine fehl, wiederholt das Deploy-Ergebnis die Zusammenfassung der inneren CLI.

Der Snapshot vor dem Deployment enthält auch den Speicher des Modell-Gateways, `llm-gateway-data`, den ein neueres Gateway beim ersten Start darauf unumkehrbar migriert. Ein ausstehendes Deployment, das nichts geändert hat, hält keinen Snapshot fest. Eine Übernahme mit `supersedesPendingBundle` oder ein erneuter Versuch, der die Runtime ändern würde, erstellt zuerst den Snapshot und hält ihn beim ausstehenden Deployment fest. Ein Wiederherstellungspunkt ohne den Speicher des Gateways (ein Snapshot aus der Zeit, bevor die CLI ihn erfasste, oder keiner nach der Übernahme durch eine ältere CLI) blockiert jeden Rollout, der ein Gateway-Image starten würde, das laut Runtime-Beleg und Gateway-Container noch nie auf dem Speicher lief: Das Anwenden wird abgelehnt, bevor sich etwas ändert, und der ausstehende Beleg bleibt, wie er war, denn ein jetzt erstellter Snapshot könnte schon einen migrierten Speicher enthalten. Entferne den Beleg nicht. Solange kein Runtime-Rollout aussteht, kann ein geprüftes Bundle, das noch das zuletzt laufende Gateway-Image des Deployments auflöst, es mit `supersedesPendingBundle` übernehmen; der Rollout danach erstellt einen Snapshot, der den Speicher des Gateways enthält. Steht bereits ein Runtime-Rollout aus, bietet die CLI für diesen Zustand keinen Weg weiter. Ein Rollout auf einem Gateway-Image, mit dem der Speicher schon lief, schließt ab und warnt, wenn der zugehörige Snapshot den Speicher nicht enthält oder es gar keinen Wiederherstellungspunkt gibt. Ein verwaltetes Deployment rollt nie von selbst zurück und stellt kein Volume wieder her; es behält seinen ausstehenden Zustand für die Wiederherstellung.

Verwaltete Bundle-Befehle sind unter Windows nicht verfügbar, einschließlich `deploy verify-bundle` und des backendlokalen `deploy provision`. Die Integritätsprüfungen benötigen POSIX-Ausführungsrechte. Führe das vollständige verwaltete Deployment auf einem Linux-Host aus. Gewöhnliche Workspace-Befehle sowie eigenständige `config build`, `verify`, `stage`, `deploy` und `verify-native` bleiben unter Windows verfügbar.

Dieses synthetische Beispiel adressiert eine bestehende Organisation und ein Projekt. Ersetze die öffentlichen IDs und setze die benannten Umgebungswerte. `revision` nimmt einen vollständigen Commit-SHA oder einen Umgebungsverweis an. Zugangsdaten bleiben Verweise und werden am Ziel privat aufgelöst. `tlsMode: "external"` nutzt vorhandenes öffentliches TLS am vorgeschalteten Zugang; `letsencrypt` verlangt zusätzlich `tlsEmail`.

Nutze für Linux- oder macOS-ARM64-Jobs in GitHub Actions Tales Composite Action `.github/actions/setup-cli`. Lege die Action und `revision` auf denselben vollständigen Tale-Commit fest. Sie baut mit Bun 1.4.4, prüft das fertige Binary, liefert `executable` und ergänzt den `PATH`. macOS-Builds unterstützen die allgemeine Konfigurationsvorbereitung; ein verwalteter Linux-Stack braucht weiter ein passendes Linux-Binary. Setze auf einem Linux-x64-Runner `linux-baseline: 'true'`, wenn die Ziel-CPU kein AVX2 unterstützt (etwa Intel vor Haswell): Das Standard-Binary bricht dort mit `Illegal instruction` ab, das Baseline-Binary läuft. Andere Runner lehnen die Option ab.

Auch `origin` und einzelne native `redirectUris` akzeptieren Umgebungsverweise. So kann eine Deployment-Registry die öffentlichen Adressen verwalten. Die Vorbereitung löst sie zu geprüften wörtlichen HTTPS-URLs im Bundle auf.

Im Beispiel macht `runtime.containerPrefix` die Umgebung in der Containerliste erkennbar. Die optionale Einstellung wird unten erläutert.

```json
{
  "schemaVersion": 1,
  "name": "example-native",
  "stateDirectory": "/opt/tale-example",
  "composeProject": "tale-example",
  "runtime": {
    "revision": { "env": "TALE_RUNTIME_REF" },
    "platform": "linux/amd64",
    "containerPrefix": "north-desk-prod"
  },
  "origin": { "env": "TALE_PUBLIC_ORIGIN" },
  "tlsMode": "external",
  "identity": {
    "email": { "env": "EXAMPLE_OPERATOR_EMAIL" },
    "password": { "env": "EXAMPLE_OPERATOR_PASSWORD" },
    "slug": "example-team",
    "name": "Example team",
    "ssoEnabled": false,
    "nativeClients": [
      {
        "key": "example-portal",
        "name": "Example portal",
        "clientId": { "env": "EXAMPLE_NATIVE_CLIENT_ID" },
        "redirectUris": [{ "env": "EXAMPLE_PORTAL_CALLBACK" }]
      }
    ]
  },
  "configs": [
    {
      "repository": "https://github.com/example-team/client-app",
      "revision": { "env": "EXAMPLE_CONFIG_REF" },
      "client": "example-team",
      "descriptor": "tale/client.json",
      "automation": "document-review",
      "projectId": "existing-project-id",
      "skillOwner": "native-operator-id"
    }
  ]
}
```

#### Die Umgebung für Fehlerberichte wählen

Verwaltete Laufzeiten setzen `SENTRY_ENVIRONMENT` standardmäßig auf den bestehenden Deployment-`name`. Für eine kanonische Bezeichnung wie `example-pr` deklarierst du `"environment": { "SENTRY_ENVIRONMENT": { "env": "TALE_REPORTING_ENVIRONMENT" } }` und setzt die Variable am Ziel. Die Bezeichnung beginnt mit einem Kleinbuchstaben oder einer Ziffer und enthält 1–64 Kleinbuchstaben, Ziffern oder Bindestriche. Browser, Backend und Sandbox verwenden sie, ohne `name`, `composeProject`, `stateDirectory` oder gespeicherte Zugangsdaten zu ändern.

#### Containernamen wählen

Setze `runtime.containerPrefix`, wenn in der Containerliste Namen wie `north-desk-prod-db` und `north-desk-prod-backend-api` erscheinen sollen. Das Präfix beginnt mit einem Kleinbuchstaben und besteht aus Kleinbuchstaben, Ziffern und einzelnen Bindestrichen. Es darf höchstens 40 Zeichen lang sein. Leerzeichen, Unterstriche, doppelte Bindestriche und ein Bindestrich am Ende sind nicht erlaubt.

| Einstellung | Zugehörige Identität |
| --- | --- |
| `runtime.containerPrefix` | Sichtbare Containernamen: `<prefix>-<service>` für jeden verwalteten Dienst. |
| `name` und `composeProject` | Das bestehende Deployment und sein Compose-Projekt, einschließlich der Zuordnung der Volumes. |
| `stateDirectory` | Der vorhandene Deployment-Zustand, Zugangsdaten und Wiederherstellungsprotokolle. |

Lass die Werte der letzten beiden Zeilen unverändert, wenn du die Container einer bestehenden Installation umbenennst. Das Präfix verändert die DNS-Namen der Dienste nicht; interne Dienstadressen verwenden weiterhin ihre bisherigen Namen. Ohne Präfix gilt die Benennung aus dem Quellcode.

Wenn du ein Präfix hinzufügst, änderst oder entfernst, werden Container neu erstellt. Dabei kann der Dienst kurz unterbrochen werden. Bereite ein neues Bundle vor, prüfe den Probelauf und wende es über den üblichen Ablauf mit Snapshot und Wiederherstellung an. Wiederhole nach einer Unterbrechung genau dieses Bundle; ein ausstehender Rollout lehnt ein anderes Bundle ab. Sobald der Rollout abgeschlossen ist, kannst du das Präfix mit einem weiteren vorbereiteten Bundle entfernen und so zur Benennung aus dem Quellcode zurückkehren.

Betreibe nur eine vollständige verwaltete Laufzeit pro Docker-Daemon. Ein Namenspräfix vergibt keine separaten Ports, Sandbox-Netzwerke oder Arbeitsverzeichnisse auf dem Host.

#### Die Incus-Laufzeit festlegen {#managed-incus-runtime}

[Tale auf Incus betreiben](/de/self-hosted/install/incus) führt durch den Knoten, den Vertrag und die Grenzen dieser experimentellen Laufzeit. Eine Deployment-Spezifikation nennt ihre Container-Laufzeit mit denselben Feldern wie die [`tale.json` eines Workspace](#container-runtime): `runtime.engine` (`docker`, der Standard, oder `incus`) und mit `incus` den Block `runtime.incus`. Jeder Textwert im Block darf ein Literal oder eine Umgebungsreferenz sein (ein Port bleibt eine Zahl); die Vorbereitung löst die Referenzen auf und hält die Werte in `deployment.json` fest, und eine optionale Referenz, deren Variable nicht gesetzt ist, lässt ihr Feld weg. Mit `"engine": "incus"` wird `runtime.containerPrefix` abgelehnt, weil die Laufzeit ihre Instanzen selbst benennt, und `sandbox` ist als `{ "backend": "incus" }` ohne `address` erforderlich, weil der Spawner eine der Instanzen des Stacks ist. `sandbox.egressProxy` darf weiterhin den Egress eines Betreibers nennen; ohne ihn nutzen die Sessions den des Stacks. Die Zertifikate liegen in `<stateDirectory>/incus/`, neben `<stateDirectory>/sandbox-incus/`. Ein Bundle für die Incus-Laufzeit hält `"runtime": "incus"` in `runtime/runtime.json` fest und enthält `runtime/incus-stack.json`, sodass eine CLI, die das Feld nicht kennt, es ablehnt.

**Auf Incus vorbereiten und anwenden.** `tale deploy prepare` liest jedes Image aus seiner Registry und braucht keinen Docker-Daemon. Die Sandbox läuft in ihrer Incus-Form auf dem Adressplan des Stacks und veröffentlicht keinen Port. `runtime/incus-stack.json` enthält den kompilierten Stack: jede Instanz, jedes Image, Volume, jede Datei und Adresse, mit den Namen der Umgebung, aber keinem ihrer Werte. `tale deploy --bundle` prüft den Knoten gegen den Vertrag des Stacks (`tale incus check` führt zusätzlich die Weiterleitungsproben aus). Es kompiliert den Stack erneut aus der eigenen `.env` des Deployments und lehnt einen ab, der vom vorbereiteten Stack abweicht. Dann plant und wendet es an, liest jede Instanz zurück und hält dieselbe Quittung `.tale/runtime.json` fest wie unter Docker. `--plan-only` gibt den Plan aus und ändert nichts; `--plan <datei>` wendet einen geprüften Plan nur an, solange der Knoten noch genau ihn braucht, und `--stop` nimmt die Ausfallzeit an, die der Plan nennt. Eine Replik, die platform oder backend-api allein betreibt, wird an Ort und Stelle ersetzt: Bis die neue antwortet, liefert der Edge seine Wartungsseite aus, wie beim Neuerstellen durch Docker Compose, und der Plan sagt das. Solange eine Wiederherstellung aussteht, lehnt das Deployment ab. Ein geändertes bestehendes Deployment auf Incus wird vorerst abgelehnt, weil die CLI seinen Wiederherstellungs-Snapshot auf Incus noch nicht anlegen kann.

#### Zusätzliche Ursprünge bedienen {#managed-additional-origins}

Deklariere `additionalOrigins`, wenn dieselbe Instanz auch unter weiteren HTTPS-Ursprüngen antworten soll, etwa unter einer Partnerdomain oder während eines Umzugs unter dem bisherigen Hostnamen. Jeder Eintrag ist ein reiner HTTPS-Ursprung auf dem Standardport oder eine Umgebungsreferenz, die bei der Vorbereitung zu einem solchen Ursprung aufgelöst wird. Die Liste enthält 1 bis 16 verschiedene Ursprünge; keiner davon darf `origin` wiederholen.

```json
{
  "origin": "https://desk.example.org",
  "additionalOrigins": [
    "https://desk.partner.example",
    { "env": "TALE_EXTRA_ORIGIN" }
  ]
}
```

Die CLI schreibt die Liste in die Laufzeitvariable `ADDITIONAL_SITE_URLS` und verwaltet sie selbst, deshalb kann ein Eintrag unter `environment` sie nicht setzen. Jeder Ursprung ist ein vollwertiger Einstieg mit eigenen Sitzungen, Dateilinks, Anmeldewegen und Connector-Callbacks. Mit `tlsMode: "letsencrypt"` bezieht der Proxy für jeden Ursprung ein Zertifikat; lokale Hostnamen und IP-Adressen werden abgelehnt. Mit `tlsMode: "external"` muss dein TLS-Proxy für jeden Ursprung den ursprünglichen `Host` weiterleiten und `X-Forwarded-Proto: https` von einer Adresse senden, der Tales Proxy vertraut. Ist dieser Adressbereich enger als die privaten Bereiche, setze `TRUSTED_PROXIES` über eine Referenz unter `environment`.

Die native Identität bleibt bei `origin`: Konto- und Organisationsbindungen, Client-Journale, der OIDC-Issuer, Passkeys und E-Mail-Links verwenden nur diesen Ursprung. Ein Eintrag darf `identity.migrateOriginFrom` entsprechen, damit der bisherige Hostname während einer Migration erreichbar bleibt.

Die Vorbereitung lehnt eine Laufzeitrevision ab, deren Proxy einem externen TLS-Terminator nicht vertrauen kann, und meldet `Runtime does not serve additional origins`. Wenn du die Liste hinzufügst, änderst oder entfernst, werden die Dienste neu erstellt, die sie lesen. Entfernst du die Deklaration, entfernt das nächste angewendete Bundle auch die Variable. Registriere die Callback-URLs jedes Ursprungs bei deinen Identitäts- und Connector-Anbietern und plane DNS und Zertifikate mit [TLS und Domains](/de/self-hosted/configuration/tls-and-domains#mehrere-domains-gleichzeitig).

#### Festlegen, wer Organisationen erstellen darf {#managed-organization-creators}

Ein verwaltetes Deployment lehnt das Erstellen von Organisationen an seinem Proxy für alle ab: Die Organisationsauswahl zeigt keinen Eintrag **Organisation erstellen**, und `POST /api/auth/organization/create` antwortet mit 403. Damit benannte Personen weitere Arbeitsbereiche eröffnen können, deklariere `organizations.creators` — 1 bis 64 verschiedene Anmeldeadressen, wörtlich oder als Umgebungsreferenzen, die die Vorbereitung auflöst.

```json
{
  "organizations": {
    "creators": ["ops@example.org", { "env": "TALE_WORKSPACE_LEAD" }]
  }
}
```

Die CLI schreibt die Liste in die Laufzeitvariable `TALE_ORGANIZATION_CREATORS` und verwaltet sie selbst, deshalb kann ein Eintrag unter `environment` sie nicht setzen. Mit der Deklaration lehnt der Proxy das Erstellen nicht mehr ab; stattdessen prüft das Backend jede anfragende Person gegen die Liste, antwortet allen anderen mit `403 ORGANIZATION_CREATION_FORBIDDEN`, und die App zeigt **Organisation erstellen** nur den benannten Personen. Adressen werden ohne Rücksicht auf Groß- und Kleinschreibung verglichen; zwei Schreibweisen derselben Adresse gelten als Duplikat und werden abgelehnt.

Die verwaltete Organisation selbst bleibt unberührt: Das Deployment erstellt sie beim Bootstrap, und die erste Organisation eines Deployments ist immer erlaubt. Entfernst du die Deklaration und wendest das nächste Bundle an, kehrt die Ablehnung am Proxy zurück und die Variable wird entfernt. Dieselbe Variable funktioniert auch auf einem Deployment, das du selbst betreibst; siehe die [Umgebungsvariablen-Referenz](/de/self-hosted/configuration/environment-reference).

#### Die Sandbox unter jeder Laufzeit {#managed-incus-sandbox}

Wo Sessions laufen, folgt aus der Laufzeit des Stacks und der Deklaration `sandbox`:

| Laufzeit des Stacks | `sandbox` | Wo Sessions laufen |
| --- | --- | --- |
| Docker (`runtime.engine` fehlt oder ist `docker`) | fehlt | Docker-Container auf dem Host des Stacks, über dessen Docker-Socket |
| Docker | `{ "backend": "incus", "address": … }` | Incus-Container auf einem separaten Incus-Node, wie unten beschrieben |
| Incus (`runtime.engine` `incus`) | `{ "backend": "incus" }`, erforderlich | Incus-Container im Projekt der Sessions neben dem Stack |

**Wenn der ganze Stack auf Incus läuft**, ist der Spawner eine der Instanzen des Stacks, und `sandbox` nimmt kein `address`: Sessions erreichen die Backend-API über den Switch des Stacks und das Modell-Gateway unter dessen Adresse auf der Bridge des Stacks. Die CLI setzt `SANDBOX_BACKEND=incus`, die Image-Variablen, `SANDBOX_INCUS_ENDPOINT` (aus `runtime.incus.endpoint`), `SANDBOX_INCUS_DNS` (den Resolver der Sessions) und `SANDBOX_EGRESS_PROXY` (`sandbox.egressProxy`, sonst das eigene `sandbox-egress` des Stacks). Deklariere `SANDBOX_INCUS_PROJECT`, `SANDBOX_INCUS_PROFILE`, `SANDBOX_INCUS_NETWORK` und `SANDBOX_INCUS_STORAGE_POOL` in `environment`, wie [Die Laufzeit festlegen](/de/self-hosted/install/incus#declare) zeigt. Das Zertifikat des Spawners liegt in `<stateDirectory>/sandbox-incus/`, das `tale incus bootstrap --spec` füllt. Der Rest dieses Abschnitts beschreibt einen Stack auf Docker, dessen Sessions auf einem Incus-Node laufen.

**Mit mehreren Sandbox-Hosts** (`runtime.incus.sandboxHosts`) setzt die CLI `SANDBOX_INCUS_ENDPOINTS` anstelle von `SANDBOX_INCUS_ENDPOINT` und den drei Zertifikatsdateien: ein Eintrag pro deklariertem Host, seine Zertifikatsdateien unter `/run/secrets/incus/<name>/`. Legen Sie `client.crt`, `client.key` und `server.crt` jedes Hosts in `<stateDirectory>/sandbox-incus/<name>/` ab (in einem Workspace `.tale/sandbox-incus/<name>/`); sie unterliegen derselben Verwahrung wie die des einen Hosts. Der Spawner erhält außerdem ein Datenvolume, `sandbox-state`, unter `/var/lib/tale-sandbox/incus` (`SANDBOX_INCUS_STATE_DIR`), in dem er festhält, auf welchem Host jede Session liegt, sodass eine Session nur auf ihrem eigenen Host fortgesetzt wird. Ein Stack, der ohne die Liste lief, übernimmt sie bei einem späteren Deploy: Das Volume beginnt leer, und der Spawner baut seine Aufzeichnung aus der Auflistung jedes Hosts neu auf, bevor er eine neue Session platziert. Jeder Host deklariert seinen eigenen `egressProxy` und `dns`: Proxy und Resolver des Stacks liegen im Netz des ersten Hosts, das die Sessions eines anderen Hosts nicht erreichen. Ohne die Liste ändert sich nichts.

**Übernehmen Sie die Liste mit dem einen Host darin.** Ein Stack, der mit dem einen Host lief, behält seine Sessions in der Liste nur über einen Eintrag mit dem Endpoint und dem Projekt dieses Hosts (ein Eintrag ohne `project` nimmt `SANDBOX_INCUS_PROJECT`): Der Spawner baut seine Aufzeichnung aus den Hosts auf, die er auflistet, sodass Sessions auf einem Host, den die Liste auslässt, mit leerem Workspace zurückkämen. Ein Deploy, der die Liste ohne einen solchen Eintrag übernimmt, wird abgelehnt, bevor sich etwas ändert, `--dry-run` und `--plan-only` eingeschlossen, und die Meldung nennt den alten Endpoint und das alte Projekt. Die CLI liest sie vom laufenden Spawner und hält sie im Incus-Journal des Stacks fest (`.tale/incus/runtime.json`), sodass auch ein Deploy, der keinen Spawner vorfindet, wie ihn ein Absturz mittendrin hinterlässt, daran gebunden ist. Keine Option hebt das auf: Deklarieren Sie den passenden Eintrag, oder geben Sie diese Sessions mit `tale reset --all` bewusst auf.

**Behalten Sie die Liste, wenn Sie sie einmal haben.** Die Liste nimmt auch einen einzigen Host, sodass ein Stack, der mehrere betrieben hat, die Listenform und ihre Aufzeichnung behält, wenn nur noch einer übrig ist. Die Rückkehr zur Einzelform (ohne `sandboxHosts`), solange der Stack ein Volume `sandbox-state` behält, wird abgelehnt: Die Sessions, die der eine Host anlegt, fehlten in der Aufzeichnung, und eine spätere Liste könnte eine von ihnen auf einen anderen Host legen, wo sie mit leerem Workspace zurückkommt. `tale deploy --clear-sandbox-placement` löscht die Aufzeichnung ausdrücklich: Es löscht das Volume nach dem Deployment, sobald der Spawner ohne die Liste läuft und es nicht mehr einhängt (eines, das ein Spawner noch einhängt, bleibt mit einer Warnung erhalten).

Der Sandbox-Spawner steuert normalerweise den Docker-Socket des Hosts, auf dem der Stack läuft. Deklariere `sandbox`, damit er stattdessen gegen einen Incus-Node arbeitet: Jede Sitzung ist dann ein Incus-Container in einem eingeschränkten Projekt des Nodes, und der Spawner-Container hängt weder den Docker-Socket noch das Sitzungsverzeichnis des Hosts ein. Das Incus-Backend ist experimentell und erschien erstmals mit Tale v0.5.91; die Vorbereitung lehnt eine ältere Laufzeitrevision mit `Runtime source predates the Incus sandbox backend` ab. Ein Deployment ohne `sandbox` wird wie bisher vorbereitet und angewendet, mit einer Ausnahme: Jede Anwendung entfernt `SANDBOX_BACKEND=incus` und die Variablen `SANDBOX_INCUS_*` aus der verwalteten Datei `.env`, sofern die `environment` sie nicht deklariert, damit ein Deployment, das zu Docker zurückkehrt, keine Incus-Einstellungen behält.

```json
{
  "sandbox": {
    "backend": "incus",
    "address": "10.200.50.2",
    "egressProxy": { "env": "TALE_SANDBOX_EGRESS_PROXY" }
  }
}
```

| Schlüssel | Was er festlegt |
| --- | --- |
| `backend` | Immer `incus`. |
| `address` | Die IPv4-Adresse des Docker-Hosts, unter der Sitzungen auf dem Node die Backend-API (Port 3005) und das Modell-Gateway (Port 8080) erreichen. Die Laufzeit veröffentlicht diese beiden Ports auf dieser Adresse und auf keiner anderen. |
| `egressProxy` | Der Proxy, über den Sitzungen ihren ausgehenden Verkehr senden, geschrieben als `http://<IPv4-Adresse>:<Port>`, mit einem Port von 1 bis 65535 außer 80, dem Standardport von `http`, den eine URL weglässt. Eine Sitzung löst vor dem Proxy keinen Namen auf, deshalb wird ein Hostname abgelehnt. |

`address` und `egressProxy` dürfen jeweils eine Umgebungsreferenz sein, die die Vorbereitung auflöst, wie bei `origin`. Beides sind Unicast-IPv4-Adressen in schlichter Punktschreibweise: `0.0.0.0`, Loopback-, Link-Local-, Multicast- und reservierte Adressen, Hostnamen, IPv6 und Schreibweisen mit führenden Nullen werden abgelehnt, ebenso eine Proxy-URL mit dem Schema `https`, ohne Port oder mit Port 80, mit Pfad, Query oder Zugangsdaten. Die aufgelösten Werte stehen in `deployment.json` und im Laufzeit-Bundle; die Anwendung lehnt eine Laufzeit ab, die mit anderen Werten vorbereitet wurde, als die Spezifikation deklariert, oder ohne diese Werte. Eine CLI, die das Feld noch nicht kennt, lehnt die Spezifikation als unbekannten Schlüssel ab.

Der Spawner erreicht den Node mit einem Client-Zertifikat, das auf sein Projekt beschränkt ist, und bindet sich an das Server-Zertifikat des Nodes. Lege die drei PEM-Dateien als `client.crt`, `client.key` und `server.crt` in `<stateDirectory>/sandbox-incus/` ab: Die Deployment-Automatisierung schreibt sie, nie die CLI. Die CLI hängt dieses Verzeichnis schreibgeschützt unter `/run/secrets/incus` ein und lässt `SANDBOX_INCUS_CLIENT_CERT_FILE`, `SANDBOX_INCUS_CLIENT_KEY_FILE` und `SANDBOX_INCUS_SERVER_CERT_FILE` auf die Dateien zeigen. Bevor die Anwendung Docker berührt, auch im Probelauf, prüft sie nur die Metadaten der Dateien und öffnet sie nie. Das Verzeichnis muss ein echtes Verzeichnis sein, das root oder dem Konto gehört, unter dem die CLI läuft, für Gruppe und andere gesperrt (Modus 0700), unterhalb von Verzeichnissen, die kein anderes Konto beschreiben oder ersetzen kann. Jede Datei muss eine reguläre Datei mit genau einem Link sein, auf dieselbe Weise besessen, für Gruppe und andere gesperrt (Modus 0600), nicht leer und höchstens 2.000.000 Byte groß. Eine Ablehnung nennt den Pfad und nie einen Inhalt. Der Spawner liest die Dateien einmal beim Start, starte ihn also neu, wenn du eine Datei ersetzt.

Für den Sandbox-Dienst setzt die CLI `SANDBOX_BACKEND=incus`, `SANDBOX_INCUS_IMAGE` (den Alias `tale-sandbox-runtime-` gefolgt von den ersten 32 Hexadezimalziffern des Digests des Runtime-Images), `SANDBOX_INCUS_IMAGE_SOURCE` (die Digest-Referenz dieses Images, die der Node lädt, solange der Alias fehlt), die drei Dateipfade und `SANDBOX_EGRESS_PROXY`. Sie entfernt `SANDBOX_RUNTIME`, `SANDBOX_EGRESS_NETWORK` und `SANDBOX_HUB_PORT`, die unter Incus nicht gelten. Der Alias trägt einen Teil des Digests, weil der Spawner einen Alias, den es schon gibt, nie erneut lädt: Ein neues Runtime-Image braucht einen neuen Alias. Diese zehn Variablen gehören der CLI, deshalb wird eine Spezifikation mit `sandbox` abgelehnt, wenn ihre `environment` eine davon nennt. Alles Übrige deklarierst du wie gewohnt unter `environment`: `SANDBOX_INCUS_ENDPOINT`, `SANDBOX_INCUS_PROJECT`, `SANDBOX_INCUS_PROFILE`, `SANDBOX_INCUS_NETWORK`, `SANDBOX_INCUS_STORAGE_POOL`, `SANDBOX_MAX_SESSIONS` und die weiteren in der [Umgebungsvariablen-Referenz](/de/self-hosted/configuration/environment-reference). Der [Incus-Vertrag](https://github.com/tale-project/tale/blob/main/services/sandbox/docs/incus.md) nennt, was auf dem Node anzulegen ist.

Mit der Deklaration wird `backend-api` auf `<address>:3005` und `sandbox-llm-gateway` auf `<address>:8080` veröffentlicht; die Ports anderer Dienste ändern sich nicht. Die Adresse muss auf dem Docker-Host vorhanden sein, wenn seine Container starten, und die Netzwerk-ACL des Nodes muss Sitzungen erlauben, diese beiden Ports auf ihr zu erreichen. Sitzungen nutzen den deklarierten Proxy, nicht den Dienst `sandbox-egress` des Stacks, der weiterläuft. Verbundene Geräte und der gemeinsame Build-Cache entfallen, und Docker innerhalb einer Sitzung bleibt aus, bis du `SANDBOX_DOCKER_IN_CONTAINER=true` setzt. Die Incus-Form braucht einen POSIX-Host, wie jeder Befehl für verwaltete Bundles.

Ändere die Deklaration und wende ein neues Bundle an, um ein laufendes Deployment vom Docker-Backend auf Incus umzustellen oder zurück. Die Anwendung erstellt den Sandbox-Container neu, und eine Sitzung überlebt ihren Spawner, während nur das Backend sie sieht, das sie erstellt hat. Deshalb hindert die Anwendung zuerst den ausgehenden Spawner daran, neue Sitzungen anzunehmen, und liest bis zu fünf Minuten lang, wie viele er noch hält. Bleiben welche übrig, lehnt sie ab und nennt ihre Anzahl und das ausgehende Backend, nie ihre Kennungen. Die Laufzeit hat zu diesem Zeitpunkt noch nichts geladen oder geschrieben, aber der erste Versuch hat bereits den Snapshot als Wiederherstellungspunkt des Deployments erstellt und das Bundle wie bei jedem unterbrochenen Deployment als ausstehend vermerkt. Erneut anwenden lässt sich nur dasselbe Bundle, und es erstellt keinen zweiten Snapshot; jedes andere Bundle wird abgelehnt, bis es den sha256 des ausstehenden Bundles als `supersedesPendingBundle` deklariert. Solange der Spawner entleert wird, beendet er Sitzungen, die seine Nachlaufzeit überschreiten (`SANDBOX_SESSION_MAX_LINGER_MS`, standardmäßig 30 Minuten): Wende dasselbe Bundle danach erneut an. Willst du den Wechsel aufgeben, starte den Spawner neu, was das Entleeren aufhebt, und wende ein Bundle für das Backend an, das du behältst und das das ausstehende Bundle als `supersedesPendingBundle` deklariert; ist diese Anwendung bereit, nimmst du die Deklaration wieder heraus und bereitest erneut vor. Ein Spawner, der nicht läuft, kann nicht sagen, ob er Sitzungen hält; starte ihn oder entferne seinen Container, um sie aufzugeben, und wende erneut an. Das Entleeren stoppt und löscht nichts, und die CLI löscht keine Sitzung, kein Volume und kein Verzeichnis; das Zugangsdaten-Verzeichnis bleibt auch nach der Rückkehr zu Docker bestehen, damit die Deployment-Automatisierung es entfernt. Compose ersetzt die Container `sandbox`, `backend-api` und `sandbox-llm-gateway`, weil sich ihre Mounts, ihre Umgebung oder ihre veröffentlichten Ports ändern. Ein Probelauf meldet, dass sich das Backend ändert und die Anwendung zuerst entleert, und entleert selbst nichts. Jede Anwendung, mit oder ohne Wechsel, entfernt die Variablen des anderen Backends aus der Datei `.env`; eine Spezifikation für das Docker-Backend behält die, die sie in `environment` deklariert.

#### Bundle vorbereiten, prüfen und anwenden

Setze `TALE_DEPLOY_SPEC` auf diese Datei, `TALE_DEPLOY_BUNDLE` auf ein neues absolutes Ausgabeverzeichnis und `TALE_CLI_COMMIT` auf den vollständigen Commit des Binaries. `DEPLOYMENT_COMMIT` ist ein optionaler Herkunftsvermerk für die Orchestrierung; lass die zugehörigen Flags bei Nichtgebrauch weg. Die Spezifikation ist JSON oder dieselbe Deklaration als YAML in einer Datei, deren Name auf `.yml` oder `.yaml` endet: YAML wird als Version 1.2 gelesen, verweigert einen doppelt geschriebenen Schlüssel und jeden Alias und bedeutet genau das, was das JSON derselben Deklaration bedeutet; dasselbe gilt für eine `configurationSource`-Datei. Bereite vor und prüfe, übertrage das vollständige Verzeichnis und führe Vorschau und Deployment auf dem Ziel mit derselben festgelegten CLI aus.

```bash
tale --json deploy prepare \
  --spec "$TALE_DEPLOY_SPEC" \
  --deployment-ref "$DEPLOYMENT_COMMIT" \
  --output "$TALE_DEPLOY_BUNDLE"

tale --json deploy verify-bundle \
  --bundle "$TALE_DEPLOY_BUNDLE" \
  --cli-ref "$TALE_CLI_COMMIT" \
  --deployment-ref "$DEPLOYMENT_COMMIT"

tale --json deploy --bundle "$TALE_DEPLOY_BUNDLE" \
  --cli-ref "$TALE_CLI_COMMIT" \
  --deployment-ref "$DEPLOYMENT_COMMIT" --dry-run

tale --json --yes deploy --bundle "$TALE_DEPLOY_BUNDLE" \
  --cli-ref "$TALE_CLI_COMMIT" \
  --deployment-ref "$DEPLOYMENT_COMMIT"
```

`deploy prepare` akzeptiert optional `--sources-file <file>` mit einer Zuordnung von `repository@fullSHA` zu vorhandenen exakten Checkouts. Sonst lädt die CLI kanonische GitHub-Repositories oder ein Konfigurations-Repository auf einem erlaubten Forgejo-Host (`https://git.tale.dev/<owner>/<repo>`). Übergib den Inhalt eines nur lesenden SSH-Schlüssels für private Client-Repositories während der Vorbereitung über `TALE_SOURCE_SSH_KEY`. Die CLI prüft GitHubs SSH-Hostschlüssel über HTTPS und hält den Schlüssel aus Paket und Runtime heraus. Eine Forgejo-Quelle lädt die CLI über HTTPS mit einem nur lesenden Zugriffstoken aus `TALE_SOURCE_TOKEN`, das die Vorbereitung dafür verlangt: Die CLI gibt das Token Git nur über dessen Umgebungskonfiguration für diesen Host, nie in Argumenten, der Remote-URL, einer Datei oder einem Log, und hält es aus Paket und Runtime heraus. Docker braucht bereits Zugriff auf die Registry.

Die Vorbereitung prüft zuerst jede Konfiguration mit den eigenen Schemas der CLI und lädt und prüft erst danach die Runtime-Images. Dabei nennt sie jede Phase und jedes Image. Ein Paket mit Feldern, die diese CLI nicht kennt, lehnt sie innerhalb von Sekunden mit `native manifest normalization changes release semantics at <fields>` ab. Bereite es dann mit einer CLI vor, die mindestens so neu ist wie das Tale, für das das Paket geschrieben wurde. Einen Fehler, den die CLI bewusst meldet, zeigt sie mit seiner Ursache. Jeder andere Fehler behält eine feste Zusammenfassung, damit weder Zugangsdaten noch Ausgaben der Registry ins Log gelangen.

`deploy verify-bundle` prüft vollständiges Inventar und Datei-Hashes ohne Zielkontakt. `deploy --bundle --dry-run` prüft Konfigurationsartefakte und Zielbedingungen, ohne Änderungen anzuwenden. Verwaltete Deployments akzeptieren keine Workspace-Optionen wie `--services`, `--host` oder `--override-all`. Sie rollen den Stack unter Erhalt seines Zustands mit Zustands- und Herkunftsprüfungen aus. Das oben beschriebene Blue-Green-Verhalten des Workspace ist ein eigener Ablauf.

#### Das aktuelle Deployment prüfen

Sobald genau dieses Bundle vollständig angewendet wurde, erstellst du auf dem Deployment-Host einen aktuellen Prüfnachweis:

```bash
tale --json deploy accept --bundle "$TALE_DEPLOY_BUNDLE" \
  --cli-ref "$TALE_CLI_COMMIT" --deployment-ref "$DEPLOYMENT_COMMIT" \
  --expected-version "$TALE_RELEASE_VERSION"
```

Für diese Prüfung sind beide vollständigen Quell-Commits erforderlich; das Bundle muss mit `--deployment-ref` vorbereitet worden sein. Setze `TALE_RELEASE_VERSION` auf die unabhängig ausgewählte veröffentlichte Version ohne das Präfix `v`. Die CLI hält die bestehende Deployment-Sperre und liest den Ready-Nachweis, aktuelle Container, fixierte Images und alle drei Migrationsregister. Sie vergleicht `/api/health` des Frontends und `/api/health/ready` der API am kanonischen HTTPS-Ursprung mit frischen Prozessidentitäten aus den zuvor erfassten lokalen Containern und liest diese Identitäten anschließend erneut. Fehlende Identitäten oder ein anderer Serverprozess führen auch bei gleicher Version zur Ablehnung. OCI-Version und Quell-Commit jedes Tale-Images müssen mit dem Bundle übereinstimmen. `sourceTag` darf `sha-<source>` sein; dieses Feld beschreibt die Image-Referenz, nicht die ausgelieferte Version.

Das JSON-Ergebnis enthält Quell-Commits, Bundle- und Ready-Hashes, Image-Identitäten, den kanonischen Ursprung, beide Serverprozess-Identitäten und vollständige Migrations-IDs aus dem Quellstand samt Inventar-Hashes. Dazu gehören SQL-Migrationen der Anwendung und nummerierte TypeScript-Datenmigrationen. Fehlende, zusätzliche, doppelte oder unvollständige Migrationen, ein ausstehendes Deployment, Versionsabweichungen und geänderte Identitäten führen zur Ablehnung. Die öffentlichen Prozessidentitäten verbinden einen lokalen Container mit einer Antwort des Ursprungs; sie sind keine Zugangsdaten und kein Authentifizierungsnachweis.

Docker- und HTTPS-Beobachtungen haben eigene Abbruchfristen und teilen sich ein Zeitbudget von 120 Sekunden, das an den Beobachtungsgrenzen geprüft wird. Bundle-Prüfung, private temporäre Kopie und Bereinigung unterliegen den bestehenden Größenlimits (insgesamt 2 GiB, höchstens 256 MiB pro Datei); Wartezeiten des Dateisystems sind nicht durch eine abbrechbare Frist für den gesamten Befehl begrenzt. Verwende eine externe Prozessüberwachung, wenn du eine solche Gesamtfrist brauchst. Die Prüfung ändert keine Konfiguration, startet keine Container neu, führt keine Migrationen aus und exportiert keine Zugangsdaten. Sie ändert Sperrmetadaten und erstellt und entfernt ihre private temporäre Bundle-Kopie.

Ältere Bundles bleiben einsetzbar. Für diese Prüfung brauchen sie jedoch ein Migrationsinventar aus dem Quellstand und kompatible Server, die Prozessidentitäten ausgeben. Bereite ein geprüftes Bundle vor und wende es über den normalen Deployment-Ablauf vollständig an, bevor du seinen Prüfnachweis erstellst. Der Nachweis belegt den beobachteten Zustand zu seinem Zeitstempel; er garantiert keinen späteren Routing- oder Serverzustand. Wiederhole die Prüfung, wenn du aktuelle Belege brauchst.

#### Gespeicherten Zustand vor einem Rollout prüfen

`tale --json deploy observe --spec <file> --cli-ref <sha> --deployment-ref <sha> --machine-id-sha256 <digest>` erfasst die Identitäten der laufenden Images, Migrationsverzeichnisse, Metadaten zu Korpus und Speicherplatz sowie Nachweise zur gespeicherten nativen Konfiguration. Führe die festgelegte kompilierte CLI auf dem geprüften Linux-Host mit dessen lokalem Docker-Socket aus. Übergib private JSON-Daten über stdin als `{"environment":{"UPPERCASE_ENV_NAME":"value"}}`, mit ausschließlich den Variablen, die die geprüfte Spezifikation benötigt. Umgebungsvariablen dienen nicht als Ersatz. Die Eingabe ist auf 64 KiB, 128 Schlüssel und 8192 Byte pro Wert begrenzt.

Der Befehl verwendet vorhandene Zugangsdaten sowie die exakt gespeicherten Konto- und Organisations-IDs. Er liest erhaltene Pack-Dateien ohne erneute Kompilierung, prüft aktuelle native Versionen, Dateien und die Eigentümer der enthaltenen Skills und kontrolliert anschließend Dateizustand und Containeridentitäten erneut. Er erstellt nur temporäre Hilfsdateien und Anmeldesitzungen, entfernt die Hilfsdateien danach und meldet sich ab. Er legt keine Identitäten an, bereitet keine Konfiguration vor, wendet keine an, migriert nicht, startet nichts neu, bereinigt keine Ressourcen und hält keine Cutover-Sperre. Docker- und native Lesezugriffe sind begrenzt; überwache den Prozess extern, um auch Wartezeiten auf das Dateisystem zu begrenzen.

Eine vollständige Beobachtung liefert `ok:true` und `data.complete:true`. Fehlen ältere Zustands- oder Eigentumsnachweise, enthält der Bericht die verfügbaren Host- und Datenbankdaten mit `ok:false`, `data.complete:false`, einem festgelegten Ursachencode und Exit-Code `3`. Bewahre ihn für die Untersuchung auf. Ungültige Eingaben, abweichende Identitäten oder ein geänderter Zustand führen zur Ablehnung. Kein Ergebnis bestätigt den Ready-Zustand, erlaubt einen Cutover oder beweist, dass Packs ein späteres Deployment überstehen. Dafür gilt weiterhin der normale geprüfte Deployment- und Abnahmeablauf.

#### Native Identität bereitstellen

`deploy provision [--bundle <directory>]` ist die lokale Backend-Phase des Bundle-Deployments. Sie liest höchstens 64 KiB privates JSON von stdin, weist das lokale Konto und die ausgewählte Organisation nach und meldet die Sitzung vor der Erfolgsmeldung ab. Weil dieses JSON über stdin kommt, kann der Befehl keine Bestätigung abfragen und verlangt deshalb `--yes`; das Bundle-Deployment übergibt es selbst. Ohne `--yes` bricht er mit Exit-Code `4` ab, bevor er sich anmeldet oder etwas ändert. Die Felder umfassen `origin`, `email`, `password`, `slug`, `name`, `ssoEnabled`, optionale Entra-Zugangsdaten oder ein [OpenID-Connect-Block](#managed-oidc-sign-in) und `nativeClients`. Standardmäßig bleibt das bestehende Konto erforderlich. Explizites `identity.bootstrap: "fresh"` erlaubt die Anlage des ersten lokalen Kontos und der Organisation. Ein Bundle bindet diese Wahl und die vorbereiteten Konfigurationen vor nativen Änderungen. `deploy provision` verweigert Workspace-Flags und `--dry-run`; nutze lesende Bundle- und Konfigurationsprüfungen. Die optionalen Erwartungen `--cli-ref` und `--deployment-ref` erfordern `--bundle` und greifen vor der Anmeldung.

Das Bundle-Deployment ruft `deploy provision` mit internen Optionen für reine Konfigurationsänderungen und die Prüfung gespeicherter Identitäten auf; nutze dafür als Betreiber `tale deploy --bundle <directory> --configuration-only`.

Für einen administrativ geprüften neuen Betreiber deklarierst du ausdrücklich `identity.emailVerification: "operator-attested"`. Damit bestätigst du als Betreiber den Besitz der E-Mail-Adresse des authentifizierten Kontos; eine Postfachzustellung ist damit nicht nachgewiesen. Das Backend verwendet ein kurzlebiges natives Prüftoken für genau dieses Konto und diese Adresse und erhält native Hooks. Es verschickt keine E-Mail, ändert keine Adresse und erstellt keine weitere Sitzung. Die Option ist nur mit `bootstrap: "fresh"` zulässig. Ohne sie bleibt die normale native E-Mail-Prüfung bestehen. Ändert sich der Prüfstatus eines zuvor freigegebenen Kontos, stoppt der Ablauf zur Prüfung.

Ersetze für ein neues Ziel `projectId` einer Konfiguration durch `project: { "key": "NORTH", "name": "Configuration" }`. Native Projektschlüssel haben 2–6 Großbuchstaben, Namen höchstens 80 Zeichen. `skillOwner: "operator"` überträgt eine geprüfte Quellkapsel und kompiliert sie im Backend für den authentifizierten nativen Benutzer; der Host prüft das Ergebnis unabhängig. Explizite bestehende IDs und bereits an Besitzer gebundene Releases behalten ihr Verhalten.

Jeder native Client wählt eine bestehende `clientId` oder explizites `managed: true`. Vor der nativen Anlage speichert die CLI eine private Absicht; danach liefert sie nur einen privaten Übergabepfad und SHA für die Zugangsdaten. Wiederholungen erhalten IDs, Sicherheitsrichtlinie und Secrets. Unklare Annahme ohne passendes natives Objekt stoppt. Bei bestehenden Clients lassen sich nur Anzeigename und HTTPS-Callback-URLs angleichen. Auf unterstützten 0.5-Backends verwenden nötige Anlagen oder Änderungen feste backendlokale Auth-Adapter, deren Verbindungen anschließend schließen. Es entstehen keine öffentliche Registrierungs- oder Update-Route, frei wählbaren Modulpfade oder Secret-Rotationen. Die CLI unterstützt die Richtlinien des Anmeldeanbieters ab Tale v0.5.33, unabhängig davon, ob sich [Coding-Agents selbst registrieren dürfen](/de/self-hosted/configuration/environment-reference). Weicht die Richtlinie der Runtime davon ab, stoppt die Bereitstellung, nennt die abweichenden Einstellungen und lässt die gespeicherten Zugangsdaten unverändert.

#### Den Hostnamen eines verwalteten Deployments ändern {#managed-origin-migration}

Verwende das bestehende verwaltete Deployment und sein privates Zustandsverzeichnis. Der Ablauf ändert die Origin-Bindungen des vorhandenen Kontos, der Organisation und der Clients. Er verschiebt keine Datenbank und legt keine Ersatzidentitäten an.

1. Setze `origin` in der Deployment-Spezifikation auf die neue HTTPS-Origin und `identity.migrateOriginFrom` auf die genaue bisherige HTTPS-Origin, etwa `https://old.example.org`. Beide müssen verschieden sein. Behalte `identity.bootstrap: "fresh"`, Konto, Organisation und die Schlüssel der verwalteten Clients bei.
2. Prüfe vor der Bundle-Vorbereitung den gespeicherten Zustand. Der Bootstrap muss abgeschlossen sein. Jede deklarierte E-Mail-Bestätigung und jeder verwaltete Client benötigen ihr passendes abgeschlossenes Journal. Fehlende, ausstehende oder fremde Identitäts- und Client-Journale blockieren die Migration.
3. Bereite das Bundle vor, prüfe es, kontrolliere die Vorschau und wende es mit dem oben beschriebenen Ablauf an. Die CLI authentifiziert das bestehende Konto und prüft die Client-Zugangsdaten, bevor sie die Origin-Bindungen aktualisiert. Bei einer Wiederholung akzeptiert sie abgeschlossene Journale an beiden deklarierten Origins und erhält IDs und Secrets.
4. Exportiere nach dem abgeschlossenen Deployment-Beleg die Client-Konfiguration für den neuen Issuer. Entferne `migrateOriginFrom` aus künftigen Deployment-Spezifikationen.

Ist native Konfiguration deklariert, braucht sie ebenfalls ihren gespeicherten Beleg. Die Migration erhält Organisations-ID und Slug und prüft jede Ressource mit dem üblichen Plan- und Rückleseablauf. Eine an der neuen Origin unterbrochene Konfigurationsänderung lässt sich nur mit genau ihrem ausstehenden Plan fortsetzen. Ein ausstehender Konfigurationsbeleg an der alten Origin blockiert die Migration.

Für den Rückweg nach einer abgeschlossenen Migration tauschst du beide Origins ausdrücklich und durchläufst denselben geprüften Ablauf. Plane DNS, Zertifikate, Callback-Registrierungen und Zugriffstests mit [TLS und Domains](/de/self-hosted/configuration/tls-and-domains). Die Änderung der Bundle-Origin erledigt diese externen Schritte nicht.

#### Die Anmeldeadresse des Deploy-Operators ändern {#managed-operator-address-migration}

Ein verwaltetes Deployment meldet sich bei jedem Lauf als sein `identity`-Operator an. Soll dieses Konto eine Maschinenadresse bekommen, damit sich Personen mit eigenen Konten anmelden, behältst du das Konto und änderst nur seine Anmeldeadresse. Seine Benutzer-ID und alles, was daran hängt – verwaltete Clients, Skills im Besitz des Operators, API-Schlüssel und aufbewahrte Journale –, bleibt erhalten.

1. Setze `identity.email` auf die neue Adresse und `identity.migrateEmailFrom` auf die genaue bisherige Adresse. Beide müssen verschieden sein. Behalte `identity.bootstrap: "fresh"` und das Passwort des Kontos bei. Der Bootstrap muss abgeschlossen sein, und eine deklarierte E-Mail-Bestätigung braucht ihr abgeschlossenes Journal.
2. Bereite das Bundle vor, prüfe es, sieh dir die Vorschau an und wende es an. Die CLI liest die aktuelle Adresse des aufbewahrten Kontos im Backend, meldet sich damit an und weist die aufbewahrte Benutzer-ID nach. Sie hält die Änderung im Journal fest, benennt das Konto über den nativen Adapter um, beendet alle Sitzungen des Kontos und meldet sich mit der neuen Adresse erneut an. Die Umbenennung ist an die bisherige Adresse gebunden, sodass eine gleichzeitige Änderung abgelehnt statt überschrieben wird. Eine deklarierte E-Mail-Bestätigung bestätigt danach die neue Adresse.
3. Ein erneuter Lauf nach einer Unterbrechung findet die Adresse bereits geändert vor und schließt die Journale ohne zweite Umbenennung ab. `migrateEmailFrom` danach deklariert zu lassen, schadet nicht; entferne es, sobald der Deployment-Beleg bereit ist.

Hält ein anderes Konto die neue Adresse, das aufbewahrte Konto keine der beiden Adressen oder das Operator-Konto eine Single-Sign-on-Verknüpfung, stoppt das Deployment vor jeder Änderung. Entferne eine solche Verknüpfung zuerst: Sie gehört der Person, die sich damit angemeldet hat, nicht einem Maschinenkonto.

#### Einen Break-Glass-Administrator deklarieren {#managed-break-glass}

`identity.breakGlass` hält einen Administrator für den Fall bereit, dass der Deploy-Operator nicht verfügbar ist, etwa `{ "email": "break-glass@example.org", "passwordHash": { "env": "TALE_BREAK_GLASS_PASSWORD_HASH" } }`. Die Adresse ist ein fester Wert oder eine verpflichtende Umgebungsreferenz und muss sich von der aktuellen und der bisherigen Adresse des Operators unterscheiden. Das Passwort erreicht das Deployment nie: Erzeuge seinen Hash mit `tale auth hash-password` dort, wo das Passwort aufbewahrt wird, und übergib nur den Hash.

Jedes Deployment gleicht das Backend an die Deklaration an. Ein fehlendes Konto wird mit bestätigter Adresse und genau den deklarierten Zugangsdaten angelegt, und ein aufbewahrtes Journal bindet die Adresse an seine Konto-ID, sobald das Konto existiert. Spätere Deployments setzen das gebundene Konto auf die deklarierten Zugangsdaten zurück und beenden alle seine Sitzungen, sobald sich die Zugangsdaten ändern, auch wenn sie einen unterbrochenen Lauf abschließen. Ein Konto mit dieser Adresse, das nicht von diesem Deployment angelegt wurde, oder später ein anderes Konto mit dieser Adresse stoppt das Deployment. Das Konto wird über die nativen Mitglieder-Endpunkte `admin` der verwalteten Organisation; ein `owner` wird nie verändert. Das Deployment meldet sich nie mit diesem Konto an. Ändere sein Passwort über den deklarierten Hash, nicht in der Anwendung. Das Deployment hält keinen Zeitpunkt der Passwortänderung fest; eine Richtlinie zur Passwortrotation der Organisation kann dieses Konto daher nach einem neuen Passwort fragen, das das nächste Deployment wieder zurücksetzt.

#### Personen über einen OpenID-Connect-Anbieter anmelden {#managed-oidc-sign-in}

`identity.ssoEnabled` schaltet die einzige Single-Sign-on-Verbindung der Organisation ein oder aus. Bei Microsoft Entra ID stammt die Verbindung aus `identity.tenantId`, `identity.clientId` und `identity.clientSecret`. Für jeden anderen Anbieter, der OpenID Connect spricht, etwa ZITADEL, Keycloak oder Okta, deklarierst du stattdessen `identity.oidc`:

```json
{
  "identity": {
    "ssoEnabled": true,
    "oidc": {
      "displayName": "Example sign-in",
      "issuer": "https://id.example.org",
      "clientId": { "env": "EXAMPLE_OIDC_CLIENT_ID" },
      "clientSecret": { "env": "EXAMPLE_OIDC_CLIENT_SECRET" },
      "claimMappings": { "email": "upn" },
      "trustEmail": true
    }
  }
}
```

| Feld | Bedeutung |
| --- | --- |
| `issuer` | Die Issuer-URL des Anbieters: HTTPS, ohne abschließenden Schrägstrich, Query oder Fragment (einfaches HTTP ist nur für eine Loopback-Adresse zulässig). Ein fester Wert oder ein Umgebungsverweis. Tale ermittelt daraus die Endpunkte. |
| `clientId`, `clientSecret` | Die Zugangsdaten der Anwendung als Umgebungsverweise. Ein Bundle enthält die Namen, nie die Werte. |
| `displayName` | Was Personen auf der Anmeldeseite sehen. Standard: `OpenID Connect`. |
| `scopes` | Die angeforderten Scopes. Standard: `openid`, `profile` und `email`. |
| `pkce` | Ob die Anmeldung PKCE nutzt. Standard: `true`. |
| `claimMappings` | Die Claim-Namen als Punktpfade, die `email`, `name` und `groups` tragen. Deklariere mindestens einen oder lass den Block weg. Einen Claim, dessen eigener Name Punkte enthält, etwa `https://example.com/roles`, liest Tale unter genau diesem Namen. |
| `trustEmail` | Markiert die Adresse des zugeordneten E-Mail-Claims bei der Anmeldung als bestätigt. Standard: `false`. Setzt `claimMappings.email` voraus. |

Die Verbindung wird wie die Entra-Verbindung geschrieben: Neue Mitglieder erhalten die Rolle `member`, und Rollen und Teams vergibt der Anbieter nicht. Personen werden anhand der Adresse im E-Mail-Claim den Mitgliedern zugeordnet, die Tale bereits hat. Ordnest du diesen Claim zu, muss der Anbieter ihn senden: Eine Anmeldung, deren Antwort ihn nicht enthält, wird abgelehnt, und Tale weicht nie auf den einfachen Claim `email` oder `preferred_username` aus, den eine Person beim Anbieter womöglich selbst ändern kann. Ohne Zuordnung liest Tale `email` und danach `preferred_username`, wie bei jeder generischen OIDC-Verbindung. Eine Adresse, die kein Konto des Deployments besitzt, legt wie bei Entra ein neues Mitglied an. Eine Adresse, die zu einem Konto gehört, das nicht Mitglied der Organisation ist, wird abgelehnt, und nichts wird verändert.

`trustEmail` ist für einen Anbieter gedacht, dessen zugeordneten Claim eine Administratorin oder ein Administrator einträgt und eine Person nicht ändern kann. Tales eigener [OpenID-Connect-Aussteller](/de/develop/api-reference) und die Einwilligung von Coding-Agents akzeptieren nur Mitglieder mit bestätigter Adresse, und eine Adresse, mit der man sich über Entra angemeldet hat, gilt bereits als bestätigt. Das Flag gilt nur für den zugeordneten Claim, und die Verbindung lehnt es ohne Zuordnung ab.

Die Claim-Pflicht und `trustEmail` setzt das Backend durch. Sie gelten daher, sobald die Runtime-Revision des Deployments sie enthält. Eine ältere Runtime weicht auf den einfachen `email`-Claim aus und ignoriert `trustEmail`. Eine CLI, die das Feld noch nicht kennt, lehnt eine Deklaration mit `identity.oidc` ab.

Deklariere sowohl die Entra-Felder als auch `identity.oidc`, wenn dieselbe Deklaration Hosts bedient, die die Zugangsdaten unterschiedlicher Anbieter halten. Dann muss jeder Verweis beider Blöcke `optional` sein, auch der Issuer, wenn er ein Verweis ist:

```json
{
  "identity": {
    "ssoEnabled": true,
    "tenantId": { "env": "EXAMPLE_ENTRA_TENANT_ID", "optional": true },
    "clientId": { "env": "EXAMPLE_ENTRA_CLIENT_ID", "optional": true },
    "clientSecret": { "env": "EXAMPLE_ENTRA_CLIENT_SECRET", "optional": true },
    "oidc": {
      "issuer": { "env": "EXAMPLE_OIDC_ISSUER", "optional": true },
      "clientId": { "env": "EXAMPLE_OIDC_CLIENT_ID", "optional": true },
      "clientSecret": { "env": "EXAMPLE_OIDC_CLIENT_SECRET", "optional": true }
    }
  }
}
```

Die Umgebung des Ziels wählt den Block: den, dessen Zugangsdaten sich auflösen. Das Deployment stoppt, bevor sich etwas ändert, wenn sich beide Blöcke auflösen, wenn sich keiner auflöst oder wenn sich ein Block nur teilweise auflöst; die Meldung nennt die Variablen. Ein Issuer-Verweis, der sich ohne die Client-Zugangsdaten auflöst, macht ein Ziel nicht zu dem des Anbieters.

Eine Deklaration, die `identity.oidc` nennt, verwaltet auch die Verbindung, die schon da ist. Sie liest sie zuerst und erkennt zwei Verbindungen als ihre eigenen an: die verwaltete Entra-Verbindung und die generische OpenID-Connect-Verbindung für den deklarierten Issuer. Sie ersetzt jede durch die andere, und `ssoEnabled: false` entfernt jede von beiden. Jede andere Verbindung, also ein anderer Anbieter, ein anderer Issuer oder ein Issuer, den dieser Host nicht liefert, stoppt das Deployment mit einer Meldung, die den Anbieter nennt; es wird nichts geschrieben oder entfernt. Eine Deklaration ohne `identity.oidc` verhält sich wie bisher und erkennt nur die verwaltete Entra-Verbindung an. Andere Organisationen auf demselben Host behalten ihre eigenen Verbindungen: Mit `ssoEnabled: false` läuft ein Deployment, dessen Organisation keine Verbindung hat, weiter, auch wenn sich eine andere Organisation per Single Sign-on anmeldet; es stoppt nur, wenn es die Verbindung der eigenen Organisation entfernen würde, während eine andere Organisation eine hat.

#### Erzwungene Zwei-Faktor-Anmeldung

Ein verwaltetes Deployment meldet sich allein mit dem Passwort als sein Operator an. Erzwingt die Organisation `two_factor_policy`, gib dem Operator einen Passkey und nie eine Authenticator-App: Die Passwort-Anmeldung eines Kontos mit Authenticator-App wird mit einer Code-Abfrage beantwortet, und ein Konto ohne beide Faktoren wird nach Ablauf seiner Übergangsfrist zur Einrichtung geschickt. Die CLI stoppt bei beiden Antworten und nennt die erhaltene. Personen melden sich mit eigenen Konten an und können beide Faktoren nutzen.

#### Zugangsdaten nativer Clients exportieren

Um Zugangsdaten eines verwalteten Clients an eine separate Anwendung zu übergeben, setze `NATIVE_CLIENT_KEY` auf den deklarierten Schlüssel und `PRIVATE_EXPORT_DIRECTORY` auf einen neuen privaten Ausgabeordner. Dessen übergeordneter Ordner muss bereits deinem Konto gehören, Modus `0700` haben und unter vertrauenswürdigen Verzeichnissen liegen. Exportiere aus demselben freigegebenen Deployment, ohne Backend-Pfade oder Containernamen auszuwerten:

```bash
tale --json deploy export-client --bundle "$TALE_DEPLOY_BUNDLE" \
  --client "$NATIVE_CLIENT_KEY" --output "$PRIVATE_EXPORT_DIRECTORY" \
  --env-prefix TALE_OIDC --cli-ref "$TALE_CLI_COMMIT" \
  --deployment-ref "$DEPLOYMENT_COMMIT"
```

Der Ausgabeordner hat Modus `0700`. Seine regulären Dateien `client.json`, `receipt.json` und optional `consumer-env.json` haben Modus `0600`. Mit `--env-prefix` entsteht die letzte Datei als wörtliche Zuordnung der vier Zeichenketten `TALE_OIDC_ISSUER`, `TALE_OIDC_CLIENT_ID`, `TALE_OIDC_CLIENT_SECRET` und `TALE_OIDC_ORG_SLUG`. Der Issuer besteht aus der Tale-Origin und `/api/auth`. Übertrage die Bytes über deinen privaten Zugangsdatenkanal und lass die Anwendung JSON lesen; führe die Datei nicht als Shell aus und veröffentliche sie nicht als CI-Artefakt. Stdout enthält nur unkritische Metadaten, Pfade, Größen und Hashes. Eine identische Ausgabe wird erst nach erneuter Zustands- und vollständiger Artefaktprüfung wiederverwendet. Unvollständige, veraltete oder fremde Ausgaben stoppen ohne Überschreiben.

### Plattform konfigurieren

Mit `tale config` verwaltest du bestehende Plattform-Einstellungen über die nativen APIs. Speichere diese Deklaration als `configuration.json`, um Akzentfarbe und ein Inaktivitätslimit von 45 Minuten festzulegen:

```json
{
  "schemaVersion": 1,
  "resources": [
    {
      "kind": "branding",
      "config": {
        "accentColor": "#336699"
      }
    },
    {
      "kind": "governance",
      "key": "session_idle_timeout",
      "config": {
        "enabled": true,
        "idleTimeoutMinutes": 45
      }
    }
  ]
}
```

Setze `TALE_URL` auf die HTTPS-Origin der Instanz und `TALE_ORG_ID` auf die native Organisations-ID. Übergib ein berechtigtes Sitzungscookie über `TALE_CONFIG_COOKIE`; es gehört weder in Argumente noch in versionierte Dateien. Prüfe die Deklaration lokal, speichere und prüfe den Plan, wende ihn an und vergleiche den nativen Zustand:

```bash
tale --json config validate --file configuration.json
tale --json config plan --file configuration.json \
  --url "$TALE_URL" --org "$TALE_ORG_ID" --output configuration-plan.json
tale --json --yes config apply --file configuration.json \
  --url "$TALE_URL" --org "$TALE_ORG_ID" \
  --plan configuration-plan.json --receipt configuration-receipt.json
tale --json config read --file configuration.json \
  --url "$TALE_URL" --org "$TALE_ORG_ID"
```

Die Ausgabe- und Belegordner müssen bereits existieren. Eine HTTP-Verbindung über Loopback braucht zusätzlich `--origin` mit der öffentlichen HTTPS-Origin. `read` meldet für jede deklarierte Ressource `matches`. Der Plan zeigt Organisations- oder Instanzumfang, aktuelle und gewünschte Hashes sowie native Folgewirkungen. Zum Anwenden müssen Deklaration und Ziel exakt stimmen. Eine konkurrierende native Änderung stoppt den Schreibvorgang. Nicht deklarierte Ressourcen bleiben bestehen. Die CLI bietet weder Löschbefehle noch beliebige Dateizugriffe.

Diese Ressourcenarten nutzen die gemeinsamen Plattform-Schemas und nativen Berechtigungen:

| Art                   | Konfiguration                                             | Geltungsbereich |
| --------------------- | --------------------------------------------------------- | --------------- |
| `branding`            | Native Branding-Felder                                    | Organisation    |
| `governance`          | Dateibasierte Richtlinie mit `key` und nativer `config`   | Organisation    |
| `provider`            | Eigene Anbieterdefinition und optionale `expectedModels`  | Organisation    |
| `provider-credential` | Metadaten benannter Umgebungszugangsdaten                 | Organisation    |
| `knowledge-embedding` | Anbieter, Modell, Dimensionen, Endpunkt und Servergrenzen | Organisation    |
| `deployment`          | Instanz-Einstellungen einschließlich Sandbox-Runtime      | Instanz         |

Mit `agent-tools` verwaltest du ausschließlich die Tool-Berechtigungen eines vorhandenen Agenten. `config` enthält die exakten Werte für `projectId` und `agentId` sowie das vollständige gewünschte Array `tools`, etwa `["task_find", "task_get", "task_review"]`. Führe jede Berechtigung auf, die erhalten bleiben soll; `[]` entfernt alle Tool-Berechtigungen. Der native Katalog lehnt unbekannte Namen ab und vereinheitlicht Reihenfolge und Duplikate vor der Hash-Berechnung.

Zum Anwenden brauchst du Bearbeitungsrechte für das aktive Projekt. Der Agent darf nicht von der Plattform verwaltet werden. Mitglieder können die begrenzte Konfiguration lesen. Alle anderen Agentenfelder bleiben unverändert, einschließlich Anweisungen, Modell und der exakten Zugriffsrechte auf Secrets. Der native Hash schützt vor konkurrierenden Tool-Änderungen; eine geänderte Auswahl macht auch veraltete vollständige Agentenspeicherungen ungültig. Eine gleichwertige Auswahl ändert weder Zeitstempel noch Audit-Einträge. Fehlt der Runtime die angeforderte Fähigkeit, lehnt sie den Vorgang ab. Lies die Tools nach dem Anwenden zurück und bewahre den ausstehenden Beleg auf, um einen unterbrochenen Vorgang fortzusetzen.

Mit `agent-model` legst du die Ausführungskonfiguration für künftige Starts eines vorhandenen Agenten fest. `config` benötigt die exakten Werte für `projectId` und `agentId` sowie `harness`, `model` und einen ausdrücklich gewählten `modelProvider` aus dem nativen Katalog. Die Plattform prüft diese Kombination und die verfügbaren Zugangsdaten; sie weicht nicht auf einen anderen Anbieter aus. Es gelten dieselben Bearbeitungsrechte für das Projekt und dieselbe Einschränkung für plattformverwaltete Agenten. Anweisungen, Tools, Skills, Connectors und Secret-Berechtigungen bleiben unverändert. Bereits eingereihte und laufende Arbeit behält die vollständige Konfiguration, die bei ihrer Zulassung gespeichert wurde. Eine identische Auswahl ändert nichts; eine geänderte Auswahl macht veraltete vollständige Agentenspeicherungen ungültig. Ein bisher nicht festgelegter Anbieter erscheint beim Zurücklesen als `null`, in einer Deklaration musst du jedoch einen auswählen. Nutze die vorhandenen Befehle zum Planen, Anwenden und Zurücklesen und bewahre bei einer Unterbrechung den Beleg auf.

Mit `task-review-context` registrierst du eine unbenutzte operative Aufgabe für genau einen Prüfer. `config` enthält `projectId`, `taskId`, `reviewerAgentId` und `enabled`. Standardmäßig muss die Aufgabe bereits existieren und darf keinen Ausführungs- oder Prüfverlauf und keine Umsetzungsarbeit enthalten. Zum Erstellen ergänzt du `createIfMissing: true` neben `kind` und `config` und wählst eine feste UUID für `taskId`. Mit Bearbeitungsrechten für das Projekt kannst du die Backlog-Aufgabe dann in einer Transaktion erstellen und registrieren. Scheitert die Registrierung, bleiben weder Aufgabe noch Änderungen an Zählern oder Audit-Protokoll zurück. Der Prüfer benötigt bereits `task_review`; die Registrierung vergibt keine Tools und startet keine Arbeit. Bestehende Aufgaben müssen weiterhin die Prüfungen für unbenutzte Aufgaben bestehen; belegte Identitäten werden nie überschrieben. Behalte bei einer Unterbrechung dieselbe ID und den ausstehenden Beleg. Beim Deaktivieren bleiben Prüfer und Zweck erhalten.

Mit `project-dispatch` deklarierst du die [Arbeitsverteilung](/de/platform/projects/dispatch) eines Projekts mit ihren ständigen Rollen und Schranken: welche Agenten die bereite Arbeit des Projekts starten und wie viele Läufe sie gleichzeitig halten. `config` enthält die exakte `projectId` und die Felder der Arbeitsverteilung: `enabled`, `agents`, `maxConcurrentRuns`, `statuses` und `assignment`, optional außerdem `perAgentConcurrency`, `rebalance`, `labels`, `admission`, `standingRoles` und `gates`. Ein Projekt hat genau eine Arbeitsverteilung. Hat es noch keine, legt die Deklaration sie an, je nach `enabled` ein- oder ausgeschaltet. Jedes Anwenden ersetzt das ganze Dokument: Ein weggelassenes Feld gilt mit seinem Standardwert, und eine Änderung in der App wird überschrieben. Anwenden dürfen Projektadministratoren sowie Inhaber und Admins der Organisation, und nur auf einem aktiven Projekt. Die Plattform lehnt eine Arbeitsverteilung ab, die einen Agenten oder eine Aufgabe außerhalb des Projekts nennt, eine ständige Rolle auf einer archivierten Aufgabe, einen ungültigen Cron-Ausdruck oder ein Label, das das Projekt nicht hat. Deklariere die Labels deshalb mit `project-label` oder lege sie zuerst an. Eine eingeschaltete Arbeitsverteilung startet sofort Arbeit, deshalb wendet die CLI sie nach allen anderen Ressourcen der Deklaration an. Deklariere jede Schranke unter `gates`. Was ein externes System über `POST /api/v1/projects/{id}/dispatch/gates/{key}` zu einer Schranke meldet, ist Laufzeitzustand und taucht weder in der Deklaration noch im Plan noch beim Zurücklesen auf. Kann die Runtime eine gespeicherte Arbeitsverteilung nicht lesen, etwa weil eine neuere Tale-Version sie geschrieben hat, wird sie beim Planen abgelehnt, statt als neue geplant zu werden.

Eine Deklaration kann auch anlegen, womit eine Gruppe von Agenten arbeitet: ihr Projekt, dessen Labels, ihre Agenten und Daueraufgaben sowie die Agent-Secrets und Connector-Zugangsdaten, die sie nutzen. Jede dieser Arten übernimmt die Ressource, die ihre Identität nennt. Soll eine noch nicht vorhandene angelegt werden, ergänzt du `createIfMissing: true` neben `kind` und `config`; ein Projekt, ein Agent und eine Aufgabe brauchen dann eine feste UUID, die du wählst, damit ein wiederholtes Anwenden findet, was ein unterbrochenes schon angelegt hat. Ein weggelassenes Feld behält, was Tale gespeichert hat; ein angegebenes Feld wird bei jedem Anwenden auf den deklarierten Wert zurückgesetzt.

| Art                    | Identität                                         | Konfiguration                                                                                                                                                                                                                                                           |
| ---------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project`              | `projectId`                                       | `name`, optional `description` (`null` löscht sie) und `teamIds` (`[]` gibt das Projekt für die ganze Organisation frei). Ein `key` neben `createIfMissing` wählt das Projektkürzel, das danach fest bleibt.                                                                |
| `project-label`        | `projectId` und `name`, unabhängig von der Schreibweise | Sonst nichts: Tale leitet die Farbe eines Labels aus seinem Namen ab. Ein anders geschriebenes Label wird so geschrieben, wie die Deklaration es nennt.                                                                                                                 |
| `project-agent`        | `projectId` und `agentId`                         | `name`, optional `connectors`, `secrets` (Namen von Agent-Secrets), `skills`, `connectorCredentials` (die Zugangsdaten, mit denen er je Git-Connector arbeitet, unter ihrem Namen genau wie gespeichert) und `gitIdentity` (`{name, email}` seiner Commits, `null` für keine). Ein Agent lässt sich nur mit seinem `agent-model` in derselben Deklaration anlegen; seine deklarierten `agent-instructions` und `agent-tools` werden gleich mit angelegt.                   |
| `task`                 | `projectId` und `taskId`                          | `title`, optional `labels`, `assigneeAgentId` (`null` für keinen Agenten) und `priority` (`p0` bis `p3`, `null` für keine). Ein `initialStatus` neben `createIfMissing` wählt `backlog` (Standard) oder `todo`. Die Beschreibung kommt aus `task-instructions`.            |
| `agent-secret`         | `name`                                            | `envName`, die Umgebungsvariable, aus der der Wert gelesen wird.                                                                                                                                                                                                        |
| `connector-credential` | `connector` und `name`, unabhängig von der Schreibweise | `authMethod` (`api-key`, `bearer` oder `basic`) und `fields`, das jedes geheime Feld einem `{ "env": "<Variable>" }` zuordnet: `token`, oder `username` und `password`. Optional `endpoint` und `isDefault`.               |

Der Status einer Aufgabe gehört zu ihrer Arbeit: Eine Deklaration legt nur fest, in welcher Spalte eine von ihr angelegte Aufgabe beginnt, und liest oder verschiebt ihn danach nie. Laufzeit, Modell, Anweisungen und Tools eines Agenten bleiben bei `agent-model`, `agent-instructions` und `agent-tools`, damit kein Feld zwei Arten gehört. Eine Person, der eine Aufgabe zugewiesen ist, behält sie, bis die Deklaration einen Agenten nennt. Eine Aufgabe nennt ihre Labels unabhängig von der Schreibweise und liest sie kleingeschrieben zurück: `Bug` in einem Projekt mit dem Label `bug` ist dasselbe Label; wie ein Label geschrieben wird, bestimmt sein `project-label`. Der `endpoint` von Connector-Zugangsdaten ist der HTTPS-Ursprung eines Connectors, der einen pro Zugangsdaten verlangt. Eine Deklaration enthält keine Einstellungen pro Zugangsdaten eines Connectors. Einen Connector, der solche verlangt, etwa ein IMAP-/SMTP-Postfach oder HTTP, verbindest du deshalb in Tale: Das Planen lehnt neue Zugangsdaten dafür ab.

Der Wert eines Secrets steht nie in der Deklaration, im Plan oder im Beleg. Die CLI liest ihn beim Planen und Anwenden aus einer Umgebungsvariablen, deren Name mit `TALE_CONFIG_SECRET_` beginnt — in einem verwalteten Deployment aus der Umgebung der Plattform selbst — und lehnt das Planen ab, solange die Variable fehlt. Tale gibt nur einen gesalzenen Digest des gespeicherten Werts zurück. Ein in der Umgebung ausgetauschter oder von einer Person in Tale ersetzter Wert erscheint deshalb im Plan als Änderung, während der Hash der Deklaration gleich bleibt; `tale config platform read` zeigt statt des Digests `valueMatches`. Der Digest ist absichtlich langsam zu berechnen, bestätigt den Wert aber trotzdem: Wer ihn hat oder die Hashes, die ein Plan oder Beleg für eine Secret-Ressource festhält, kann Vermutungen offline prüfen. Behandle Pläne und Belege einer Deklaration mit Secrets als vertraulich und gib Secrets lange Zufallswerte. Eine Anmeldung, die das externe System erneuert (OAuth), und eine App-Anmeldung verbindest du in Tale; sie werden nie deklariert. Deklarierte Zugangsdaten behalten die Anmeldemethode, mit der sie angelegt wurden.

Das Anwenden legt zuerst an, worauf andere Ressourcen verweisen: Projekte, Labels, Agent-Secrets, Connector-Zugangsdaten, Agenten und dann Aufgaben, vor Anweisungen, Tools, Modellen, Prüfkontexten, Automatisierungen und zuletzt der Arbeitsverteilung. Innerhalb eines Projekts, Agenten oder einer Aufgabe, die die Deklaration anlegt, wird beim Planen nichts gelesen: Diese Ressourcen stehen im Plan als `create`, und das Anwenden schreibt sie über das, was das Anlegen hinterlassen hat. Geplant wird dort nur, was sich dort schreiben lässt: eine Ressource, die sich selbst anlegt (mit `createIfMissing`, eine Automatisierung, eine Arbeitsverteilung), die Anweisungen des Projekts, Modell, Anweisungen und Tools eines Agenten, den die Deklaration anlegt, sowie Beschreibung und Prüfkontext einer Aufgabe, die sie anlegt. Alles andere dort lehnt das Planen ab, bevor etwas geschrieben wird, etwa ein Label oder einen Agenten ohne `createIfMissing` oder das Modell eines Agenten, den nichts deklariert, und ebenso eine Aufgabe in einem neuen Projekt, die einem Agenten zugewiesen ist, den die Deklaration dort nicht anlegt. Beim Planen fragt die CLI Tale außerdem, ob alle Connector-Zugangsdaten zu ihrem Connector passen (Anmeldemethode und Endpoint), ohne die Werte zu senden, und nennt das abgelehnte Feld. Die Prüfung der Arbeitsverteilung zählt die Agenten, Daueraufgaben und Labels mit, die dieselbe Deklaration anlegt; eine Arbeitsverteilung für ein Projekt, das die Deklaration anlegt, erfordert Inhaber oder Admins der Organisation. Ein Deployment mit `--configuration-only` akzeptiert alle diese Arten, doch das Backend liest den Wert eines Secrets aus seiner Umgebung: Ein neues Secret zu deklarieren oder einen Wert zu rotieren ändert die Laufzeit-Eingaben des Deployments und erfordert ein vollständiges Deployment, das `--configuration-only` ablehnt. Alle anderen Änderungen an diesen Arten gehen mit `--configuration-only`. Diese Deklaration legt zum Beispiel ein Projekt mit einem Agenten auf einer Daueraufgabe an:

```json
{
  "schemaVersion": 1,
  "resources": [
    {
      "kind": "project",
      "createIfMissing": true,
      "key": "FLT",
      "config": {
        "projectId": "6f1c2a14-4d55-4d61-9b2a-7a5c2e0f3b11",
        "name": "Fleet"
      }
    },
    {
      "kind": "agent-secret",
      "createIfMissing": true,
      "config": {
        "name": "GITHUB_TOKEN",
        "envName": "TALE_CONFIG_SECRET_GITHUB"
      }
    },
    {
      "kind": "project-agent",
      "createIfMissing": true,
      "config": {
        "projectId": "6f1c2a14-4d55-4d61-9b2a-7a5c2e0f3b11",
        "agentId": "0c3d5e8a-1b2c-4d3e-8f9a-0b1c2d3e4f50",
        "name": "Manager",
        "secrets": ["GITHUB_TOKEN"]
      }
    },
    {
      "kind": "agent-model",
      "config": {
        "projectId": "6f1c2a14-4d55-4d61-9b2a-7a5c2e0f3b11",
        "agentId": "0c3d5e8a-1b2c-4d3e-8f9a-0b1c2d3e4f50",
        "harness": "codex",
        "model": "example-model",
        "modelProvider": "example"
      }
    },
    {
      "kind": "task",
      "createIfMissing": true,
      "initialStatus": "todo",
      "config": {
        "projectId": "6f1c2a14-4d55-4d61-9b2a-7a5c2e0f3b11",
        "taskId": "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
        "title": "Manage the fleet",
        "assigneeAgentId": "0c3d5e8a-1b2c-4d3e-8f9a-0b1c2d3e4f50"
      }
    }
  ]
}
```


Ersetze Modell und Anbieter durch solche, die deine Organisation bereitstellt, und setze `TALE_CONFIG_SECRET_GITHUB` dort, wo die CLI läuft; ein verwaltetes Deployment deklariert jede solche Variable als verpflichtende `environment`-Referenz, wie die von Anbieter-Zugangsdaten. Gelöscht wird nie etwas: Fehlt eine Ressource in der Deklaration, wird sie nicht mehr verwaltet und bleibt, wie sie ist. Um einen Teil der Gruppe stillzulegen, wendest du zuerst eine Deklaration an, die ihn ausschaltet — etwa `enabled: false` für die Arbeitsverteilung —, entfernst ihn dann aus der Deklaration und löschst in Tale, was du nicht mehr brauchst.

Aufbewahrungs- und DSAR-Richtlinien brauchen ihre eigenen nativen Workflows. Pausiere Uploads, Synchronisation und Crawls, bevor du das Embedding-Modell wechselst. Die CLI prüft die Anzahl der Dokumente und Websites der gesamten Organisation; sie sperrt den Import nicht und migriert keine bestehenden Vektoren. Hat die Organisation Dokumente oder registrierte Websites, braucht ein Modellwechsel eine separate native Indexmigration. Eine Änderung, die nur `minSimilarity`, `maxConcurrentRequests`, `minTokensPerSecond`, `maxTokensPerMinute` oder `maxRequestsPerMinute` betrifft, lässt die vorhandenen Vektoren gültig; für sie entfällt diese Prüfung. Instanz-Einstellungen erfordern zusätzlich die native Freigabeliste für Deployment-Editoren. Bei Boot-Einstellungen meldet der einzelne Konfigurationsaufruf `restartRequired`; Speichern allein aktiviert diese Einstellungen noch nicht. Prüfe die Folgen im Plan vor dem Anwenden.

Verwaltete Deployments nutzen denselben Ablauf über `configuration`. Ergänze die Deployment-Deklaration um dieses Beispiel, wenn ein externer Betreiber den Anbieter bereits bereitstellt. Ersetze den synthetischen Endpunkt und Katalog durch geprüfte Werte und übergib `EXTERNAL_PROVIDER_SECRET` aus deinem Secret Manager:

```json
{
  "environment": {
    "TALE_PROVIDER_KEY_EXTERNAL": {
      "env": "EXTERNAL_PROVIDER_SECRET"
    }
  },
  "configuration": {
    "schemaVersion": 1,
    "resources": [
      {
        "kind": "provider",
        "config": {
          "name": "external-chat",
          "displayName": "External chat",
          "apiFormat": "openai",
          "baseUrl": "https://models.example.invalid/v1",
          "catalog": {
            "source": "models-endpoint"
          },
          "embedding": "unknown",
          "auth": [
            {
              "method": "env"
            }
          ]
        },
        "expectedModels": [
          {
            "id": "Example-chat",
            "provider": "external-chat",
            "tags": ["chat"],
            "supportsTools": true,
            "supportsVision": false,
            "contextWindow": 131072
          }
        ]
      },
      {
        "kind": "provider-credential",
        "config": {
          "providerSlug": "external-chat",
          "authMethod": "env",
          "name": "Managed external provider",
          "envName": "TALE_PROVIDER_KEY_EXTERNAL",
          "modelAllowlist": ["Example-chat"]
        }
      }
    ]
  }
}
```

Für `envName` gelten das native Präfix `TALE_PROVIDER_KEY_` und die Grenze von 40 Zeichen. Jeder Alias braucht eine verpflichtende `environment`-Referenz. Private Endpunkte erfordern zusätzlich eine explizite Referenz `TALE_ALLOW_PRIVATE_PROVIDER_HOSTS` mit dem Wert `1`; native Host-Regeln gelten weiter. `expectedModels` prüft Tales frisch aufgelösten Katalog beim Rücklesen. Das belegt weder Inferenzkapazität und Latenz noch fachliche Ergebnisse.

Die Bildmodellauswahl nutzt `governance` mit `key: "vision_model"` und den nativen Feldern `providerSlug`/`modelId`. Embedding nutzt `knowledge-embedding` mit `providerSlug`, `model`, `dimensions` und `baseUrl`, dazu die optionalen Einstellungen, die die Plattform neben dem Modell in [`embedding.json`](/de/self-hosted/configuration/data-residency#das-embedding-modell-der-organisation) hält: `minSimilarity`, die Kosinus-Untergrenze des Assistenten für dieses Modell, sowie die Servergrenzen `maxConcurrentRequests`, `minTokensPerSecond`, `maxTokensPerMinute` und `maxRequestsPerMinute` ([Anfragen an einen selbst betriebenen Embedding-Server dosieren](/de/self-hosted/configuration/data-residency#kapazitaet-des-embedding-servers)). Für jede gilt die Regel der Plattform selbst: Ein Wert setzt sie, ein weggelassener Schlüssel lässt stehen, was die Datei hält (ein von Hand gesetzter Wert überlebt ein Release, das ihn nicht erwähnt), und `null` löscht sie — `"minSimilarity": null` etwa ist der einzige Weg, eine Untergrenze über die CLI zu entfernen. Wenn du Standardzugangsdaten ersetzt, deklariere auch die bisherigen Umgebungszugangsdaten mit `isDefault: false`; die CLI wendet diese explizite Änderung zuerst an. Schlüsselwerte stehen weder in der Deklaration noch im Beleg.

Ein verwaltetes Deployment kann seine Deklarationsdatei mit `configurationSource` nennen statt mit `configuration` direkt. Diese Datei kann unter `include` weitere Deklarationsdateien relativ zu ihr aufführen; sie werden zu einer Deklaration zusammengeführt, bevor diese geprüft wird. Eine zweimal eingebundene Deklarationsdatei wird abgelehnt, während eine Anweisungs- oder Workflow-Datei, die mehrere Ressourcen nennen, nur einmal gelesen wird. Eine Deklaration enthält über alle ihre Dateien höchstens 512 Ressourcen.

Die native Einrichtung folgt auf die Identitätsprüfung und läuft vor den Konfigurations-Releases. Der Beleg `native.configuration` bindet Deklarations- und Bundle-Hashes, Organisation, Ressourcen-Hashes und native Revisionen. Vor der ersten Änderung entsteht ein ausstehender Beleg. Scheitert eine spätere Ressource, können frühere Änderungen bestehen bleiben. Lies den nativen Zustand und den Beleg, bevor du denselben geprüften Plan erneut ausführst. Natives Compare-and-set schützt jede Ressource vor konkurrierenden Admin-Änderungen; eine ressourcenübergreifende Transaktion gibt es nicht. Bewahre Deployment-Zustand, Snapshots und Belege für die Wiederherstellung auf.

Verwaltete Deployments aktivieren auch eine deklarierte `deployment`-Ressource, bevor sie Bereitschaft melden. Die CLI speichert die ausstehende Aktivierung, wartet bis zu fünf Minuten auf das Ende laufender Sitzungen im geprüften Sandbox-Spawner und startet dann diesen Container neu. Laufen noch Sitzungen, bleibt der Vorgang ausstehend. Der Beleg `configurationActivation` erfasst die eingebundene Konfiguration und den beobachteten Container-Start; Bereitschaft setzt erneute Gesundheitsprüfungen voraus. Bei einer Wiederholung prüft die CLI einen bereits angenommenen Neustart. Eine unveränderte Wiederholung nach erfolgreicher Aktivierung startet den Dienst nicht erneut.

#### Einen ausstehenden Konfigurationsplan ersetzen

Kann ein unterbrochener Plan noch abgeschlossen werden, führe denselben Plan erneut aus. Ein ausdrücklicher Ersatz ist nötig, wenn die deklarierten Einstellungen nicht mehr funktionieren können, etwa weil ein Embedding-Endpunkt nicht mehr verfügbar ist. Bewahre den vorhandenen Beleg auf: Er hält fest, welche Änderungen die Plattform bereits erreicht haben können.

1. Lies den ausstehenden Beleg und vergleiche die deklarierten Ressourcen mit dem aktuellen Zustand der Plattform. Speichere die korrigierten Einstellungen in `replacement-configuration.json`. Ziel und Ressourcenkennungen müssen exakt gleich bleiben; Ressourcen lassen sich dabei weder hinzufügen noch weglassen.
2. Berechne den Hash von `plan` im aufbewahrten Beleg, nicht vom gesamten Beleg oder vom Ersatzplan. Der folgende Befehl benötigt Bun. Er verwendet kanonisches JSON: rekursiv sortierte Objektschlüssel, unveränderte Array-Reihenfolge und keine Leerzeichen.

```bash
PENDING_PLAN_SHA=$(bun -e '
  const receipt = await Bun.file(process.argv[1]).json();
  if (receipt.phase !== "pending") throw new Error("Receipt is not pending");
  function canonical(value) {
    if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
    if (value !== null && typeof value === "object") {
      return "{" + Object.keys(value).sort().map(key =>
        JSON.stringify(key) + ":" + canonical(value[key])
      ).join(",") + "}";
    }
    return JSON.stringify(value);
  }
  console.log(new Bun.CryptoHasher("sha256")
    .update(canonical(receipt.plan)).digest("hex"));
' configuration-receipt.json)
```

3. Erstelle aus der Ersatzdeklaration einen neuen Plan und prüfe ihn vor dem Anwenden:

```bash
tale --json config plan --file replacement-configuration.json \
  --url "$TALE_URL" --org "$TALE_ORG_ID" --output replacement-plan.json
```

Wende den geprüften Plan mit dem bisherigen Belegpfad und dem Hash des aufbewahrten Plans an:

```bash
tale --json --yes config apply --file replacement-configuration.json \
  --url "$TALE_URL" --org "$TALE_ORG_ID" \
  --plan replacement-plan.json --receipt configuration-receipt.json \
  --supersedes-pending-plan "$PENDING_PLAN_SHA"
tale --json config read --file replacement-configuration.json \
  --url "$TALE_URL" --org "$TALE_ORG_ID"
```

Jede Ressource muss weiterhin dem ursprünglichen Zustand, der beabsichtigten Änderung oder dem verifizierten Ergebnis des ausstehenden Plans entsprechen. Eine unabhängige Änderung auf der Plattform blockiert den Ersatz vor dem ersten Schreibzugriff. Kläre die Abweichung mit dem zuständigen Administrator; entferne den Beleg nicht, um die Prüfung zu umgehen.

Unter `superseded` bewahrt der Beleg den früheren Plan samt verifizierten Ressourcen auf, auch bei Unterbrechung und Wiederholung. Prüfe, ob der Beleg `phase: "ready"` erreicht und `config read` übereinstimmende Ressourcen meldet. Lass den einmaligen Auswahlparameter bei späteren Vorgängen weg.

Bei einem verwalteten Deployment setzt du `supersedesPendingConfigurationPlan` in der Deployment-Spezifikation auf denselben Hash des aufbewahrten Plans und korrigierst `configuration`. Bereite anschließend ein neues Bundle vor und prüfe es. Ersetzt dieses Bundle auch einen ausstehenden Rollout, gib dessen Hash zusätzlich über `supersedesPendingBundle` an. Dieser Bundle-Parameter allein erlaubt keinen Ersatz des nativen Konfigurationsplans. Entferne beide Wiederherstellungsparameter aus späteren Spezifikationen, sobald der Vorgang bereit ist.

Der öffentliche Nachweis `native.configuration` enthält pro Ressource den beabsichtigten Hash als `configurationSha256` und den Hash des zurückgelesenen Zustands als `observedConfigurationSha256`. Beide können voneinander abweichen, wenn eine Einstellung einen vorhandenen Wert erhält, etwa bei einer ausgelassenen Ähnlichkeitsschwelle oder Servergrenze für Embeddings. Der private Beleg bewahrt den exakt beobachteten Zustand für die Wiederherstellung auf.

### Betrieb

`tale status` — den aktuellen Deployment-Status anzeigen. Keine Argumente.

`tale deploy smoke --url <url>` — prüft ein laufendes Deployment über seine öffentliche URL, so wie ein Browser es erreicht. Ohne `--full` sendet der Befehl keine Zugangsdaten und schreibt nichts, du kannst ihn also gegen jedes Deployment laufen lassen, auch gegen die Produktion. Er prüft `/api/health` (mit `--expected-version <version>` auch die Version), die Bereitschaft der API, die App-Shell und ihr Skript, eine anonyme Sitzungsabfrage und ob `/events` und `/api/app` Besucher ohne Sitzung abweisen. Unverschlüsseltes `http://` ist nur für `localhost` erlaubt; bei einer eigenen Zertifizierungsstelle setzt du `NODE_EXTRA_CA_CERTS` auf deren Stammzertifikat.

- `--full` — meldet sich zusätzlich mit einem eigens dafür angelegten Konto an und durchläuft einen Nutzerablauf: Er öffnet den Live-Update-Stream der Organisation, erstellt eine Aufgabe, wartet auf deren Live-Update, liest sie zurück und löscht sie (ein Konto, das keine Aufgaben löschen darf, archiviert sie stattdessen). Hinterlege das Konto in `TALE_SMOKE_EMAIL` und `TALE_SMOKE_PASSWORD`; es darf keinen zweiten Faktor verlangen. Sieht das Konto kein Projekt, legt der erste Lauf eines namens „Tale deployment smoke“ an, das spätere Läufe wiederverwenden.
- `--chat` — führt mit `--full` zusätzlich eine Chat-Runde mit dem ersten Modell aus, das dem Konto zur Verfügung steht. Die Runde verbraucht Modell-Tokens; die Unterhaltung landet danach im Papierkorb, eine noch laufende Runde wird vorher gestoppt.
- `--organization <id-or-slug>`, `--project <id>` — wo der Ablauf läuft; standardmäßig in der ersten Organisation und dem ersten Projekt des Kontos.
- `--timeout <seconds>` — Obergrenze für jede Anfrage und jede Wartezeit (Standard `15`); `--turn-timeout <seconds>` begrenzt die Chat-Runde (Standard `120`).

Mit `--json` führt der Bericht jede Prüfung mit Status (`pass`, `fail` oder `skip`), Dauer und Grund auf. Exit-Code `0` heißt, dass alle Prüfungen bestanden wurden, `5`, dass mindestens eine fehlgeschlagen ist, und `2`, dass eine Option ungültig ist. Der vollständige Ablauf entfernt seine Aufgabe (gelöscht oder archiviert) und meldet sich ab, auch wenn eine Prüfung fehlschlägt.

`tale logs <service>` — Logs eines Dienstes streamen (`service` ist einer der laufenden Dienste; auf einem reinen Dev-Stack ohne Deployment fällt der Befehl auf den Dev-Container zurück).

- `-f, --follow` — der Log-Ausgabe folgen, während sie geschrieben wird.
- `-n, --tail <lines>` — nur die letzten N Zeilen anzeigen.
- `--since <duration>` — Logs seit einer relativen Zeit anzeigen (z. B. `1h`, `30m`).
- `-c, --color <color>` — eine bestimmte Deployment-Farbe ansprechen (`blue` oder `green`).
- `--raw` — die rohe, ungefilterte Log-Ausgabe streamen (keine Klassifizierung).
- `--consume` — auf Incus einen laufenden Dienst lesen. Incus gibt jede Zeile der Konsole nur einmal heraus: Das Lesen nimmt die angezeigten Zeilen weg, sodass ein späteres Lesen und die Konsole, die Incus nach dem Stopp des Dienstes behält, sie nicht mehr enthalten. Ohne die Option liest `tale logs` auf Incus nur einen gestoppten Dienst, und `--follow` braucht sie. `--since` wird auf Incus abgelehnt, weil die Konsole keine Zeiten speichert. Docker ignoriert die Option.

`tale backup` — unterstützte, vorhandene Projekt-Volumes sichern. Keine Argumente. Externe Datenbanken und Buckets brauchen eigene Backups; siehe [Sicherungsumfang](/de/self-hosted/operate/backups-and-restore).

- `--archive` — unter Incus zusätzlich ein `tar.gz`-Archiv jedes Volumes nach `backups` schreiben, damit der Snapshot seinen Storage-Pool überdauert. Docker schreibt die Archive immer.

`tale backup export <snapshot-id>` — einen Snapshot als eine einzige Datei schreiben, mit seinem Manifest und dem `tar.gz`-Archiv jedes Volumes, auf beiden Laufzeiten; unter Incus schreibt es zuerst die Archive, die einem nativen Snapshot fehlen. Es überschreibt nie eine Datei. Siehe [Einen Snapshot auf einen anderen Host oder eine andere Laufzeit bringen](/de/self-hosted/operate/backups-and-restore#export-import).

- `--to <datei>` — wohin es schreibt. Standard: `tale-snapshot-<snapshot-id>.tar` im aktuellen Verzeichnis.

`tale backup import <datei>` — eine Datei, die `tale backup export` geschrieben hat, in das Volume `backups` einlesen und jedes Archiv beim Eintreffen per SHA-256 prüfen, sodass `tale restore` den Snapshot auflistet. Eine Snapshot-ID, die der Workspace schon hat, lehnt es ab. Unter Incus rollst du den Workspace vorher einmal aus, damit sein Volume `backups` existiert.

`tale backup prune` — unter Incus die Volumes auflisten, die Wiederherstellungen beiseitegestellt haben (`<volume>.pre-restore-<zeitstempel>`), und nach Rückfrage die löschen, auf denen kein aufgelisteter Snapshot mehr liegt.

- `--dry-run` — sie nur auflisten.
- `-y, --yes` — die Rückfrage überspringen.

`tale restore [snapshot-id]` — einen Snapshot wiederherstellen; ohne ID werden die verfügbaren Snapshots aufgelistet.

- `--stop` — vor dem Wiederherstellen die Projekt-Container stoppen, die laufen, gerade neu gestartet werden oder pausiert sind. Ohne die Option verweigert die CLI die Wiederherstellung und nennt diese Container.
- `-y, --yes` — die Bestätigungsabfrage überspringen.
- `--resume` — unter Incus die Wiederherstellung abschließen, die ein unterbrochener Lauf offen gelassen hat.
- `--abort` — unter Incus die offene Wiederherstellung rückgängig machen und jedes Volume wieder so herstellen, wie es war.

`tale rollback` — auf die vorherige Patch-Version zurückrollen (nur Patch-Ebene). Fragt vorher nach Bestätigung.

- `-y, --yes` — die Bestätigungsabfrage überspringen (im nicht-interaktiven Betrieb erforderlich).

`tale stop` — die ganze Umgebung geordnet stoppen, in drei Schritten: der Edge, die Verkehrsweiche und beide Farben; dann die Sandbox-Dienste; dann die Datenbank, der Objektspeicher und die Resolver. Jeder Dienst stoppt innerhalb seiner eigenen Frist (Docker: `docker stop -t <Sekunden>`). Auf einem Host, der neben Tale weitere Projekte betreibt, führe es aus, bevor der Host herunterfährt.

- `--dry-run` — die Reihenfolge ausgeben und nichts stoppen.

`tale start` — die gestoppte Umgebung in umgekehrter Reihenfolge wieder starten, jeder Schritt gesund vor dem nächsten. Auf Incus startet es auch einen Dienst neu, den `tale status` als `stopped after repeated crashes` meldet (darunter zeigt der Status die letzten Konsolenzeilen, die Incus behalten hat).

- `--dry-run` — die Reihenfolge ausgeben und nichts starten.

### Wartung

`tale update` — eine Workspace-Instanz auf eine neue Version bringen: CLI-Binary aktualisieren und Projektdateien synchronisieren, danach `tale deploy` ausführen. Workspace-Befehle gleichen sich an diese Version an. Verwaltete Bundles und Konfigurations-Releases behalten ihre separat festgelegte CLI-Revision.

- `-v, --version <version>` — auf genau diese Version aktualisieren (z. B. `0.9.0`) statt der neuesten; erlaubt Downgrades.
- `-f, --force` — Re-Sync erzwingen und lokal geänderte Projektdateien überschreiben.
- `--dry-run` — anzeigen, was sich ändern würde, ohne etwas zu ändern.

`tale migrate` — die mitgelieferten Konfigurationsstandards für jede Organisation auf dem laufenden Deployment neu provisionieren, ein idempotenter Schritt, den ein Deploy nicht ausführt: Er ergänzt die mitgelieferten Konfigurationsdateien, die einer Organisation fehlen, und legt in einer Organisation ohne Projekt das Einstiegsprojekt mit seinen Beispielaufgaben an. Er fügt keine Automatisierung hinzu und ändert keine, die eine Organisation schon hat: Eine neue Automatisierung kommt erst in eine Organisation, wenn jemand sie aus dem [Vorlagenkatalog](/de/platform/automations/templates) in der App hinzufügt. Schema-Migrationen sind kein Command: Das Backend wendet sie beim Start an, ein deployter Container ist also immer auf seinem eigenen Schema.

- `--dry-run` — zeigen, was laufen würde, ohne es auszuführen.

`tale cleanup` — inaktive (nicht-aktuelle) Container entfernen. Keine Argumente.

`tale reset` — alle Blue-Green-Container entfernen.

- `-f, --force` — die Bestätigungsabfrage überspringen.
- `-a, --all` — auch die zustandsbehafteten Infrastruktur-Container entfernen und die Daten-Volumes des Projekts löschen: die Datenbank, die Konfiguration der Organisationen, die hochgeladenen Dateien, die Proxy-Zertifikate und den Speicher des Modell-Gateways. Das lässt sich nicht rückgängig machen. Das Volume `backups` des Projekts mit den Snapshots, die `tale restore` auflistet, bleibt erhalten; lösch es mit `docker volume rm <project-id>_backups`, sobald du sie nicht mehr brauchst.
- `--discard-snapshots` — unter Incus, mit `--all`: die Daten-Volumes auch dann löschen, wenn sich der neueste Snapshot vorher nicht nach `backups` archivieren lässt; ihre nativen Snapshots gehen verloren. Siehe [Wissen, was ein Reset behält](/de/self-hosted/operate/backups-and-restore#reset).
- `--dry-run` — den Reset vorab anzeigen, ohne Änderungen.

`tale uninstall` — das `tale`-CLI-Binary von diesem System entfernen. Fragt nach, bevor etwas gelöscht wird, und _bietet an_, zusätzlich das [Sandbox-Gerät](#sandbox-device) dieses Rechners zu trennen, das vom eingestellten `tale daemon` hinterlassene `~/.tale-daemon` zu entfernen und die Docker-Ressourcen und Dateien eines Projekts abzubauen. Ohne `--purge` bleiben ein Projekt und seine Container unangetastet — führ darin `tale reset --all` aus, um sie zu entfernen. Lässt sich das Sandbox-Gerät nicht stoppen, wird nichts deinstalliert.

- `-f, --force` — die Bestätigungsabfrage überspringen (entfernt nur das Binary; die optionalen Aufräumschritte brauchen weiterhin `--purge`).
- `--purge` — zusätzlich das Sandbox-Gerät trennen und seine Arbeitsbereiche löschen, `~/.tale-daemon` entfernen und, für ein vom aktuellen Verzeichnis aus gefundenes Projekt, dessen Docker-Ressourcen wie `tale reset --all` abbauen, wobei sein Volume `backups` erhalten bleibt, und seine Dateien löschen. Nicht umkehrbar.
- `--discard-snapshots` — unter Incus, mit `--purge`: das Projekt auch dann abbauen, wenn sich sein neuester Snapshot vorher nicht nach `backups` archivieren lässt; seine nativen Snapshots gehen verloren.
- `--dry-run` — anzeigen, was entfernt würde, ohne etwas zu entfernen.

`tale config show` — das aufgelöste lokale Projektverzeichnis und die CLI-Version ausgeben. Außerhalb eines Projekts meldet der Befehl, dass er keines gefunden hat, und endet ohne Fehler.

### Konfigurations-Releases

Diese Befehle nutzen die gewählte CLI-Revision ohne Instanzangleichung oder Docker-Operationen. [Client-Konfigurationen veröffentlichen](/de/self-hosted/configuration/config-releases) beschreibt Deskriptoren, Quell-Commits, Zugangsdaten und Wiederherstellung. Standardmäßig kennzeichnet der vollständige Quell-SHA das Release: Manifest-Schema 4/Compiler 3 mit `releaseRef === sourceCommit`. Native ganzzahlige Automatisierungsversionen bleiben davon getrennt.

`build`, `verify` und `stage` verlangen `--repo <directory>`, `--descriptor <path>` und `--automation <name>`. Der Deskriptorpfad ist repositoryrelativ. Ein Prüfmanifest darf absolut oder repositoryrelativ angegeben werden.

| Befehl               | Pflichtoptionen                              | Optionale Angaben                                                                                                            |
| -------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `tale config build`  | `--source-commit <sha>`                      | `--skill-owner <user-id>` (bei eigenen Skills erforderlich), `--output <directory>`, kompatibel `--config-version <version>` |
| `tale config verify` | `--manifest <path>`                          | `--rebuild` für exakte Offline-Rekonstruktion                                                                                |
| `tale config stage`  | `--config-ref <sha>`, `--output <directory>` | `--skill-owner <user-id>`, `--client <name>`, `--deployment-ref <sha>`                                                       |

Die Quellvorbereitung verlangt Checkout-`HEAD` auf diesem vollständigen Commit und ein Ausgabeziel außerhalb des Checkouts. Sie baut committete Inhalte ohne zusätzlichen Katalog-Commit. Explizites `stage --config-version` wählt stattdessen den kompatiblen Katalogweg und verlangt `--catalogue-commit`, `--catalogue-repository`, `--client` und `--ops-commit`. Kombiniere `--config-ref` und `--config-version` nicht.

Native Befehle verlangen `--stage <directory>`, `--url <origin>`, `--org <id>` und `--project <id>`. Außer lokalem HTTP ist HTTPS Pflicht. Nutze `--origin <origin>` für die kanonische Browser-Origin hinter einem Proxy. Beide lesen `TALE_CONFIG_COOKIE` ausschließlich aus der Umgebung.

| Befehl                      | Pflichtoptionen                | Optionale Angaben                                                   |
| --------------------------- | ------------------------------ | ------------------------------------------------------------------- |
| `tale config deploy`        | `--receipt <path>`             | Globales `--yes` für ein autorisiertes unbeaufsichtigtes Deployment |
| `tale config verify-native` | Keine weiteren Pflichtoptionen | `--native-version <number>`, `--allow-retained`                     |

Beide nativen Befehle nehmen exakte Erwartungen über `--config-ref`, `--source-repository`, `--artifact-sha256`, `--deployment-ref`, `--client` und `--automation` entgegen. Historische Katalog-Flags bleiben kompatibel. `verify-native` liest nur; `--allow-retained` prüft eine explizit gewählte aufbewahrte Version, ohne sie als bereitgestellt auszuweisen. Ohne `--native-version` wählt die Prüfung die zuletzt gespeicherte Version. Die native API zeigt den Aufgabenvertrag nur für die bereitgestellte Version; eine Prüfung aufbewahrter Versionen kann dieses Feld nicht bestätigen.

Konfigurationsbefehle haben kein `--dry-run`: Nutze `stage`, `verify --rebuild` und `verify-native`. Erfolgs-JSON hat die Form `{ok:true,command:"config <verb>",data}`. Build- und Prüfdaten enthalten `automationName`, `releaseRef`, `sourceCommit`, `artifactSha256`, `artifactPath` und `verified`; kompatible Ausgaben verwenden `configVersion` statt `releaseRef`. SHA-Transferbelege und native Belege nutzen Schema 2. Ein Deployment-Ergebnis enthält `automationVersion` und `unchanged`; das explizite Feld `verified` gehört zur Prüfausgabe.

### Sandbox-Gerät {#sandbox-device}

Diese Befehle führen die Sandboxes deiner Tale-Organisation auf dem Rechner aus, auf dem du sie aufrufst. [Sandboxes auf eigenen Geräten ausführen](/de/platform/admin/sandbox-devices) beschreibt, wie du ein Gerät unter **Einstellungen > Sandboxes** hinzufügst und dort den Befehl `connect` erhältst. Das Gerät speichert seine Konfiguration und Arbeitsbereiche in `~/.tale/sandbox`; `TALE_SANDBOX_HOME` verlegt sie. Ein isoliertes Raw-Gerät speichert sie in `/var/lib/tale-sandbox` (macOS: `/usr/local/var/tale-sandbox`) oder in dem Verzeichnis, mit dem es verbunden wurde.

`tale sandbox connect <site> --token <token>` — diesen Rechner mit der Organisation verbinden, die das Token ausgestellt hat: prüft Docker (und bietet an, es zu installieren), registriert den Rechner und startet die Container des Geräts mit dem Release des Servers. `site` ist deine Tale-Website, etwa `https://your-org.tale.dev`. Das Token (`tsdj_…`) funktioniert einmal, innerhalb einer Stunde. Nur Linux und macOS. Für ein Docker-Gerät verweigern `connect` und `update` in einem Workspace, der die Incus-Laufzeit deklariert, bevor das Token verwendet wird.

- `--name <name>` — der Name, den Tale für das Gerät anzeigt (Standard: der Hostname des Rechners). Andere Zeichen als `A`–`Z`, `a`–`z`, Ziffern, `.`, `-` und `_` werden zu Bindestrichen.
- `--max-sessions <n>` — wie viele Sandboxes hier gleichzeitig laufen, von 1 bis 256 (Standard: eine pro zwei CPUs und pro 4 GiB Arbeitsspeicher, die Docker nutzen kann, höchstens 16).
- `--no-auto-update` — dem Release des Servers nicht automatisch folgen; führ stattdessen nach jedem Tale-Update `tale sandbox update` aus.
- `--docker-socket <path>` — der Docker-Socket, den die Container des Geräts verwenden, für Rootless Docker (Standard: `/var/run/docker.sock`).
- `--token-file <path>` — das Token aus einer Datei oder aus `TALE_SANDBOX_JOIN_TOKEN` lesen statt von der Befehlszeile.

Mit `--runtime raw` führt das Gerät seine Sandboxes [direkt auf diesem Rechner](/de/platform/admin/sandbox-devices#raw-devices) aus, ohne Docker. Bevor es das Token einlöst, prüft es, ob der Dienstmanager des Rechners das Gerät am Laufen halten kann, und nennt die Agenten-Laufzeiten, die seine Sandboxes finden. Dafür gelten diese Optionen:

- `--runtime <runtime>` — `docker` (Standard) oder `raw`.
- `--isolation <isolation>` — `isolated` führt jede Sandbox mit einem eigenen Benutzerkonto aus und braucht Root-Rechte (Standard unter `sudo`); `shared` führt alle Sandboxes mit deinem Konto aus (sonst der Standard).
- `--install <harness>` — zuerst eine Agenten-Laufzeit für die Sandboxes installieren, in der Version, die dieses Tale-Release verwendet (`claude-code`). Für weitere wiederholen.
- `--path <dir>` — ein Verzeichnis mit installierten Agenten-Laufzeiten, das vor denen des Systems durchsucht wird (für weitere wiederholen). Standard: `/opt/tale-agents/bin` für ein isoliertes Gerät; für ein geteiltes die Verzeichnisse aus dem `PATH` deiner Login-Shell.
- `--root <dir>` — das Verzeichnis des Geräts (Standard: `/var/lib/tale-sandbox`, unter macOS `/usr/local/var/tale-sandbox`, wenn isoliert; `~/.tale/sandbox`, wenn geteilt).
- `--slot <account>` — isoliert: ein bestehendes Benutzerkonto, mit dem Sandboxes laufen (für weitere wiederholen). Ohne die Option legt `connect` ein Konto pro Sandbox an.
- `--binary <path>` — das `tale`-Programm, von dem aus das Gerät läuft (Standard: eine Kopie dieses Programms im Verzeichnis des Geräts).
- `--no-service` — keinen Dienst einrichten: führ `tale sandbox device run --config <dir>/device.json` mit deinem eigenen Dienstmanager aus.

`tale sandbox install <harness>` — eine Agenten-Laufzeit für die Sandboxes eines Raw-Geräts installieren, in der Version, die dieses Tale-Release verwendet, und das Gerät sie sofort melden lassen. Nur `claude-code`. Auf einem isolierten Gerät mit `sudo` ausführen.

`tale sandbox login <harness>`, `tale sandbox logout <harness>`, `tale sandbox logins` — die Anmeldung einer Agenten-Laufzeit auf diesem Gerät hinterlegen, entfernen oder auflisten, damit die Läufe der Organisation hier [das Abonnement dieses Rechners](/de/platform/admin/sandbox-devices#sign-ins) nutzen. Nur `claude-code`. `login` liest das Token aus `--token-file`, von der Standardeingabe oder an einer verdeckten Eingabeaufforderung.

`tale sandbox status` — Verbindung, Organisation, Release und Container des Geräts anzeigen, dazu die gerade laufenden Sandboxes. Keine Argumente.

`tale sandbox update` — das Gerät sofort auf das Release des Servers bringen und die aktuellen Adressen des Servers für seine Sandboxes übernehmen (nötig, nachdem sich die Adresse des Backends oder des Modell-Gateways geändert hat). Keine Argumente.

`tale sandbox logs` — das Log des Geräts anzeigen.

- `-f, --follow` — neue Zeilen fortlaufend ausgeben.
- `--tail <lines>` — wie viele Zeilen zuerst angezeigt werden (Standard: `200`).

`tale sandbox disconnect` — das Gerät aus seiner Organisation entfernen, seine Sandboxes stoppen und ihre Arbeitsbereiche von diesem Rechner löschen. Fragt vorher nach und ändert nichts, solange Docker nicht läuft. Bei einem Raw-Gerät ändert der Befehl außerdem nur etwas, wenn er als root läuft (isoliert) oder mit dem Konto, das das Gerät verbunden hat (geteilt, ohne `sudo`), und wenn der Dienstmanager dieses Kontos antwortet. Bei einem Raw-Gerät verschwinden auch der Dienst, die Benutzerkonten und die Agenten-Laufzeiten, die `connect` eingerichtet hat; andere Dateien in einem mit `--root` angegebenen Verzeichnis bleiben erhalten. Ist der Server nicht erreichbar, wird der Rechner trotzdem aufgeräumt, und ein Admin entfernt das Gerät unter **Einstellungen > Sandboxes**.

- `--keep-data` — die Arbeitsbereiche auf diesem Rechner behalten. Die Anmeldungen des Geräts und alles andere, was es gespeichert hat, werden in jedem Fall entfernt.
- `-f, --force` — die Bestätigungsabfrage überspringen.

### Erweitert

`tale auth hash-password` — den Better-Auth-Hash eines Passworts ausgeben, für einen [Break-Glass-Administrator](#managed-break-glass).

Der Befehl liest das Passwort von stdin oder im interaktiven Terminal aus einer verdeckten Eingabe mit Bestätigung. Er lehnt ein Passwort ab, das die Standard-Passwortrichtlinie der Plattform verletzt, und gibt nur den Hash aus.

`tale auth reset-owner` — die Zugangsdaten des Inhaber-Kontos zurücksetzen.

Führe den Befehl bei einer manuellen Wiederherstellung ohne Flags im interaktiven Terminal aus. So gibst du das Passwort verdeckt ein, ohne es in Shell-Verlauf oder Argumenten abzulegen. Die Rücksetzung macht bestehende Sitzungen ungültig.

- `-e, --email <email>` — eine neue E-Mail-Adresse für das Inhaber-Konto setzen.
- `-p, --password <password>` — ein neues Passwort für das Inhaber-Konto setzen.

`tale runtime migrate` — das Docker-Deployment eines Workspace auf die Incus-Laufzeit umziehen, die `runtime.next` festlegt (experimentell). Zuerst prüft der Befehl den Knoten wie `tale incus check` mit seinen Weiterleitungsproben und bricht auf einem Host ab, auf dem die Firewall von Docker den Verkehr der Incus-Bridges verwirft; er nennt dann die Abhilfen. Die CLI muss die Version ausrollen, die Docker betreibt. Danach leert er Backend und Sandbox, stoppt jeden Docker-Container (auch den Proxy), archiviert die Docker-Volumes, exportiert und importiert den Snapshot (jedes Archiv per sha256 geprüft), stellt ihn in frische Incus-Volumes wieder her, rollt dieselbe Version auf Incus aus, führt die öffentlichen Smoke-Prüfungen (`tale deploy smoke`) aus und setzt `runtime.engine` auf `incus`. Die Ausfallzeit reicht vom Stopp bis zum Deployment auf Incus. Jeder Schritt wird in `.tale/migration.json` festgehalten: Ein unterbrochener Lauf macht beim nächsten Aufruf dort weiter, wo er stehen blieb. Solange ein laufender Docker-Container Port 80 oder 443 veröffentlicht, startet er die Incus-Edge nicht. Ein gestoppter Docker-Container bleibt auch nach einem Neustart von Docker oder des Hosts gestoppt.

- `--to incus` — umziehen oder einen unterbrochenen Umzug fortsetzen.
- `--to docker` — zurückrollen: die Incus-Instanzen löschen (ihre Volumes bleiben), `runtime.engine` wieder auf `docker` setzen und den gestoppten Docker-Stack auf seinen bisherigen Daten starten. Was sich seit dem Umzug auf Incus geändert hat, kommt nicht mit zurück.
- `--finish` — nach einem abgeschlossenen Umzug den gestoppten Docker-Stack entfernen: seine Container und Daten-Volumes (`<id>_backups` bleibt). Der Befehl fragt vorher; ein Zurückrollen ist danach nicht mehr möglich.
- `--smoke-url <url>` — wo die Smoke-Prüfungen die neue Edge erreichen. Standard: `SITE_URL`. Eine Site unter einem Loopback-Namen (`http://localhost`) wird an der eigenen Adresse der Incus-Edge geprüft, weil die Proxy-Geräte keinen Loopback-Verkehr annehmen. Auf einem anderen Host, bevor DNS umgestellt ist, eine Adresse, die die Edge des neuen Hosts erreicht.
- `-y, --yes` — mit `--finish` ohne Rückfrage entfernen.

## Fehlersuche

- **`tale deploy` trifft die falsche Maschine.** Die CLI nutzt den Docker-Kontext / `DOCKER_HOST` deiner Shell. Wechsle mit `docker context use …` (oder setz `DOCKER_HOST`), sodass er auf den gewünschten Host zeigt, und lauf erneut.
- **`tale deploy` nutzt den falschen Host-Alias.** Der Host, auf dem der Proxy antwortet, kommt aus `HOST` im `.env` des Projekts, nicht aus einem separaten CLI-Speicher. Ändere `HOST` und `SITE_URL` in `.env`, um ihn zu wechseln, oder übergib `--host`, um für einen Lauf einen anderen Host bereitzustellen; ein laufender Proxy übernimmt einen neuen Host erst, wenn er neu erstellt wird (`--stop`).
- **Installer scheitert auf macOS, weil das Binary nicht ausführbar ist.** Verweigert das frisch installierte Binary den Start (z. B. weil Gatekeeper es beendet), bricht der Installer mit Hinweisen zur Behebung ab, statt Erfolg zu melden — folg ihnen und lauf den Installer erneut.
- **`tale` nach der Installation auf Linux nicht gefunden.** Der Installer legt das Binary in `/usr/local/bin` ab; verifizier, dass das Verzeichnis im `PATH` des Users ist (`echo $PATH`).

Für den laufenden Betrieb helfen [Upgrades](/de/self-hosted/operate/upgrades), [Backups und Wiederherstellung](/de/self-hosted/operate/backups-and-restore) und [Container-Architektur](/de/self-hosted/operate/container-architecture).
