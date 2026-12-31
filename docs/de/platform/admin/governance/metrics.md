---
title: Metriken
description: Wähle die Tage, grenze jede Zahl nach Team, Projekt, Quelle oder KI-Anbieter ein und speichere das Ergebnis als PDF-Bericht.
---

Unter **Einstellungen > Metriken** siehst du als Admin oder Inhaber, was die KI-Arbeit deiner Organisation verbraucht und gekostet hat, wie Chats und Läufe ausgegangen sind und was die Projekte geschafft haben. Alle fünf Seiten teilen sich einen Zeitraum und einen Filter: Einmal gewählt, bleiben sie stehen, während du von Seite zu Seite gehst.

<Frame caption="Einstellungen > Metriken > Übersicht: die wichtigsten Zahlen der letzten 30 Tage neben den 30 Tagen davor, die Tokens pro Tag und wer und was am meisten genutzt hat.">

![Die Übersicht für die letzten 30 Tage. Acht Karten zeigen Tokens, Kosten, Chat-Antworten, als hilfreich bewertete Antworten, Agentenläufe, Läufe von Automatisierungen, erledigte Aufgaben und aktive Personen, jeweils mit der Veränderung gegenüber den 30 Tagen davor. Darunter zeigt ein Balkendiagramm die Tokens jedes Tages, und die Listen darunter ordnen die Teams, die Projekte und die KI-Anbieter und nennen, was fehlgeschlagen ist.](/images/platform/metrics-overview.webp)

</Frame>

