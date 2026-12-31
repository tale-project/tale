---
title: Nutzung und Kosten
description: Sieh, wie viele Tokens deine Teams, Projekte, Personen und KI-Anbieter verbraucht haben und was das gekostet hat, und finde heraus, was die Kosten erhöht hat.
---

Unter **Einstellungen > Metriken > Nutzung** siehst du als Admin oder Inhaber, wie viel KI deine Organisation nutzt, woher die Nutzung kommt und was sie gekostet hat. [Metriken](/de/platform/admin/governance/metrics) erklärt den Zeitraum, den Filter und den PDF-Bericht, die auf allen Metrik-Seiten gleich funktionieren.

<Frame caption="Einstellungen > Metriken > Nutzung: die Summen neben denen der 30 Tage davor, die Tokens pro Tag und was jedes Team genutzt hat.">

![Die Nutzungsseite für die letzten 30 Tage. Sechs Karten zeigen die Tokens, die Kosten, die Kosten zu OpenRouter-Preisen, die Anfragen, die Eingabe aus dem Cache und die aktiven Personen. Das Diagramm teilt die Tokens jedes Tages in neue Eingabe, Eingabe aus dem Cache und Ausgabe, und die Tabelle darunter nennt die Tokens und die Kosten jedes Teams.](/images/platform/metrics-usage.webp)

</Frame>

## Herausfinden, was sich verändert hat

1. Wähle den Zeitraum. Jede Karte vergleicht ihre Zahl mit den Tagen davor. So siehst du sofort, ob Tokens, Kosten oder Anfragen gestiegen sind.
2. Schalte das Diagramm zwischen **Tokens**, **Kosten** und **Anfragen** um, um zu sehen, wann es passiert ist. **Tokens** teilt jeden Balken in neue Eingabe, Eingabe aus dem Cache und Ausgabe; **Kosten** zeigt, was du bezahlt hast, neben den Kosten zu OpenRouter-Preisen.
3. Öffne unter **Wer und was sie verursacht hat** die Tabelle **Teams**, **Projekte**, **Personen**, **KI-Anbieter**, **Modelle**, **Quellen** oder **Assistenten**. Wähle eine Spaltenüberschrift, um danach zu sortieren.
4. Wähle eine Zeile, um die ganze Seite darauf einzugrenzen, und sieh dir dann die anderen Tabellen an: Von der Zeile eines Teams kommst du zu den Modellen, Personen und Projekten hinter seiner Nutzung.

Mehr Anfragen haben andere Ursachen als längere Antworten, vergleiche deshalb beides. Unter **Assistenten** können auch Hilfsaufgaben wie das Benennen neuer Chats stehen. Die Zahl der Anfragen entspricht daher nicht immer der Zahl gesendeter Nachrichten. Sprachausgabe wird in Zeichen gezählt und steht unter **Sprache**, sobald sie genutzt wurde.

**Personen** ordnet jede Anfrage einer Person zu: der, die die Chatnachricht gesendet oder den Agentenlauf gestartet hat, auch über die REST-API oder den MCP-Endpoint. Ein API-Schlüssel, der einem Team, einem Projekt oder der Organisation gehört, hat eine eigene Zeile unter seinem Namen und zählt nicht als aktive Person. Läufe, die ein Zeitplan, ein Webhook oder ein Ereignis gestartet hat, haben keine Person hinter sich; sie teilen sich die Zeile **Automatisierungen (Trigger)**. Unter **Assistenten** stehen ein Projektagent und eine Automatisierung jeweils unter ihrem Namen. [So wird die Nutzung gezählt](/de/platform/admin/governance/usage-attribution) erklärt die Regel für jede Art von Arbeit.

## Sehen, was ein Team oder ein Projekt genutzt hat {#team-and-project-usage}

**Teams** und **Projekte** nennen für jedes Team und jedes Projekt die Tokens, die Kosten und die Anfragen. Wähle eine Zeile, um die ganze Seite nur für dieses Team oder Projekt zu sehen. Die Adresse der Seite behält die Auswahl, du kannst den Link also einem anderen Admin schicken, und **PDF herunterladen** speichert sie als Bericht über dieses Team oder Projekt.

