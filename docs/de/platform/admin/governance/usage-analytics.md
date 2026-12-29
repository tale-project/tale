---
title: Nutzungsanalyse
description: Sieh, was Teams, Projekte, Modelle und Personen genutzt haben und was es gekostet hat, und untersuche Veränderungen bei Tokens, Anfragen oder Kosten.
---

Öffne als Admin oder Inhaber **Einstellungen > Metriken > Nutzung**, um zu sehen, was die KI-Nutzung deiner Organisation ausmacht, von welchen Teams, Projekten, Modellen und Personen sie stammt und was sie gekostet hat. Wähle zuerst den Zeitraum und untersuche dann die Aufschlüsselungen, um veränderte Kosten oder Mengen zu erklären.

<Frame caption="Einstellungen > Metriken > Nutzung: die Summen, das Alter der Preise, das Token-Diagramm und die Nutzung jedes Teams in den letzten 30 Tagen.">

![Die Seite Nutzungs-Metriken für die letzten 30 Tage meldet 19 Anfragen, 392 Tokens, keine Eingabe aus dem Cache, Kosten von 0,00 US-Dollar, 0,0009614 US-Dollar zu OpenRouter-Preisen und eine aktive Person. Eine Zeile sagt, dass die Preise am 29. Dezember 2026 abgerufen wurden, daneben steht der Button zum Aktualisieren. Das Token-Diagramm hat nur für den aktuellen Tag einen Balken, aufgeteilt in neue Eingabe und Ausgabe; darunter nennt die Tabelle der Nutzung pro Team für drei Teams dieselben Zahlen, weil die eine aktive Person in allen dreien ist.](/images/platform/metrics-usage.webp)

</Frame>

## Einen Nutzungsanstieg untersuchen

1. Öffne **Filter** und wähle unter **Zeitraum** 7, 30 oder 90 Tage. Die erste Ansicht zeigt 30 Tage.
2. Vergleiche Anfragen, Tokens, Kosten und aktive Benutzer. Mehr Anfragen haben andere Ursachen als längere Antworten.
3. Wähle im Filtermenü die Messgröße und zeitliche Auflösung des Diagramms, um den Beginn der Veränderung zu erkennen. **Tokens** teilt jeden Balken in neue Eingabe, Eingabe aus dem Cache und Ausgabe; **Kosten** zeigt die erfassten Kosten neben den Kosten zu OpenRouter-Preisen.
4. Prüfe **Nutzung pro Team**, **Nutzung pro Projekt**, **Top-Assistenten**, **Top-Modelle** und **Nutzung pro Benutzer**. Wähle ein Team, ein Projekt, einen Assistenten oder ein Modell, um die ganze Seite darauf einzugrenzen. Entferne den Filterchip, um wieder mehr zu sehen.

Unter den Assistentennamen können auch Hilfsaufgaben wie die Erzeugung von Chattiteln stehen. Die Zahl der Anfragen entspricht daher nicht immer der Zahl gesendeter Nachrichten. Für die Sprachausgabe gibt es eine eigene Tabelle der Sprachmodelle.

**Nutzung pro Benutzer** ordnet jede Anfrage einer Person zu: dem Mitglied, das die Chatnachricht gesendet oder den Agentenlauf gestartet hat, auch über die REST-API oder den MCP-Endpoint. Ein API-Schlüssel, der einem Team, einem Projekt oder der Organisation gehört, hat eine eigene Zeile unter seinem Namen und zählt nicht als aktiver Benutzer. Läufe, die ein Zeitplan, ein Webhook oder ein Ereignis gestartet hat, haben keine Person dahinter. Ihre Nutzung erscheint als eine Zeile mit dem Namen **Automatisierungen (Trigger)**, die nicht als aktiver Benutzer zählt. In der Assistententabelle stehen ein Projekt-Agent und eine Automatisierung jeweils unter ihrem Namen. [So wird die Nutzung gezählt](/de/platform/admin/governance/usage-attribution) erklärt die Regel für jede Art von Arbeit.

## Sehen, was ein Team oder ein Projekt genutzt hat {#team-and-project-usage}