| Seite | Was sie beantwortet |
| --- | --- |
| **Übersicht** | Was in diesen Tagen geschehen ist, wer und was am meisten genutzt hat und was Aufmerksamkeit braucht. |
| **Nutzung** | Wie viele Tokens und Anfragen angefallen sind und was sie gekostet haben, nach Team, Projekt, Person, KI-Anbieter, Modell und Quelle. [Nutzung und Kosten](/de/platform/admin/governance/usage-analytics) erklärt die Zahlen. |
| **Chats** | Welche Antworten fehlgeschlagen sind oder zurückgehalten wurden, wie sie bewertet wurden und was die Guardrails erkannt haben. [Chat-Metriken](/de/platform/admin/governance/chat-metrics) hilft dir, die Ursache zu finden. |
| **Läufe** | Ob Agenten und Automatisierungen fertig geworden sind und wie lange sie gebraucht haben. [Läufe und Projekte](/de/platform/admin/governance/operations-metrics) zeigt, wie du einem Fehler nachgehst. |
| **Projekte** | Was jedes Projekt erledigt hat, wie lange seine Aufgaben gedauert haben und wie viel KI es genutzt hat. [Den Fortschritt eines Projekts prüfen](/de/platform/admin/governance/operations-metrics#den-fortschritt-eines-projekts-pruefen) erklärt jede Zahl. |

## Die Tage wählen {#period}

Der Button oben links nennt den Zeitraum, am Anfang **Letzte 30 Tage**. Wähle ihn an und nimm dann einen vorgegebenen Zeitraum wie **Dieser Monat** oder **Letzter Monat**, oder bestimme unter **Andere Tage** im Kalender den ersten und den letzten Tag. Ein Zeitraum umfasst höchstens ein Jahr.

<Frame caption="Das Zeitraum-Menü: vorgegebene Zeiträume und Andere Tage für einen eigenen ersten und letzten Tag.">

![Das geöffnete Zeitraum-Menü auf der Nutzungsseite. Es bietet den heutigen Tag, die letzten 7, 30 und 90 Tage, diesen und den letzten Monat, dieses Jahr und die letzten 12 Monate an, mit einem Häkchen neben den letzten 30 Tagen, dazu einen Kalender für andere Tage.](/images/platform/metrics-period.webp)

</Frame>

Jede Seite rechnet mit ganzen Tagen von Mitternacht bis Mitternacht UTC, der erste und der letzte Tag zählen mit. Die Zeile unter dem Zeitraum nennt die Tage, mit denen verglichen wird: genauso viele, direkt vor den gewählten. **Letzter Monat** vergleicht einen Monat mit 31 Tagen also mit den 31 Tagen davor, nicht mit dem Kalendermonat davor.

Eine Veränderung ist nur dort grün oder rot, wo eine Richtung klar besser ist, etwa weniger fehlgeschlagene Antworten oder geringere Kosten. Mehr Tokens oder mehr Chats sind weder gut noch schlecht, ihre Veränderung bleibt deshalb grau.

Die Adresse der Seite enthält den Zeitraum und den Filter. Du kannst eine Ansicht also als Lesezeichen speichern oder einem anderen Admin schicken. Ein vorgegebener Zeitraum wandert mit: Ein Link auf **Letzter Monat** zeigt im März den Februar. Selbst gewählte Tage bleiben dieselben.

## Die Zahlen eingrenzen {#filter}

Öffne **Filter**, um nur einen Teil der Arbeit zu sehen:

| Filtern nach | Was übrig bleibt |
| --- | --- |
| **Team**, **Projekt**, **Person** | Die Arbeit eines Teams, in einem Projekt oder für eine Person. |
| **Quelle** | Der Teil von Tale, der die KI gebraucht hat: **Chat**, **Agenten an Aufgaben**, **Automatisierungen**, **API**, **Wissen**, **Sprache** oder **Posteingang**. |
| **Agent-Laufzeit** | Was auf einer Agent-Laufzeit gelaufen ist, etwa Claude Code oder Codex. |
| **KI-Anbieter**, **Modell** | Was ein Anbieter oder ein Modell beantwortet hat. |
| **Assistent oder Agent** | Die Arbeit eines Chat-Assistenten, eines Projektagenten oder einer Automatisierung. |
| **Abrechnung** | Was du nach Verbrauch bezahlst oder was über ein Abonnement oder die eigene Anmeldung eines Geräts gelaufen ist. |

Mehrere Werte derselben Art kommen zusammen, verschiedene Arten grenzen einander ein: Die KI-Anbieter OpenAI und Anthropic zusammen mit dem Team Growth zeigen, was Growth bei einem der beiden genutzt hat. Auch eine Zeile, die du in einer Tabelle auswählst, wird Teil des Filters. Über den Zahlen steht für jeden Filter ein Chip; entferne ihn dort oder wähle **Filter zurücksetzen**.

Unter **Nutzung** steht ein Team für das, was seine Mitglieder genutzt haben, während sie im Team waren. **Chats** und **Läufe** halten das Team nicht fest; dort steht es für die Personen, die heute im Team sind.

Manche Seiten können nicht jeden Filter anwenden, denn ein Chat hat zum Beispiel keine Abrechnung und eine Aufgabe keinen KI-Anbieter. Die Seite sagt dir das, und ihre Zahlen umfassen dann alles. Die **Übersicht** lässt solche Zahlen stattdessen weg.

## Einen PDF-Bericht speichern {#pdf-report}

**PDF herunterladen** speichert das, was du siehst, als Bericht: dieselben Tage, denselben Filter, die Karten mit ihrer Veränderung, die Diagramme und die Tabellen. In der **Übersicht** umfasst der Bericht alle Seiten, auf jeder anderen Seite nur diese. Er ist in der Sprache geschrieben, in der du Tale verwendest.

Für einen Monatsbericht über ein Team wählst du in der **Übersicht** den Zeitraum **Letzter Monat**, unter **Filter** das Team und dann **PDF herunterladen**. Die erste Seite nennt deine Organisation, die Tage und den Filter und sagt, welche Teile fehlen, weil der Filter dort nicht greift. Jede Tabelle druckt ihre ersten 25 Zeilen und nennt, wie viele weitere es gibt.

## Die Zahlen über die API abrufen {#api}

Die REST-API liefert dieselben Zahlen als reine Daten, für dieselben Tage und Filter, und auch den PDF-Bericht. Damit füllst du eine Tabelle, rechnest mit Abteilungen ab oder versorgst ein eigenes Dashboard; [Metriken über die API lesen](/de/develop/metrics-api) zeigt, wie es geht.

## Fehlende Zahlen finden {#missing-figures}

Die Metriken stammen aus den Einträgen, die Tale noch aufbewahrt. [Aufbewahrungsregeln](/de/platform/admin/governance/policies-and-limits) und Löschungen verkürzen den Verlauf: Ein leerer Zeitraum kann heißen, dass die Einträge fehlen, nicht dass nichts geschehen ist. Ein Agentenlauf erscheint etwa eine Minute nach seinem Ende.

Kann eine Seite ihre Zahlen nicht laden, sagt sie das und bietet **Erneut versuchen** an, statt Nullen zu zeigen; Zeitraum und Filter bleiben, wie sie sind. Schlägt eine Aktualisierung fehl, bleiben die bereits angezeigten Zahlen stehen, mit dem Hinweis, dass sie möglicherweise veraltet sind. Scheitert **Erneut versuchen** immer wieder, bitte den Betreiber deines Deployments zu prüfen, ob die Dienste von Tale laufen.

Mitglieder sehen diese Seiten nicht. Ihre eigene Nutzung und ihre Limits stehen unter [Einstellungen > Nutzung](/de/platform/member/preferences#usage-limits).