- **Die Zeile eines Teams** zählt, was seine Mitglieder genutzt haben, während sie im Team waren. Was jemand vor einem Teamwechsel genutzt hat, bleibt beim früheren Team. Wer in mehreren Teams ist, zählt in jedem, deshalb können die Zeilen zusammen mehr ergeben als die Gesamtzahl. **Kein Team** enthält die Nutzung von Personen ohne Team und von Arbeit, die niemand gestartet hat, etwa zeitgesteuerte Läufe.
- **Die Zeile eines Projekts** zählt die Chats, Agentenläufe und Automatisierungen des Projekts, egal wer sie angestoßen hat. Eine Automatisierung für mehrere Projekte zählt in jedem. **Ohne Projekt** enthält alles andere.

**Einstellungen > Metriken > Projekte** zeigt die Nutzung eines Projekts neben seinem Fortschritt; [Läufe und Projekte](/de/platform/admin/governance/operations-metrics#den-fortschritt-eines-projekts-pruefen) erklärt die Seite.

## Sehen, welche Quelle und welcher KI-Anbieter beteiligt waren {#sources-and-providers}

**Quellen** sagt dir, welcher Teil von Tale die KI gebraucht hat, und **KI-Anbieter**, wer geantwortet hat:

| Quelle | Was sie zählt |
| --- | --- |
| **Chat** | Antworten im Chat und die Titel neuer Chats. |
| **Agenten an Aufgaben** | Projektagenten, die an einer Aufgabe arbeiten. Die Agent-Laufzeit, etwa Claude Code oder Codex, steht unter der Quelle. |
| **Automatisierungen** | Die Agent- und `llm`-Schritte von Automatisierungen. |
| **API** | Aufrufe der [Modell-Endpunkte](/de/develop/use-tale-from-your-editor#model-endpoints) mit einem API-Schlüssel. |
| **Wissen** | Das Indexieren von Dateien und Websites und die Suche darin. |
| **Sprache** | Sprachausgabe und Transkriptionen. |
| **Posteingang** | Umformulierungen mit **Mit KI verbessern**. |

Willst du die Rechnung eines Anbieters prüfen, öffne **KI-Anbieter** und wähle den Anbieter. Die Seite und ihr PDF-Bericht umfassen dann nur diesen Anbieter, für die Tage der Rechnung. **Nicht erfasst** steht für Nutzung aus der Zeit, bevor Tale die Quelle festgehalten hat.

## Kosten zusammen mit Tokens lesen

Zwei Beträge stehen nebeneinander, weil sie verschiedene Fragen beantworten:

| Betrag | Was er dir sagt |
| --- | --- |
| **Kosten** | Was die Arbeit deine Organisation gekostet hat: der Betrag, den der Anbieter mit seiner Antwort gemeldet hat, sonst die Tokens zum Preis des Modells in diesem Moment. Arbeit über ein Abonnement oder die eigene Anmeldung eines Geräts kostet pro Aufruf nichts. |
| **Zu OpenRouter-Preisen** | Was dieselben Tokens in diesem Moment zu den Preisen von OpenRouter kosten, egal welcher Anbieter sie verarbeitet hat. Arbeit über Abonnements und Geräte zählt mit, du siehst also, was sie gekostet hätte. |

Ein Agent mit Claude Code, der über dein Claude-Abonnement arbeitet, bringt zum Beispiel Tokens, aber keine Kosten, und **Zu OpenRouter-Preisen** zeigt, was seine Arbeit ohne das Abonnement gekostet hätte. Die Zeile unter diesem Betrag sagt, wie viel davon über Abonnements gelaufen ist.

Eingabe und Ausgabe haben verschiedene Preise, ebenso die Eingabe, die der Anbieter aus seinem Prompt-Cache gelesen oder dort abgelegt hat. Tale berechnet jeden Teil für sich und jeden Modellaufruf nach der Länge seines eigenen Prompts, denn manche Modelle kosten bei langen Prompts mehr. **Eingabe aus dem Cache** zeigt, welcher Anteil der Eingabe aus dem Cache kam: Ein Lauf, der einen langen Prompt wiederverwendet, kann viele Eingabe-Tokens bei geringen Kosten zeigen.

**Zu diesen Zahlen** am Ende der Seite sagt, was in ihnen fehlt: die Tokens, für die OpenRouter keinen Preis hat, und die, die Tale selbst gezählt hat, weil ein Aufruf endete, bevor der Anbieter sie gemeldet hat. Eine Zeile erscheint nur, wenn sie zutrifft.

Ein Bild, das ein Agent erstellt hat, erscheint unter seinem Bildmodell in **Modelle** und unter dem Agenten oder der Automatisierung in **Assistenten**, mit einer Anfrage pro Bild und ohne Tokens. Als Kosten gilt der Betrag, den OpenRouter gemeldet hat, bei OpenAI der Listenpreis der Bild-Tokens, die OpenAI gemeldet hat. Eine Anfrage, die der Anbieter berechnet hat, ohne ein brauchbares Bild zu liefern, zählt ebenso.

Lies die Kosten als erfasste Nutzung, nicht als Rechnung deines Anbieters. Rabatte, Guthaben, Steuern und Aufrufe außerhalb von Tale können den Vergleich beeinflussen. Kosten von null beweisen nicht, dass der Anbieter nichts berechnet hat: Ein Gateway oder Modellserver, der weder Preise veröffentlicht noch einen Betrag meldet, wird ohne Kosten erfasst. Einen Betrag zu OpenRouter-Preisen haben seine Modelle trotzdem, sofern OpenRouter sie anbietet.

## Die Preise aktuell halten {#openrouter-prices}

Die letzte Zeile der Seite sagt, wann die Preise abgerufen wurden. Tale liest sie einmal täglich von OpenRouter und wendet sie ab dann auf jeden Aufruf an, auch bei der Prüfung von [Kostenlimits](/de/platform/admin/governance/policies-and-limits). Für ein Modell gilt der Preis seines eigenen Herstellers, nicht der des günstigsten Hosters. Bereits erfasste Nutzung behält die Beträge, mit denen sie erfasst wurde.

- Willst du die Preise sofort abrufen, etwa weil ein Hersteller sie geändert hat, wähle **Preise aktualisieren**.
- Schlägt ein Abruf fehl, gelten die bisherigen Preise weiter. Die Zeile sagt es, und Tale versucht es jede Stunde erneut.
- Sagt die Zeile, dass die automatische Aktualisierung ausgeschaltet ist, liest Tale von sich aus keine Preise; neuere kommen dann mit einer neuen Version von Tale. Das entscheidet der Betreiber mit [`MODEL_PRICE_REFRESH`](/de/self-hosted/configuration/environment-reference#model-prices).

## Auf eine Budgetwarnung reagieren

Wähle den Zeitraum des Budgets und grenze die Seite auf das ein, wofür es gilt: ein Team, ein Projekt, eine Person oder die Zeile eines API-Schlüssels unter **Personen**. Finde den Assistenten oder das Modell hinter dem Anstieg. Entscheide dann, ob du den Ablauf änderst, ein anderes Modell wählst oder unter [Richtlinien und Limits](/de/platform/admin/governance/policies-and-limits) die Obergrenze anpasst.

Vergleiche die [Bewertungen](/de/platform/admin/governance/chat-metrics#ratings), bevor du ein Modell nur wegen der Kosten wechselst. Geringere Ausgaben helfen nur, wenn die Ergebnisse die Aufgabe weiterhin erfüllen.

## Ältere Nutzung verstehen

Eingaben aus dem Cache, Teams, Projekte, Quellen, Agent-Laufzeiten und OpenRouter-Preise werden erst seit der Version von Tale erfasst, die sie eingeführt hat. Reicht der Zeitraum weiter zurück, nennt **Zu diesen Zahlen** das Datum. Ältere Nutzung zählt bei den Teams, in denen die Person heute ist, und zu OpenRouter-Preisen mit dem, was sie gekostet hat; ein Filter nach Projekt, Quelle oder Agent-Laufzeit lässt sie weg.
