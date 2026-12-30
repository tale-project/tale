---
title: Läufe und Projekte
description: Sieh, ob Agenten und Automatisierungen ihre Läufe abschließen und was jedes Projekt erledigt hat, wie lange es gedauert hat und wie viel KI es genutzt hat.
---

Unter **Einstellungen > Metriken** gibt es zwei Seiten für die Arbeit, die ohne Chat läuft: **Läufe** zeigt, wie die Läufe von Agenten und Automatisierungen ausgegangen sind, und **Projekte**, wie die Aufgaben deiner Projekte vorankommen. Beide sind für Admins und Inhaber. [Metriken](/de/platform/admin/governance/metrics) erklärt den Zeitraum, den Filter und den PDF-Bericht, die auf allen Metrik-Seiten gleich funktionieren.

<Frame caption="Einstellungen > Metriken > Läufe: die Läufe von Agenten und von Automatisierungen mit Erfolgsquote und Dauer, die Läufe pro Tag und die Zahlen jedes Agenten.">

![Die Läufe-Seite für die letzten 30 Tage. Eine Kartenreihe zeigt die Läufe der Agenten mit Erfolgsquote, erreichten Zeitlimits und typischer Dauer, eine zweite dasselbe für die Automatisierungen. Das Diagramm teilt die Läufe jedes Tages nach ihrem Ausgang auf, und die Tabelle darunter führt die Agenten auf.](/images/platform/metrics-runs.webp)

</Frame>

## Agentenläufe beobachten {#harness-runden-beobachten}

Ein Agentenlauf ist ein Stück Arbeit, das eine Agent-Laufzeit wie Claude Code oder Codex in der Sandbox ausführt: Ein [Projektagent](/de/platform/projects/project-agents) arbeitet an einer Aufgabe, oder eine Automatisierung führt einen Agent-Schritt aus. Er zählt an dem Tag, an dem er begonnen hat, sobald er beendet ist. Ein Lauf, der auf eine Antwort oder auf Platz in der Sandbox wartet, zählt noch nicht.

| Kennzahl | Was sie misst |
| --- | --- |
| **Läufe** | Die beendeten Läufe und wie viele davon Tale nach einer Unterbrechung fortgesetzt hat. |
| **Erfolgsquote** | Der Anteil der Läufe, die erfolgreich waren. Läufe, die jemand gestoppt hat, zählen nicht mit. |
| **Zeitlimit erreicht** | Die Läufe, die endeten, weil ihr Zeitlimit erreicht war, und wie viele jemand gestoppt hat. |
| **Typische Dauer** | Die Hälfte der Läufe war schneller. Die Zeile darunter nennt die Zeit, in der 95 % fertig waren. |

Unter **Hinter den Zahlen** zeigt **Agenten**, welcher Agent scheitert, und **Agent-Laufzeiten**, ob die Läufe einer Laufzeit öfter an ihr Zeitlimit stoßen als die einer anderen. Wähle eine Zeile, um die Seite darauf einzugrenzen. [Eine Agent-Laufzeit wählen](/de/platform/agents/harnesses) erklärt, wie jede Agent-Laufzeit arbeitet, und [Sandbox-Kapazität verwalten](/de/platform/admin/sandboxes), wo ihre Kapazität festgelegt wird.

## Automatisierungsläufe verfolgen

Die zweite Kartenreihe zählt die Live-Läufe deiner Automatisierungen. Testläufe erscheinen im Tab **Läufe** der jeweiligen Automatisierung, aber nicht hier. Noch nicht beendete Läufe zählen unter **Läufe**, aber nicht bei der **Erfolgsquote**.

Schalte das Diagramm auf **Automatisierungen**, um die Tage zu sehen, an denen Läufe fehlgeschlagen sind. Sortiere die Tabelle **Automatisierungen** nach **Fehlgeschlagen**, öffne eine Automatisierung über ihre Zeile und finde im Tab **Läufe** die Node, die fehlgeschlagen ist; [Automatisierungsläufe prüfen und Fehler beheben](/de/platform/automations/execution-logs) führt dich durch.