**Nutzung pro Team** und **Nutzung pro Projekt** nennen für jedes Team und jedes Projekt die Anfragen, die Eingabe- und Ausgabe-Tokens, die Kosten und die Kosten zu OpenRouter-Preisen. Wähle eine Zeile, um die ganze Seite nur für dieses Team oder Projekt zu sehen, mit den Assistenten, Modellen und Personen hinter seiner Nutzung. Das Team oder Projekt steht in der Adresse der Seite; du kannst den Link also einem anderen Admin schicken.

- **Die Zeile eines Teams** zählt, was seine Mitglieder genutzt haben, während sie im Team waren. Was jemand vor einem Teamwechsel genutzt hat, bleibt beim früheren Team. Wer in mehreren Teams ist, zählt in jedem, deshalb können die Zeilen zusammen mehr ergeben als die Gesamtzahl. **Kein Team** enthält die Nutzung von Personen ohne Team und von Arbeit, die niemand gestartet hat, etwa zeitgesteuerte Läufe.
- **Die Zeile eines Projekts** zählt die Chats, Agentenläufe und Automatisierungen des Projekts, egal wer sie angestoßen hat. Eine Automatisierung für mehrere Projekte zählt in jedem. **Ohne Projekt** enthält alles andere.

**Einstellungen > Metriken > Projekte** zeigt die Nutzung eines Projekts neben seinem Fortschritt; [Betriebsmetriken](/de/platform/admin/governance/operations-metrics#den-fortschritt-eines-projekts-pruefen) erklärt die Seite.

## Kosten zusammen mit Tokens lesen

Zwei Beträge stehen nebeneinander, weil sie verschiedene Fragen beantworten:

| Betrag | Was er dir sagt |
| --- | --- |
| **Kosten gesamt** | Was die Arbeit deine Organisation gekostet hat: der Betrag, den der Anbieter mit seiner Antwort gemeldet hat, sonst die Tokens zum Preis des Modells in diesem Moment. Arbeit über ein Abonnement oder die eigene Anmeldung eines Geräts kostet pro Aufruf nichts. |
| **Zu OpenRouter-Preisen** | Was dieselben Tokens in diesem Moment zu den Preisen von OpenRouter kosten, egal welcher Anbieter sie verarbeitet hat. Arbeit über Abonnements und Geräte zählt mit, du siehst also, was sie gekostet hätte. |

Ein Agent mit Claude Code, der über dein Claude-Abonnement arbeitet, bringt zum Beispiel Tokens, aber keine Kosten, und **Zu OpenRouter-Preisen** zeigt, was seine Arbeit ohne das Abonnement gekostet hätte. Eine Zeile unter den Karten fasst diesen Teil der Nutzung zusammen.

Eingabe und Ausgabe haben verschiedene Preise, ebenso die Eingabe, die der Anbieter aus seinem Prompt-Cache gelesen oder dort abgelegt hat. Tale berechnet jeden Teil für sich und jeden Modellaufruf nach der Länge seines eigenen Prompts, denn manche Modelle kosten bei langen Prompts mehr. **Eingabe aus dem Cache** zeigt, welcher Anteil der Eingabe aus dem Cache kam: Ein Lauf, der einen langen Prompt wiederverwendet, kann viele Eingabe-Tokens bei geringen Kosten zeigen.

Zwei weitere Zeilen erscheinen bei Bedarf unter den Karten. Die eine nennt die Tokens, für die OpenRouter keinen Preis hat; in den Beträgen zu OpenRouter-Preisen fehlen sie. Die andere nennt die Tokens, die Tale selbst geschätzt hat, weil ein Aufruf endete, bevor der Anbieter sie gemeldet hat.

Dienste wie die Sprachausgabe oder die Bildgenerierung können andere Abrechnungseinheiten haben. Die Tokenzahl allein erklärt deshalb nicht alle Kosten.

Ein Bild, das ein Agent erstellt hat, erscheint unter seinem Bildmodell in **Top-Modelle** und unter dem Agenten oder der Automatisierung in **Top-Assistenten**, mit einer Anfrage pro Bild und ohne Tokens. Als Kosten gilt der Betrag, den OpenRouter gemeldet hat, bei OpenAI der Listenpreis der Bild-Tokens, die OpenAI gemeldet hat. Eine Anfrage, die der Anbieter berechnet hat, ohne ein brauchbares Bild zu liefern, zählt ebenso.

Lies die Kosten als erfasste Anwendungsnutzung, nicht als Rechnung deines Anbieters. Rabatte, Guthaben, Steuern und Aufrufe außerhalb von Tale können den Vergleich beeinflussen. Eine angezeigte Null beweist nicht, dass der Anbieter nichts berechnet hat: Ein Gateway oder Modellserver, der weder Preise veröffentlicht noch einen Betrag meldet, wird ohne Kosten erfasst. Einen Betrag zu OpenRouter-Preisen haben seine Modelle trotzdem, sofern OpenRouter sie anbietet.

## Die Preise aktuell halten {#openrouter-prices}

Die letzte Zeile unter den Karten sagt, wann die Preise abgerufen wurden. Tale liest sie einmal täglich von OpenRouter und wendet sie ab dann auf jeden Aufruf an, auch bei der Prüfung von [Kostenlimits](/de/platform/admin/governance/policies-and-limits). Für ein Modell gilt der Preis seines eigenen Herstellers, nicht der des günstigsten Hosters. Bereits erfasste Nutzung behält die Beträge, mit denen sie erfasst wurde.

- Willst du die Preise sofort abrufen, etwa weil ein Hersteller sie geändert hat, wähle **Preise aktualisieren**.
- Schlägt ein Abruf fehl, gelten die bisherigen Preise weiter. Die Zeile sagt es, und Tale versucht es jede Stunde erneut.
- Sagt die Zeile, dass die automatische Aktualisierung ausgeschaltet ist, liest Tale von sich aus keine Preise; neuere kommen dann mit einer neuen Version von Tale. Das entscheidet der Betreiber mit [`MODEL_PRICE_REFRESH`](/de/self-hosted/configuration/environment-reference#model-prices).

## Auf eine Budgetwarnung reagieren

Wähle für die Untersuchung denselben Zeitraum und die betroffene Aufgabe. Finde das Team, das Projekt, die Person, den Assistenten oder das Modell hinter dem Anstieg. Entscheide dann, ob du den Ablauf änderst, ein anderes Modell wählst oder unter [Richtlinien und Limits](/de/platform/admin/governance/policies-and-limits) eine Obergrenze anpasst.

Prüfe die [Feedback-Analyse](/de/platform/admin/governance/feedback-analytics), bevor du ein Modell allein wegen der Kosten wechselst. Geringere Ausgaben helfen nur, wenn die Ergebnisse die Aufgabe weiterhin erfüllen.

## Fehlende Historie verstehen

Die Diagramme zeigen die Nutzungsdaten, die Tale noch aufbewahrt. Organisations- und Deployment-Einstellungen bestimmen, wie weit die Historie reicht; eine allgemeine Garantie von 365 Tagen gibt es nicht. Prüfe Zeitraum, Filter und Aufbewahrung des Nutzungsprotokolls, wenn erwartete Aktivität fehlt. Der Zug eines Agenten erscheint etwa eine Minute nach seinem Ende.

Eingaben aus dem Cache, Teams, Projekte und OpenRouter-Preise werden erst seit der Version von Tale erfasst, die sie eingeführt hat. Reicht der Zeitraum weiter zurück, nennt eine Zeile unter den Karten das Datum. Ältere Nutzung zählt bei den Teams, in denen die Person heute ist, und zu OpenRouter-Preisen mit dem, was sie gekostet hat; ein Projektfilter lässt sie weg.

Lassen sich die Metriken nicht laden, sagt die Seite das und bietet **Erneut versuchen** an, statt Nullen oder leere Tabellen zu zeigen. Zeitraum und Filter bleiben, wie du sie gewählt hast. Schlägt eine Aktualisierung fehl, bleiben die bereits angezeigten Zahlen stehen, mit dem Hinweis, dass sie womöglich veraltet sind. Scheitert **Erneut versuchen** immer wieder, bitte den Bereitstellungsbetreiber zu prüfen, ob die Dienste von Tale laufen.
