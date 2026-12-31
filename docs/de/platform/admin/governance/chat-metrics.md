---
title: Chat-Metriken
description: Finde fehlgeschlagene und zurückgehaltene Antworten, sieh, wie sie bewertet wurden, und lies, was deine Guardrails erkannt haben.
---

Öffne als Admin oder Inhaber **Einstellungen > Metriken > Chats**, wenn jemand fehlgeschlagene oder verweigerte Antworten meldet oder wenn du wissen willst, welcher Assistent und welches Modell am meisten helfen. [Metriken](/de/platform/admin/governance/metrics) erklärt den Zeitraum, den Filter und den PDF-Bericht, die auf allen Metrik-Seiten gleich funktionieren.

<Frame caption="Einstellungen > Metriken > Chats: Antworten, Fehlschläge, Bewertungen und Guardrail-Ereignisse, die Antworten pro Tag und die Zahlen jedes Assistenten.">

![Die Chats-Seite für die letzten 30 Tage. Vier Karten zeigen die Antworten, den Anteil der fehlgeschlagenen, den Anteil hilfreicher Bewertungen und die Guardrail-Ereignisse. Das Diagramm teilt die Antworten jedes Tages in beantwortete, fehlgeschlagene und zurückgehaltene, und die Tabelle darunter vergleicht die Assistenten.](/images/platform/metrics-chats.webp)

</Frame>

## Fehlgeschlagene und zurückgehaltene Antworten finden {#failed-replies}

**Antworten** zählt jede Antwort eines Assistenten im Zeitraum, **Fehlgeschlagene Antworten** den Anteil, der mit einem Fehler endete. Das Diagramm teilt jeden Balken in **Beantwortet**, **Fehlgeschlagen** und **Von einem Guardrail zurückgehalten**. So siehst du, wann ein Problem begonnen hat.

1. Öffne unter **Hinter den Zahlen** die Tabelle **Fehler**. Sie gruppiert die Fehlschläge nach ihrer Ursache, zum Beispiel **Ratenlimit**, **Modell nicht gefunden**, **Guthaben aufgebraucht** oder **Nutzungslimit erreicht**.
2. Öffne **Modelle** und **Assistenten**, um zu sehen, ob die Fehlschläge zu einem davon gehören. Wähle eine Zeile, um die Seite darauf einzugrenzen.
3. Lies unter **Neueste Fehler** die letzten Fehlschläge, jeweils mit Modell und Assistent.

Die Ursache verrät, was du als Nächstes prüfst: die Zugangsdaten eines Anbieters oder sein Kontingent unter [KI-Anbieter](/de/platform/admin/providers), die Verfügbarkeit eines Modells unter [Modelle](/de/platform/admin/governance/content-models) oder eine Budgetregel unter [Richtlinien und Limits](/de/platform/admin/governance/policies-and-limits).

**Chat-Assistent** steht für die Antworten von Tales eigenem Assistenten; ein Projektagent, der in den Chats eines Projekts antwortet, hat eine eigene Zeile.

## Sehen, was die Guardrails erkannt haben {#guardrails}

**Guardrail-Ereignisse** zählt, was deine [Guardrails](/de/platform/admin/governance/guardrails) erkannt, blockiert oder nicht prüfen konnten, und sagt, wie viele der Ereignisse eine Nachricht blockiert haben. Eine Nachricht kann mehrere Ereignisse auslösen. Schalte das Diagramm auf **Guardrails**, um Erkennungen, Blockierungen und fehlgeschlagene Prüfungen im Verlauf zu sehen, und öffne unter **Hinter den Zahlen** die Tabelle **Guardrails**, um zu sehen, von welchem sie stammen.

Ein Guardrail-Ereignis hält weder den KI-Anbieter noch das Modell fest. Filterst du nach einem davon, fallen die Zahlen der Guardrails weg.

## Die Bewertungen lesen {#ratings}

Eine Antwort lässt sich mit Daumen hoch oder runter bewerten, auf Wunsch mit einem Kommentar. **Als hilfreich bewertet** ist der Anteil der Bewertungen mit Daumen hoch. Achte darauf, wie viele Bewertungen dahinterstehen: Ein einzelner Daumen hoch sagt weniger aus als viele zu den Aufgaben, die ein Modell wirklich erledigt. Bewerten ist freiwillig, eine unbewertete Antwort ist deshalb weder gut noch schlecht.

- Schalte das Diagramm auf **Bewertungen**, um zu sehen, wann sich die Meinung geändert hat, etwa nachdem du ein anderes Modell gewählt hast.
- Vergleiche **Hilfreich** in den Tabellen der Assistenten und Modelle.
- Lies unter **Neueste Bewertungen** die Kommentare. **Mit Kommentar** blendet die Bewertungen ohne Kommentar aus.

Tale ordnet jede Bewertung der Antwort selbst zu: dem Modell und dem Anbieter, die geantwortet haben, und dem Assistenten, unter dem die Unterhaltung zum Zeitpunkt der Bewertung lief. Nach einem Assistentenwechsel zählt eine Bewertung einer früheren Antwort also für den neuen. Bewertungen lassen sich ändern oder zurückziehen, und die Seite zeigt den aktuellen Stand, nicht jeden Klick.

## Zwei Modelle vergleichen {#comparisons}

Im [Arena-Modus](/de/platform/chat/arena-mode) stehen zwei Antworten nebeneinander, und man wählt die bessere. **Vergleiche** unter **Hinter den Zahlen** führt jedes Modellpaar mit seinem Ergebnis auf, dazu die Unentschieden und die Runden, in denen beide Antworten schlecht waren. Vergleiche Gleiches mit Gleichem: Ein Sieg gegen ein Modell macht ein Modell nicht besser als alle anderen. Urteile über zwei Kopien desselben Modells zählen nicht mit; eine Zeile unter der Tabelle nennt ihre Zahl.

<Tip>

Sieh dir auch [Nutzung und Kosten](/de/platform/admin/governance/usage-analytics) an, bevor du ein Modell wechselst. Ein Modell kann pro Anfrage günstiger sein und trotzdem mehr Versuche brauchen, bis eine brauchbare Antwort entsteht.

</Tip>