Der Lauf einer Automatisierung hat selbst weder Agent-Laufzeit noch KI-Anbieter noch Modell. Filterst du nach einem davon, fallen die Zahlen der Automatisierungen weg. Willst du wissen, was eine Automatisierung bei einem Anbieter genutzt hat, grenze die Seite [Nutzung](/de/platform/admin/governance/usage-analytics) auf beide ein.

## Den Fortschritt eines Projekts prüfen

**Projekte** führt jedes Projekt mit den erledigten Aufgaben, ihrer Dauer und der genutzten KI auf. Wähle ein Projekt, um seine eigenen Zahlen zu sehen; **Alle Projekte** führt zurück.

<Frame caption="Ein Projekt unter Einstellungen > Metriken > Projekte: seine Aufgaben, wie oft Menschen eingreifen mussten, was es an KI genutzt hat und die erstellten und erledigten Aufgaben.">

![Die Zahlen eines Projekts für die letzten 30 Tage. Acht Karten zeigen die erledigten und erstellten Aufgaben, die durchschnittliche Durchlaufzeit, die Agentenläufe, die Eingriffe von Menschen, die Tokens, die Kosten und die Kosten zu OpenRouter-Preisen. Das Diagramm darunter zeigt die an jedem Tag erstellten und erledigten Aufgaben.](/images/platform/metrics-project.webp)

</Frame>

| Kennzahl | Was sie misst |
| --- | --- |
| **Erledigte Aufgaben** | Aufgaben, die im Zeitraum **Erledigt** erreicht haben, und wie viele davon einem Agenten zugewiesen sind. |
| **Erstellte Aufgaben** | Aufgaben, die im Zeitraum erstellt wurden. |
| **Ø Durchlaufzeit** | Die Zeit vom Beginn der Arbeit an einer Aufgabe, bis sie erledigt war. Eine Aufgabe, die **In Bearbeitung** übersprungen hat, hat keine Durchlaufzeit. |
| **Agentenläufe** | Die Läufe der Agenten des Projekts, die im Zeitraum begonnen haben, und wie viele davon fehlgeschlagen sind. |
| **Eingriffe von Menschen** | Prüfungen, die eine Aufgabe zurückgegeben haben, und Fragen, die ein Agent gestellt hat, bezogen auf die Agentenläufe. |
| **Tokens**, **Kosten**, **Zu OpenRouter-Preisen** | Was alle Chats, Agentenläufe und Automatisierungen des Projekts genutzt haben. [Kosten zusammen mit Tokens lesen](/de/platform/admin/governance/usage-analytics#kosten-zusammen-mit-tokens-lesen) erklärt die beiden Beträge. |

Das Diagramm zeigt die erstellten und erledigten Aufgaben; schalte es um auf **Offene Aufgaben** für das Board am Ende jedes Tages, auf **Durchlaufzeit** oder auf **KI-Tokens**.

Ob eine erledigte Aufgabe für die Agenten zählt, hängt davon ab, wem sie jetzt zugewiesen ist, nicht davon, wer sie auf **Erledigt** gesetzt hat. Auch vergangene Tage ändern sich, wenn jemand eine Aufgabe später einem Agenten zuweist. Eine Aufgabe, die direkt als **Erledigt** erstellt wurde, zählt als erstellt, nicht als erledigt.

Steigen die **Eingriffe von Menschen** bei gleicher Zahl von Läufen, schicken Menschen mehr Arbeit zurück oder Agenten stellen mehr Fragen. Bei zurückgeschickter Arbeit lies die Aufgaben in der Prüfung, bevor du die Anweisungen eines Agenten unter [Projektagenten](/de/platform/projects/project-agents) änderst. Bei Fragen lies die Läufe der Automatisierung, die sie gestellt hat.

Hat ein Projekt mehr Verlauf, als Tale auf einmal zusammenzählen kann, sagt ein Hinweis, dass die Zahlen mindestens so hoch sind. Wähle dann einen kürzeren Zeitraum.
