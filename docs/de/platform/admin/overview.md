---
title: Administration
description: Richte Zugänge, KI-Dienste, Sicherheit und Organisationseinstellungen ein.
---

In den Organisationseinstellungen legst du fest, wer Tale nutzen darf, welche Dienste verfügbar sind und wie die Organisation mit Arbeit und Daten umgeht. Beginne mit der Aufgabe, die gerade ansteht. Nicht jeder Bereich muss eingerichtet sein, bevor dein Team loslegen kann.

<Video src="/videos/de/tutorials/ep9-governance/ep9-governance.de.mp4" poster="/videos/de/tutorials/ep9-governance/ep9-governance.de.webp" captions="/videos/de/tutorials/ep9-governance/ep9-governance.de.vtt" lang="de" title="Episode 9 — Richtlinien, Kosten & Vertrauen" caption="Episode 9 — Richtlinien, Kosten & Vertrauen (3:31)">

</Video>

## Eine Organisation einrichten

1. [Füge Mitglieder hinzu und wähle ihre Rollen](/de/platform/admin/members-and-roles). Vergib die Rechte, die ihre Arbeit erfordert.
2. [Erstelle Teams](/de/platform/admin/teams), wenn mehrere Personen denselben Zugang zu Projekten oder Konversationen brauchen.
3. [Verbinde einen KI-Anbieter](/de/platform/admin/providers), damit Chats und Agenten Modelle verwenden können.
4. [Hinterlege Zugangsdaten für Connectors](/de/platform/admin/connectors), deren Dienste deine Workflows benötigen.

Inhaber und Admins verwalten die Organisationseinstellungen. Entwickler erreichen die technischen Einstellungen für Integrationen, können aber keine Mitglieder verwalten und nicht den gesamten Richtlinienbereich öffnen. Persönliche Kontoeinstellungen sind davon getrennt.

## Die passende Einstellung finden

| Du möchtest… | Öffne… |
| --- | --- |
| Standardmodelle festlegen oder die Modellauswahl begrenzen | [Modelle](/de/platform/admin/governance/content-models) |
| Nutzung, Uploads oder Aufbewahrung begrenzen | [Richtlinien und Limits](/de/platform/admin/governance/policies-and-limits) |
| Nachrichten filtern und organisationsweite Anweisungen festlegen | [Schutzregeln](/de/platform/admin/governance/guardrails) |
| Aktionen oder Ausgaben untersuchen | [Audit-Protokolle](/de/platform/admin/governance/audit-logs) oder [Nutzungsmetriken](/de/platform/admin/governance/usage-analytics) |
| Fehlschlagende Chat-Antworten, Agentenläufe oder Automatisierungsläufe finden | [Chat-Metriken](/de/platform/admin/governance/chat-metrics) oder [Läufe und Projekte](/de/platform/admin/governance/operations-metrics) |
| Nutzung, Kosten und Ergebnisse eines Monats oder eines anderen Zeitraums berichten | [Metriken](/de/platform/admin/governance/metrics) |
| Aufbewahrte Daten wiederherstellen oder vor dem Löschen schützen | [Papierkorb](/de/platform/admin/governance/trash) oder [Aufbewahrungssperre](/de/platform/admin/governance/legal-hold) |
| Eine Löschanfrage bearbeiten | [Betroffenenanfragen](/de/platform/admin/governance/data-subject-requests) |
| Die Organisation umbenennen, die Standardsprache ihrer Agenten festlegen oder sie löschen | [Organisationseinstellungen](/de/platform/admin/organization) |

## Anmeldung, Integrationen und Darstellung

Richte [Enterprise SSO](/de/platform/admin/enterprise-sso) für deinen Identitätsanbieter und [Zwei-Faktor-Authentifizierung](/de/platform/admin/two-factor-authentication) zum Schutz der Konten ein. [API-Schlüssel](/de/platform/admin/api-keys) ermöglichen Software den Zugriff auf Tale; ein Coding-Agent kann sich auch selbst anmelden, und [Verbundene Agenten](/de/platform/admin/connected-agents) zeigt diese Verbindungen. Ein Coding-Agent, der auf einem der beiden Wege verbunden ist, kann viele dieser Einstellungen selbst ändern, im Rahmen der Rolle der Person, deren Schlüssel er nutzt oder die ihn angemeldet hat; welche, steht unter [Einstellungen über MCP](/de/develop/mcp-settings).

Unter [Branding](/de/platform/admin/branding) änderst du Logo und Farben der Organisation. [Sandboxes](/de/platform/admin/sandboxes) zeigt Ausführungskapazität und Limits für die einzelnen Aufgabenarten; mit [Sandbox-Geräten](/de/platform/admin/sandbox-devices) laufen die Sandboxes deiner Organisation auf eigenen Rechnern. Wie ein Projekt-Agent diese Ressourcen nutzen darf, erklärt [Agenten aus Administrationssicht](/de/platform/admin/agents).

Nach einem Update zeigt dir [Was gibt es Neues?](/de/platform/admin/changelog), welche Änderungen für dein Team relevant sind.
