---
title: Sandboxes auf eigenen Geräten ausführen
description: Verbinde einen Linux- oder macOS-Rechner, damit die Sandboxes deiner Agenten und Automatisierungen darauf laufen, in Docker oder direkt auf dem Rechner.
---

Ein Gerät ist ein Rechner, den du mit deiner Organisation verbindest, damit ihre Sandboxes dort laufen statt auf dem Tale-Server: eine freie Workstation, ein Build-Server oder ein Mac, der Kapazität übrig hat. Inhaber und Admins fügen Geräte unter **Einstellungen > Sandboxes** hinzu und entfernen sie. Entwickler sehen die Liste.

## Prüfen, was der Rechner braucht

- Linux auf x86_64 oder arm64 oder macOS auf Apple Silicon oder Intel.
- Docker, außer das Gerät führt seine Sandboxes [direkt auf dem Rechner](#raw-devices) aus: Docker Engine 24.0 oder neuer unter Linux, unter macOS Docker Desktop, OrbStack oder Colima. Fehlt Docker, bietet die Tale CLI an, es zu installieren. Die Schichten der Tale-Images sind mit zstd komprimiert, und ältere Engines können sie nicht laden. Deshalb brechen `tale sandbox connect` und `tale sandbox update` bei einer älteren Engine ab, bevor sie den Verbindungsbefehl einlösen oder etwas herunterladen.
- Ausgehendes HTTPS zu deiner Tale-Seite. Das Gerät baut die Verbindung zu Tale selbst auf; nichts muss den Rechner von außen erreichen, deshalb funktioniert es auch hinter einem Router oder einer Firewall.
- Speicherplatz für die Sandbox-Images, einige Gigabyte, und für die Arbeitsbereiche, die es aufnehmen wird.

Standardmäßig führt ein Gerät je zwei CPUs und je 4 GiB Arbeitsspeicher, die Docker nutzen kann, eine Sandbox aus, höchstens 16 gleichzeitig, denn jede Agenten-Sandbox erhält 2 CPUs und 4 GiB. Beim Verbinden kannst du eine andere Zahl wählen.

Diese Zahl ist eine Obergrenze. Vor dem Start prüft das Gerät zusätzlich den verfügbaren Arbeitsspeicher des Hosts und den freien Speicherplatz für Arbeitsbereiche. Ein freier Platz allein reicht deshalb nicht immer für eine weitere Sandbox.

<Warning>

Ein Gerät erledigt die Arbeit deiner Organisation. Die Arbeitsbereiche der Agenten, die Dateien, die sie verarbeiten, und die kurzlebigen Zugangsdaten einer Aufgabe laufen über diesen Rechner, und wer darauf Administratorrechte hat, kann sie lesen. Verbinde nur Rechner, die du kontrollierst und denen du so vertraust wie dem Tale-Server. Umgekehrt bestimmt die Tale-Seite, was auf dem Gerät läuft, auch die Updates, die es selbst installiert: Verbinde einen Rechner nur mit einer Tale-Seite, der du ihn anvertraust.

</Warning>

## Ein Gerät hinzufügen

<Steps>

<Step title="Befehl kopieren">

Öffne **Einstellungen > Sandboxes** und wähle im Bereich **Geräte** die Schaltfläche **Gerät hinzufügen**. Wähle unter **Installieren und verbinden** die Schaltfläche **Befehl kopieren**.

Der Befehl funktioniert einmal und nur innerhalb einer Stunde. Er enthält ein Einmal-Token, das der Rechner gegen eigene Zugangsdaten eintauscht.

<Frame caption="Gerät hinzufügen: der Befehl zum Installieren und Verbinden und der kürzere für einen Rechner, auf dem die CLI schon installiert ist. Das Token im Bild ist ein Platzhalter.">

![Der Dialog Gerät hinzufügen mit dem Befehl unter Installieren und verbinden, der die Tale CLI installiert und tale sandbox connect mit der Adresse der Bereitstellung und einem Einmal-Token ausführt, der Schaltfläche Befehl kopieren, den Voraussetzungen, dem Hinweis, dass der Befehl einmal innerhalb einer Stunde funktioniert, dem kürzeren Befehl für einen Rechner mit installierter CLI und dem Status, der auf die Verbindung des Geräts wartet.](/images/platform/sandbox-add-device.webp)

</Frame>

</Step>

<Step title="Auf dem Rechner ausführen">

Füge den Befehl in ein Terminal auf dem Rechner ein und führe ihn aus. Er installiert die Tale CLI und verbindet den Rechner:

```text
Connecting this machine to https://your-org.tale.dev as "studio-mac"…
Starting the sandbox device (Tale 0.5.60). The first start downloads the sandbox images, which can take a few minutes…
```

Ist die Tale CLI auf dem Rechner schon installiert, führe den kürzeren Befehl unter **Tale CLI schon installiert? Führe stattdessen das aus** aus.

</Step>

<Step title="Prüfen, ob es online ist">

Sobald der Rechner Tale erreicht, zeigt der Dialog **studio-mac ist verbunden.**, und das Gerät erscheint in der Liste **Geräte** als **Online**. Wähle **Fertig**.

</Step>

</Steps>

Das Gerät läuft nach einem Neustart des Rechners weiter, sofern Docker mitstartet. Wird Tale aktualisiert, bringt sich das Gerät selbst auf dasselbe Release.

## Sandboxes direkt auf dem Rechner ausführen {#raw-devices}

Ein Gerät führt seine Sandboxes standardmäßig in Docker-Containern aus. Ein **Raw**-Gerät führt sie dagegen direkt auf dem Rechner aus, ohne Container und ohne virtuelle Maschine. Jede Sandbox läuft als gewöhnliche Prozesse auf dem Rechner, und die Agenten-Laufzeiten, etwa Claude Code und Codex, sind auf dem Rechner selbst installiert. Wähle Raw für einen Rechner, der Sandboxes ohne Docker ausführen soll. Docker-Geräte funktionieren wie bisher.

Ein Raw-Gerät ist entweder isoliert oder geteilt. Du wählst das beim Verbinden:

| Isolation | Verbinden mit | Jede Sandbox läuft als | Verwenden auf |
| --- | --- | --- | --- |
| **Isoliert** | `sudo tale sandbox connect https://your-org.tale.dev --token tsdj_… --runtime raw` | ihr eigenes Benutzerkonto im Betriebssystem. Der Gerätedienst läuft als root und hält die Sandboxes über ihre Konten getrennt. | Einem Rechner, den auch andere nutzen, oder jedem Rechner, auf dem Sandboxes die Dateien der anderen nicht sehen dürfen. |
| **Geteilt** | `tale sandbox connect https://your-org.tale.dev --token tsdj_… --runtime raw`, ohne `sudo` | Das eine Benutzerkonto, mit dem das Gerät verbunden wurde. | Einem Rechner, den nur du nutzt. |

Der isolierte Modus braucht Root-Rechte, um die Konten anzulegen, deshalb läuft sein Befehl mit `sudo`. Verwende das Token aus **Gerät hinzufügen**; es funktioniert einmal und innerhalb einer Stunde. Ersetze `https://your-org.tale.dev` durch die Adresse deiner Tale-Seite.

Ein geteiltes Gerät gibt jeder Sandbox die Dateien und das Netzwerk dieses einen Kontos: Eine Sandbox kann alles lesen und ändern, was dieses Konto darf, also auch deine Dokumente und dort gespeicherte Zugangsdaten. Verwende den geteilten Modus nur auf einem Rechner, den nur du nutzt. Ein isoliertes Gerät hält die Sandboxes über ihre Konten getrennt. Wenn eine Sandbox stoppt, räumt das Gerät auf, was sie in ihrem Konto hinterlassen hat: temporäre Dateien und das Home-Verzeichnis.

Ein Raw-Gerät führt eine Sandbox nur mit einer Agenten-Laufzeit aus, die seine Sandboxes ausführen können, und nimmt nur Läufe für die Laufzeiten an, die es gefunden hat. Ein geteiltes Gerät sucht dort, wo auch dein eigenes Terminal sucht: `connect` liest den `PATH` deiner Login-Shell. So findet es eine Laufzeit, die du mit npm, nvm, Homebrew oder ihrem eigenen Installer eingerichtet hast, zusammen mit allem, was sie zum Laufen braucht. Die Sandboxes eines isolierten Geräts laufen mit eigenen Benutzerkonten, die dein Home-Verzeichnis nicht betreten können: Installiere die Laufzeiten dort, wo jedes Konto sie ausführen kann, etwa in `/usr/local/bin` oder `/opt/tale-agents/bin`, oder [lass Tale Claude Code installieren](#install-harness). Bevor `connect` das Token einlöst, nennt es die Laufzeiten, die die Sandboxes finden, zum Beispiel Claude Code 2.1.285 und Codex 0.160.0, und warnt, wenn es keine findet. Das Gerät meldet sie beim Verbinden und erneut, wenn während des Betriebs eine installiert oder entfernt wird. Ein Rechner ohne Agenten-Laufzeit nimmt keine Läufe an, bis du eine installierst.

In **Einstellungen > Sandboxes** zeigt die Liste **Geräte** ein Raw-Gerät in der Spalte **Rechner** als **Auf dem Rechner** an, mit seiner Isolation (**Jede Sandbox mit eigenem Benutzerkonto** oder **Gemeinsames Benutzerkonto**) und seinen **Agenten-Laufzeiten** mit ihren Versionen. Ein Docker-Gerät zeigt **Docker**. Ein Raw-Gerät hat keine Docker Engine, deshalb betrifft es die Warnung zu einer zu alten Docker Engine nie.

### Claude Code von Tale installieren lassen {#install-harness}

Fehlt Claude Code auf einem Rechner, kann Tale es für die Sandboxes des Geräts installieren. Ergänze den Verbindungsbefehl um `--install claude-code`, oder führe auf einem bereits verbundenen Gerät `tale sandbox install claude-code` aus, auf einem isolierten mit `sudo`. Tale installiert die Version von Claude Code, die seine eigenen Sandboxes verwenden, aus dem Paket, das Anthropic veröffentlicht, und lehnt eines ab, dessen Inhalt vom veröffentlichten Paket abweicht. Es legt Claude Code im Verzeichnis des Geräts ab, wo nur die Sandboxes des Geräts es nutzen. Wechselt das Gerät auf ein neues Tale-Release, wechselt Claude Code auf die Version dieses Releases. `tale sandbox disconnect` entfernt es zusammen mit dem Gerät.

## Das eigene Abonnement des Geräts nutzen {#sign-ins}

Ein Gerät kann eine eigene Claude-Code-Anmeldung behalten, sodass die Aufgaben und Automatisierungen deiner Organisation mit dem Claude-Abonnement dieses Rechners laufen statt mit einem API-Schlüssel. Das Token bleibt auf dem Rechner: Tale erhält es nie.

1. Führe auf dem Gerät `claude setup-token` mit einem Claude-Pro-, Max-, Team- oder Enterprise-Konto aus. Es gibt ein Token aus, das ein Jahr gilt.
2. Führe `tale sandbox login claude-code` aus und füge das Token ein. Auf einem isolierten Raw-Gerät führst du es mit `sudo` aus. `tale sandbox logins` listet die Anmeldungen eines Geräts auf, `tale sandbox logout claude-code` entfernt eine.
3. Füge unter **Einstellungen > Anbieter** eine Anthropic-Zugangsangabe mit **Anmeldung auf einem Sandbox-Gerät** hinzu und mache sie zum Standard. Siehe [Anbieter](/de/platform/admin/providers).

Läufe mit einer solchen Zugangsangabe starten nur auf einem verbundenen Gerät mit einer Anmeldung, nie auf dem Tale-Server. Erreicht ein Abonnement sein Nutzungslimit, wird die Anmeldung des Geräts zurückgehalten, bis das Limit zurückgesetzt ist, und der Lauf wechselt auf ein anderes Gerät, dessen Anmeldung frei ist. Haben alle Anmeldungen ihr Limit erreicht, wartet der Lauf, bis die früheste zurückgesetzt ist, und zeigt **Wartet, bis eine Anmeldung wieder frei ist**. Ein wartender Lauf verbraucht keinen Versuch. Die Liste **Geräte** zeigt jede Anmeldung und bis wann eine ihr Limit erreicht hat.

Diese Läufe kosten pro Aufruf nichts. Tale zählt ihre Tokens trotzdem, und die [Nutzungsmetriken](/de/platform/admin/governance/usage-analytics#kosten-zusammen-mit-tokens-lesen) zeigen, was sie zu OpenRouter-Preisen gekostet hätten.

## Verstehen, wo Sandboxes laufen

Neue Arbeitsbereiche für Agenten und Automatisierungen starten auf einem verbundenen Gerät mit freiem Platz. Hat keines Platz, starten sie auf dem Tale-Server. Ein Arbeitsbereich bleibt mit seinen Dateien auf dem Rechner, auf dem er gestartet ist; ein Agent, der schon einen Arbeitsbereich auf dem Server hat, nutzt diesen also weiter. Ist der Server voll, wechselt ein Aufgabenlauf, dessen Arbeitsbereich dort liegt, jedoch in einen anderen Arbeitsbereich seines Agenten, der starten kann, etwa einen auf einem Gerät mit freiem Platz oder einen neuen dort; sein Arbeitsbereich auf dem Server behält seine Dateien. Seiten, die beim Crawlen von Websites gerendert werden, bleiben immer auf dem Server.

Haben mehrere Geräte Platz, berücksichtigt Tale sowohl freie Plätze als auch den gemessenen verfügbaren Arbeitsspeicher. Lehnt ein Gerät den Start wegen fehlender Kapazität ab, kann ein anderes Gerät oder der Server übernehmen. Geht die Antwort verloren oder meldet das Gerät einen Serverfehler, bleiben Wiederholungen auf diesem Gerät: Es könnte den Arbeitsbereich bereits angelegt haben.

Sobald deine Organisation ein Gerät hat, zeigt die Liste **Arbeitsbereiche**, wo jeder Arbeitsbereich läuft: **Auf dem Server** oder auf einem Gerät mit dessen Namen. Solange ein Gerät offline ist, schlägt Arbeit, die einen seiner Arbeitsbereiche braucht, mit der Meldung fehl, dass das Gerät nicht verbunden ist. Starte sie erneut, sobald das Gerät wieder online ist; Arbeitsbereiche wechseln nie von selbst auf einen anderen Rechner.

Sandboxes auf einem Gerät erreichen das Internet über die eigene Verbindung des Rechners, und zwar über denselben Egress-Proxy wie auf dem Server. Der Proxy sperrt Adressen privater Netze, deshalb erreichen die Sandboxes keine anderen Rechner in deinem lokalen Netz. Sandboxes auf einem [Raw-Gerät](#raw-devices) haben keinen solchen Proxy: Sie nutzen das Netz des Rechners wie jedes andere Programm darauf, es sei denn, wer den Rechner verwaltet, schränkt es ein.

Verbundene Geräte heben außerdem die Obergrenze für die [Arbeitslimits](/de/platform/admin/sandboxes#ein-arbeitslimit-aendern) deiner Organisation: Deren Summe darf die Kapazität der Bereitstellung plus die Sandboxes deiner Geräte nutzen.

## Die Geräteliste lesen

| Spalte | Was sie zeigt |
| --- | --- |
| **Gerät** | Der Name, mit dem sich der Rechner verbunden hat, und sein Betriebssystem. |
| **Status** | **Online**, **Wird aktualisiert**, **Update nötig**, **Update fehlgeschlagen** oder **Offline**. |
| **Sandboxes** | Die gerade laufenden Sandboxes und wie viele das Gerät gleichzeitig ausführt. |
| **Rechner** | CPUs und Arbeitsspeicher, die Docker auf dem Rechner nutzen kann. |
| **Version** | Das Tale-Release, mit dem das Gerät läuft. |
| **Zuletzt gesehen** | **Jetzt**, solange es verbunden ist, sonst der letzte Kontakt. |

Ein Gerät mit einem anderen Release als der Server übernimmt keine neuen Sandboxes, bis es aktualisiert ist. **Update nötig** heißt, dass sich das Gerät nicht selbst aktualisiert; **Update fehlgeschlagen** heißt, dass sein letztes automatisches Update nicht geklappt hat. Führe in beiden Fällen `tale sandbox update` auf dem Rechner aus.

Ist die Docker Engine auf dem Rechner älter als 24.0, nennt der Status zusätzlich ihre Version. Aktualisiere dann zuerst Docker auf dem Rechner: `tale sandbox update` bricht bei einer älteren Engine ab, und eine Engine vor 23.0 kann die Tale-Images gar nicht laden. Führe danach `tale sandbox update` aus; ein Gerät, das sich selbst aktualisiert, versucht es auch selbst erneut.

## Ein Gerät vom Rechner aus betreuen

Führe diese Befehle auf dem Gerät selbst aus:

| Befehl | Was er tut |
| --- | --- |
| `tale sandbox status` | Zeigt die Verbindung, die Organisation, das Release und die gerade laufenden Sandboxes. |
| `tale sandbox logs --follow` | Verfolgt das Log des Geräts. |
| `tale sandbox update` | Bringt das Gerät sofort auf das Release des Servers, mit den aktuellen Adressen des Servers für seine Sandboxes. |
| `tale sandbox install claude-code` | Installiert Claude Code für die Sandboxes eines [Raw-Geräts](#install-harness). |
| `tale sandbox disconnect` | Entfernt das Gerät aus seiner Organisation, stoppt seine Sandboxes und löscht ihre Arbeitsbereiche vom Rechner. Mit `--keep-data` bleiben die Arbeitsbereiche erhalten. Die Anmeldungen des Geräts werden in jedem Fall entfernt. |

## Ein Gerät entfernen

Öffne in der Liste **Geräte** das Zeilenmenü des Geräts, wähle **Entfernen** und bestätige. Das Gerät führt ab sofort keine Sandboxes mehr für deine Organisation aus. Seine Arbeitsbereiche bleiben auf dem Rechner, sind von Tale aus aber nicht mehr erreichbar; ihre Agenten starten beim nächsten Lauf mit neuen Arbeitsbereichen.

Um auch den Rechner aufzuräumen, führe dort `tale sandbox disconnect` aus.

## Ein Gerät reparieren, das sich nicht verbindet

- **Der Befehl ist abgelaufen oder wurde schon verwendet.** Wähle erneut **Gerät hinzufügen**, um einen neuen Befehl zu erhalten.
- **Ein Raw-`connect` bricht ab, bevor es den Befehl einlöst.** Der Rechner kann das Gerät nicht am Laufen halten: Eine mit `sudo` oder `su` geöffnete Shell hat kein eigenes systemd von dir, und ein geteiltes Gerät auf einem Mac läuft in deiner Desktop-Sitzung. Melde dich selbst an, am Rechner oder per SSH, beziehungsweise direkt am Mac, und führe den Befehl erneut aus. Auf einem Rechner, dessen Dienstmanager weder systemd noch launchd ist, verbinde mit `--no-service` und führe `tale sandbox device run --config <Verzeichnis>/device.json` mit diesem Dienstmanager aus.
- **Das Gerät ist gestartet, hat den Server aber noch nicht erreicht.** Führe auf dem Rechner `tale sandbox logs --follow` aus und prüfe, ob er HTTPS-Verbindungen zu deiner Tale-Seite aufbauen kann, auch über einen Proxy dazwischen.
- **Die Verbindung scheitert mit einem Zertifikatsfehler.** Der Rechner muss dem TLS-Zertifikat deiner Tale-Seite vertrauen. Eine Bereitstellung mit selbstsigniertem Zertifikat kann keine Geräte aufnehmen.
- **Gerät hinzufügen ist nicht verfügbar, und der Bereich sagt, dass der Sandbox-Dienst keine Geräte annimmt.** Die Bereitstellung läuft ohne ihren Geräte-Hub. Bei einer selbst gehosteten Bereitstellung schaltet ihn der Betreiber ein, wie unter [Sandbox-Geräte](/de/self-hosted/configuration/environment-reference#sandbox-devices) beschrieben.
