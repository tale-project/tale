---
title: Eine Agent-Laufzeit wählen
description: Stimme Agent-Laufzeit, Zugangsdaten, Werkzeuge und Sandbox-Verhalten auf die Aufgabe ab.
---

Eine Agent-Laufzeit ist das Coding-Programm, das die Sitzung eines Agenten in einer Sandbox ausführt. Sie fragt das Modell nach nächsten Schritten, liest und schreibt Dateien, führt Befehle aus und liefert einen Bericht. Du wählst sie für Projektagenten oder eine `agent`-Node einer Automatisierung. Die normale Modellauswahl im Chat wählt keine Agent-Laufzeit.

## Laufzeit wählen und Zugriff prüfen

Öffne im Tab **Agenten** eines Projekts einen Agenten und wähle die **Agent-Laufzeit**. Bei einer Agent-Node heißt das Feld ebenfalls **Agent-Laufzeit**. Wähle danach Modell und Provider. Unter **Einstellungen > KI-Anbieter** zeigt **Agent-Laufzeiten**, welche Ausführungswege der Organisation derzeit zur Verfügung stehen.

Eine Agent-Node auf **Standard (OpenCode)** läuft auf OpenCode, der voreingestellten Agent-Laufzeit, und ein neuer Projektagent beginnt mit **OpenCode** als gewählter Laufzeit. Stellt nur ein Abo ihr Modell bereit, läuft sie stattdessen auf der Agent-Laufzeit, an die dieses Abo gebunden ist, etwa auf Claude Code bei einem Claude-Abo. Der [Standard-Agent](/de/platform/admin/governance/content-models#standard-agent) der Organisation wählt seine Laufzeit genauso, sofern ein Admin keine für ihn festlegt. Das Agenten-Log eines Laufs nennt für jede Runde die Laufzeit und den Grund dafür. Soll eine Node auf Claude Code oder Pi bleiben, wähle für sie diese Laufzeit.

Die Laufzeit braucht passende Zugangsdaten und [Sandbox-Kapazität](/de/platform/admin/sandboxes). Ein funktionierendes Chat-Modell genügt nicht. Fehlt die Laufzeit oder bietet sie keine Modelle an, prüfe ihren Status und die Provider-Zugangsdaten, bevor du den Aufgabenauftrag änderst. Ein Modell, das Tools nur über die Responses-API von OpenAI aufruft, etwa GPT-6 Astra oder GPT-6.1 Sol, läuft nur auf Codex; für andere Laufzeiten bietet die Modellauswahl es deshalb nicht an. Qwen Code kann kein Modell ausführen, das über die Messages-API von Anthropic bereitgestellt wird: kein Claude-Modell und kein Modell eines Providers mit dem **API-Format** **Anthropic-Messages-API**. Seine Tools ohne Argumente verlieren auf dieser API ihr Schema, sodass jeder Aufruf scheitern würde. Für Qwen Code bietet die Modellauswahl ein solches Modell nicht an, und Tale startet keinen Qwen-Code-Durchlauf, der eines nennt.

## Unterstützte Laufzeiten vergleichen

„Verwaltet“ bedeutet, dass die Laufzeit ihre Modelle über Tale aufruft, das den Anbieter für sie aufruft. „Direkt“ bedeutet, dass die Sitzung Zugangsdaten für die Werkzeuge des Anbieters erhält. Die mitgelieferten Definitionen unterstützen die folgenden Kombinationen; tatsächlich verfügbar ist, was Deployment und Zugangsdaten erlauben.

| Agent-Laufzeit | Zugangsweg | Neue Anweisungen im laufenden Prozess | MCP-Kanal von Tale |
| --- | --- | --- | --- |
| Claude Code | Verwaltet oder direkt | Ja | Ja |
| Codex | Verwaltet oder direkt | Nein | Ja |
| Cursor | Nur direkt | Nein | Nein |
| Gemini CLI | Verwaltet oder direkt | Nein | Ja |
| Hermes | Verwaltet oder direkt | Nein | Nein |
| OpenClaw | Verwaltet oder direkt | Nein | Ja |
| OpenCode | Nur verwaltet | Nein | Ja |
| Pi | Verwaltet oder direkt | Ja | Ja |
| Qwen Code | Verwaltet oder direkt | Nein | Ja |

**Claude Code (compact prompt)** ist eine zusätzliche Wahl für klar abgegrenzte Workflows mit vollständigen Aufgabenanweisungen. Die Variante kürzt die eingebauten Anweisungen und einige Werkzeugbeschreibungen. Werkzeuge, Hooks, MCP und die von Tale ergänzten Hinweise bleiben erhalten. Prüfe Ergebnisse und Laufzeit mit deinem Modell, bevor du die Variante einsetzt; ein kürzerer Prompt garantiert keinen schnelleren Durchlauf. Mit **Claude Code** verwendest du beim nächsten neuen Durchlauf wieder den vollständigen Prompt. Ein auf Claude Code beschränktes Provider-Abonnement unterstützt die kompakte Variante nicht automatisch.

Kommentiere eine Projektaufgabe und erwähne ihren Agenten, um die Arbeit zu lenken. Claude Code erhält den Hinweis beim nächsten Werkzeugübergang, Pi sobald die Werkzeuge, die es gerade ausführt, fertig sind, vor seinem nächsten Modellaufruf. Bei den anderen Laufzeiten beendet Tale den aktuellen Prozess und setzt dieselbe Unterhaltung mit dem Kommentar in einem neuen Prozess fort. Deshalb kann ein laufender Prozess nach einer neuen Anweisung neu starten.

Gemini CLI ist die Ausnahme: Tale setzt eine seiner Unterhaltungen nie fort. Ein späterer Kommentar, ein automatischer neuer Versuch oder die Antwort auf eine Frage des Agenten beginnt eine neue Unterhaltung im selben Arbeitsbereich, in der die Aufgabenbeschreibung und die bisherigen Runden erneut mitgegeben werden, weil die Laufzeit eine Unterhaltung mit einem Werkzeugaufruf nicht wiederaufnehmen kann. Dateien und Ausgaben bleiben erhalten; nur die Unterhaltung beginnt von vorn.

## Zugangsdaten und Kosten verstehen

Bei einem gespeicherten API-Schlüssel oder einer Deployment-Umgebungsvariable gibt Tale jedem Durchlauf einen eigenen Schlüssel, der für die Modelle des Durchlaufs und seinen Ausgabenrahmen gilt, Bilder eingeschlossen. Der ursprüngliche Schlüssel des Modellanbieters bleibt bei der Plattform: Tale ruft den Anbieter damit an dem Endpunkt auf, den die Definition des Anbieters nennt, für Claude Code an dem Endpunkt für Coding-Agenten, wo die Definition einen festlegt. Jeder Aufruf wird gemessen und unterliegt den geltenden Ausgabenregeln. Bereits an andere laufende Durchläufe vergebene Beträge werden berücksichtigt. Ein Aufruf, der vorzeitig endet, wird mit dem verbucht, was bis dahin gesendet und weitergereicht wurde: dem Prompt, in dem jedes Bild und jedes Dokument als ein Bild zählt, und der Ausgabe.

Provider-Abonnements verwenden ihre unterstützte Agent-Laufzeit und erhalten den Abonnement-Zugang in der Sitzungsumgebung. Gemini ist die Ausnahme: Seine Google-Anmeldung wird für den Durchlauf als Datei im Home-Ordner der Sitzung abgelegt und am Ende des Durchlaufs wieder entfernt. Sie dienen weder als normale Chat-Zugangsdaten noch für inkompatible Agent-Laufzeiten, weil die Anbieter Abo-Tokens nur in ihrer eigenen Laufzeit erlauben; mehr dazu unter [KI-Anbieter](/de/platform/admin/providers#abos-in-aufgaben-nutzen-nicht-im-chat). Deren direkte Aufrufe umgehen die Kostenmessung und die Ausgabengrenzen von Tale. Prüfe die Nutzung beim Abonnement-Provider.

Diese Regeln für Modellzugänge bedeuten nicht, dass die Sandbox keinerlei Geheimnisse enthält. Ausdrücklich vergebene **Secrets** sowie der Git-Zugriff eines zugeordneten GitHub- oder Forgejo-Zugangs können darin verfügbar sein. Vergib nur den für die Aufgabe nötigen Zugriff.

## Dateien und verbundene Werkzeuge verstehen

Ein Projektagent verwendet seinen dauerhaften Arbeitsbereich über mehrere Aufgaben hinweg. Aufgabenanhänge liegen schreibgeschützt unter `/agent/inputs/<task>/attachments/`. Der Arbeitsbereich behält diese Kopie nur, solange die Aufgabe sie noch brauchen kann: Tale entfernt sie, sobald die Aufgabe auf **Erledigt** oder **Abgebrochen** steht, archiviert oder gelöscht ist oder 30 Tage lang nicht geändert wurde, und der nächste Durchlauf der Aufgabe legt die Dateien wieder ab. Dateien aus `/agent/output/<task>/` werden am Ende des Durchlaufs als **Ergebnisdateien** an die Aufgabe angehängt. Agent-Nodes sammeln ihre Ausgabe aus `/agent/output/`.

Zugeordnete Skill-Bundles liegen als Dateien vor und werden in den Laufanweisungen genannt. Prüfe ihre Anweisungen und Skripte vor der Freigabe. [Skills für Agenten](/de/platform/agents/skills) erklärt Bereitstellung und Sichtbarkeit.

Jede Laufzeit findet außerdem den integrierten Skill `visual-aspect-analyzer` unter ihren eigenen Skills, ohne dass du ihn zuordnen musst. Er steuert einen echten Browser über eine fertige UI-Änderung und meldet Layoutverschiebungen, Flackern und andere visuelle Regressionen. Ein gleichnamiger Skill in den Ordnern `.claude/skills` und `.agents/skills` des Repositorys im Arbeitsbereich ersetzt ihn in jeder Laufzeit, die Skills aus einem Repository liest.

Claude Code, Codex, OpenCode, Gemini CLI und Qwen Code arbeiten mit der Konfiguration, die Tale ihnen gibt, nicht mit der Agent-Konfiguration, die ein Repository für den eigenen Gebrauch mitbringt, etwa `.claude/settings.json`, `.codex/config.toml` oder `opencode.json`. Die Dateien `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` und `QWEN.md` des Repositorys und seine Skills leiten den Agenten weiterhin. Gemini CLI startet nicht in einem Arbeitsbereich mit einer eigenen `.gemini/.env`, und Qwen Code startet nicht in einem mit einer `.qwen/settings.json`: Der Lauf schlägt sofort fehl, und seine Begründung nennt die Datei.

Der Connector-Broker hält gewöhnliche Connector-Zugangsdaten bei Tale und gibt Aktionsergebnisse zurück. Er bietet Agenten Leseaktionen an und lehnt Schreibaktionen über diesen Weg ab. Verwende für einen kontrollierten Connector-Schreibvorgang eine entsprechende Automatisierungs-Node. Git-Zugriff über GitHub oder Forgejo, die GitHub-CLI und ausdrücklich vergebene Secrets haben eigene Zugangswege. Die Lesebeschränkung des Brokers verbietet deshalb nicht allgemein Schreibzugriffe aus der Shell.

Agenten mit dem MCP-Kanal von Tale können außerdem abfragen, welches Tale-Release die Plattform meldet. Neben den Plattform-Tools, die dem Agenten vergeben wurden, liefert `workspace_status` den Wert `platform.version`: die Release-Nummer, die der Build des antwortenden Backends trägt, zum Beispiel `0.5.64` für das Release mit dem Tag `v0.5.64`. Für diesen Wert liest das Backend nichts aus der Anfrage. Ein Build ohne Release-Nummer, etwa ein Entwicklungsbuild, liefert stattdessen `null` mit einem kurzen Hinweis. Behandle den Wert als Kennzeichnung, nicht als Nachweis, denn jeder Build kann eine Release-Nummer tragen. Er beschreibt zudem nur dieses Backend und zeigt nicht, ob der Rest des Deployments funktioniert. Wie es um die Dienste des Deployments steht, zeigt die [Statusseite](/de/develop/status-page).

Ausgehender Netzwerkzugriff erlaubt normalerweise Paketinstallationen und das Klonen von Repositorys, blockiert aber private Adressen und Cloud-Metadatenziele. Betreiber können die erlaubten Hosts weiter begrenzen. Prüfe bei einem unerreichbaren Dienst die Netzwerkregeln, statt unmittelbar falsche Zugangsdaten anzunehmen.

Die integrierten Dokument-Skills `docx`, `pptx`, `xlsx` und `pdf` finden die Bibliotheken, die sie aufrufen, in der Sandbox bereits installiert vor. Ein Agent, dem sie zugeordnet sind, erstellt und liest Word-, PowerPoint-, Excel- und PDF-Dateien deshalb auch dort, wo Paketinstallationen gesperrt sind. Ihre Anweisungen enthalten weiterhin Installationsbefehle wie `npm install -g docx`; ist die Registry gesperrt, schlägt dieser Schritt fehl, die vorinstallierte Bibliothek bleibt aber verfügbar. Texterkennung (OCR) für gescannte PDFs ist nicht enthalten.

## Das Ergebnis prüfen

Die Laufzeit entscheidet, wann ihr Durchlauf fertig ist; Tale sammelt Bericht und Ausgabe. Lies beides, bevor du die Aufgabe abschließt. Prüfe, welche Tests tatsächlich liefen und welche Dienste in der Sandbox fehlten. [Aufgaben-Automatisierung](/de/platform/projects/task-automation) erklärt die Prüfung von Projektarbeit; [Ausführungsprotokolle](/de/platform/automations/execution-logs) erklärt Ergebnisse einer Agent-Node.

Kann die Laufzeit gar nicht starten — eine Konfiguration, die sie ablehnt, ein Zustandsverzeichnis, das sie nicht findet —, schlägt der Lauf sofort fehl, und seine Begründung zitiert die letzten Zeilen, die die Laufzeit geschrieben hat: Die Ursache wird benannt, nicht nur ein Exit-Code. Ein solcher Lauf wird nicht automatisch wiederholt; behebe die Ursache und wiederhole ihn dann.
