---
title: API-Schlüssel
description: Erstelle, prüfe, rotiere und widerrufe Zugangsdaten für Software, die Tale aufruft.
---

Erstelle einen API-Schlüssel, wenn ein Skript oder Dienst die REST-API von Tale aufrufen soll. Ein Schlüssel, den du für dich selbst erstellst, gehört dir, nicht der Organisation, auf deren Einstellungsseite er entstand: Er handelt in deinem Namen, verwendet deine aktuellen Rechte und gilt in jeder deiner Organisationen, [in der du einen Schlüssel haben darfst](#where-your-key-works), [nach einer Anmeldung über SSO](#your-key-after-sso) nur in dieser einen. Eine REST-Anfrage nennt die angesprochene Organisation im Header `X-Organization-Slug`; gehört der Inhaber nur einer Organisation an, darf er entfallen. Inhaber, Admins und Entwickler verwalten ihre Schlüssel unter **Einstellungen > API > REST**, ebenso ein Mitglied, dem ein Admin eine Kompetenz zugewiesen hat, die mit einem Schlüssel genutzt wird: **Modelle über die API aufrufen**, **Benachrichtigungen exportieren** oder **Für ein anderes Mitglied handeln**. Allen anderen verweigert Tale einen neuen Schlüssel mit `403 API_KEY_CREATE_FORBIDDEN`.

Inhaber und Admins können auch einen Schlüssel für ein anderes Mitglied, ein Team, ein Projekt oder die Organisation selbst erstellen. Ein solcher Schlüssel gilt nur in dieser einen Organisation; [Einen Schlüssel für andere erstellen](#create-a-key-for-someone-else) erklärt, als wer er handelt und was er erreicht. Ein Mitglied, für das ein Admin einen Schlüssel erstellt hat, findet ihn ebenfalls unter **Einstellungen > API > REST**.

<Frame caption="Einstellungen > API > REST — wo Schlüssel erstellt, rotiert und widerrufen werden.">

![Im Dialog zum Erstellen eines API-Schlüssels legst du vor der Erstellung einen Namen, die Zugehörigkeit des Schlüssels und die Gültigkeitsdauer fest.](/images/get-started/settings-api-keys.webp)

</Frame>

## Einen Schlüssel erstellen

1. Wähle **API-Schlüssel erstellen**.
2. Gib unter **Schlüsselname** einen Namen ein, der den aufrufenden Dienst erkennen lässt, etwa `Abrechnungssynchronisation` oder `Dokumentimport`.
3. Wähle als Inhaber oder Admin unter **Gehört zu**, für wen der Schlüssel ist. Voreingestellt ist **Dir**, [nach einer Anmeldung über SSO](#your-key-after-sso) als **Dir — nur diese Organisation**; die übrigen Möglichkeiten beschreibt [Einen Schlüssel für andere erstellen](#create-a-key-for-someone-else).
4. Wähle die **Ablaufzeit**: 7, 30 oder 90 Tage, ein Jahr, **Eigenes Datum** oder nie. Voreingestellt sind 30 Tage; unter dem Feld steht, an welchem Tag der Schlüssel abläuft. Mit **Eigenes Datum** wählst du diesen Tag im Kalender **Ablaufdatum**, unter den verfügbaren Tagen. Ein Schlüssel mit Ablaufdatum muss mindestens 24 Stunden und höchstens 365 Tage gültig sein. Nach einer Zeitumstellung kann der früheste verfügbare Tag später als morgen liegen.
5. Erstelle den Schlüssel und kopiere den geheimen Wert in den vorgesehenen sicheren Schlüsselspeicher des Dienstes, bevor du die Bestätigung schließt.

Der vollständige Wert wird nur einmal angezeigt. Später siehst du in der Tabelle nur ein maskiertes Fragment, wem der Schlüssel gehört, das Ablaufdatum, das Erstellungsdatum und die letzte Nutzung. Die Liste enthält deine eigenen Schlüssel und die Schlüssel, die ein Admin in dieser Organisation für dich erstellt hat; Inhaber und Admins sehen zusätzlich jeden Schlüssel, der hier für ein Mitglied, ein Team, ein Projekt oder die Organisation erstellt wurde, auch die Schlüssel, die Mitglieder nach einer Anmeldung über SSO für sich selbst erstellt haben. Unter **Gehört zu** zeigt der Schlüssel eines Teams, eines Projekts oder der Organisation die Rolle, als die er handelt, und ein für ein Mitglied erstellter Schlüssel, wer ihn erstellt hat.

Inhaber und Admins können über der Tabelle auch **Alle Schlüssel dieser Organisation** wählen. Die Liste enthält dann zusätzlich die Schlüssel, die Mitglieder nach einer Anmeldung mit Passwort für sich selbst erstellt haben und die hier gelten, weil sie Mitglieder sind. Jeder trägt die Markierung **Persönlicher Schlüssel** und zeigt unter **Gehört zu** Namen und E-Mail-Adresse seines Inhabers. Ein solcher Schlüssel gilt auch in den anderen Organisationen seines Inhabers, und seine letzte Nutzung kann dort gewesen sein; **Zuletzt verwendet** zeigt deshalb **Nicht verfügbar**. Die Zeile bietet keinen Widerruf an: Das kann nur der Inhaber. Ein deaktivierter oder abgelaufener Schlüssel, der Schlüssel eines deaktivierten oder ehemaligen Mitglieds und die eigenen Schlüssel eines Mitglieds, das hier [blockiert](#block-a-members-own-key) ist, erscheinen nicht, da sie hier nicht handeln können; blockierte Schlüssel bleiben unter **Persönliche API-Schlüssel** dieses Mitglieds, wo du die Blockierung aufhebst. Deine eigenen Schlüssel bleiben aufgeführt, jeder hier blockierte mit der Markierung **In dieser Organisation blockiert**.

<Warning>

Wer einen Schlüssel besitzt, kann mit den Rechten seines Inhabers handeln. Halte ihn aus Quellcode, Chatnachrichten, Screenshots und Protokollen heraus. Nutze ein Konto mit genau den Zugriffsrechten, die die Integration braucht.

</Warning>

## Wo dein Schlüssel funktioniert {#where-your-key-works}

Jede Organisation entscheidet selbst, wer dort einen Schlüssel haben darf. Ein Schlüssel, den du für dich selbst erstellt hast, funktioniert in einer Organisation, solange du dort Inhaber, Admin oder Entwickler bist oder dir ein Admin dort **Modelle über die API aufrufen**, **Benachrichtigungen exportieren** oder **Für ein anderes Mitglied handeln** zugewiesen hat. Deine Rolle oder Zuweisung in einer anderen Organisation zählt nicht: Bist du in einer Organisation Admin und in einer zweiten Mitglied ohne eine solche Zuweisung, funktioniert der Schlüssel nur in der ersten.

Überall sonst lehnt Tale die Anfragen des Schlüssels mit `403 API_KEY_NOT_ADMITTED` ab, bei der REST-API, dem MCP-Server und den Modell-Endpunkten. REST-API und MCP-Server nennen dabei auch die Organisationen, in denen der Schlüssel funktioniert. Bitte einen Admin der Organisation, die ihn abgelehnt hat, um die Rolle oder die [Kompetenz](/de/platform/admin/governance/competences); derselbe Schlüssel funktioniert dann ab der nächsten Anfrage. Verlierst du die Rolle oder die Zuweisung, lehnt Tale dort schon die nächste Anfrage ab.

Schlüssel, die ein Inhaber oder Admin für ein Mitglied, ein Team, ein Projekt oder die Organisation erstellt hat, sind davon nicht betroffen.

## Dein Schlüssel nach einer Anmeldung über SSO {#your-key-after-sso}

Eine Anmeldung über das SSO deiner Organisation, über ihren authentifizierenden Proxy oder mit einem Passkey, den du bei einer solchen Anmeldung hinzugefügt hast, gilt nur für diese eine Organisation. Ein Schlüssel, den du in einer solchen Sitzung für dich selbst erstellst, funktioniert deshalb nur in dieser Organisation: Unter **Gehört zu** steht **Dir — nur diese Organisation**, der Schlüssel handelt in deinem Namen mit deiner aktuellen Rolle dort und braucht keinen `X-Organization-Slug`. Er funktioniert, solange du aktives Mitglied bist und dort [einen Schlüssel haben darfst](#where-your-key-works), endet, wenn du die Organisation verlässt, und teilt sich wie jeder deiner Schlüssel dein Kontingent an Anfragen. Du widerrufst ihn unter **Einstellungen > API > REST**; dort sehen ihn auch die Inhaber und Admins der Organisation und können ihn widerrufen, nur kann ein Admin den Schlüssel eines Inhabers nicht widerrufen. Sein Erstellen und sein Widerruf werden nur in dieser Organisation protokolliert. Eine solche Sitzung erstellt nie einen Schlüssel, der in mehreren Organisationen gilt, und kann einen früher erstellten nicht widerrufen: Melde dich dafür mit deinem Passwort an, falls dein Konto eines hat.

## Einen Schlüssel für andere erstellen {#create-a-key-for-someone-else}

Inhaber und Admins wählen unter **Gehört zu**, für wen ein neuer Schlüssel ist:

- **Einem anderen Mitglied**: Der Schlüssel handelt als dieses Mitglied, mit dessen aktueller Rolle und dessen Teams, nur in dieser Organisation, und seine Nutzung zählt für die Grenzen des Mitglieds. Du kannst ein Mitglied wählen, dessen Rolle unter deiner liegt; lässt die Auswahl **Mitglied** jemanden aus, sagt sie, warum. Der Schlüssel funktioniert nur, solange du Inhaber oder Admin über diesem Mitglied bleibst: Er hört auf, wenn du gehst, diese Rolle verlierst oder das Mitglied deine Rolle erreicht. Das Mitglied wird benachrichtigt, sieht den Schlüssel in seiner Liste und kann ihn widerrufen. Gib ihm den geheimen Wert über einen sicheren Kanal weiter.
- **Einem Team**, **Einem Projekt** oder **Der Organisation**: Der Schlüssel gehört diesem Team, diesem Projekt oder der Organisation statt einer Person und funktioniert weiter, wenn du gehst. Er handelt mit der Rolle, die du unter **Handelt als** wählst: Mitglied, Redakteur oder Entwickler, Admin nur beim Schlüssel der Organisation. Die Rolle kann nicht höher sein als deine eigene.

<Frame caption="Ein Schlüssel der Organisation selbst handelt mit der Rolle, die unter Handelt als gewählt ist.">

![Der Dialog zum Erstellen eines API-Schlüssels für einen Schlüssel, der der Organisation selbst gehört, als Entwickler handelt und nach 30 Tagen abläuft.](/images/platform/settings-api-keys-organization.webp)

</Frame>

| Ein Schlüssel | Erreicht |
| --- | --- |
| eines Teams | Was ein Mitglied dieses Teams mit der gewählten Rolle erreicht: die Projekte, Dokumente und den Posteingang des Teams sowie alles, was die Organisation mit allen Mitgliedern teilt |
| eines Projekts | Nur dieses Projekt: die Routen unter `/api/v1/projects/{projectId}`, `GET /api/v1/projects`, das nur dieses Projekt auflistet, `GET /api/v1/me` und die Modell-Endpunkte. Jede andere Route antwortet mit `403 API_KEY_SCOPE_FORBIDDEN`. Über den Chat-Assistenten liest er die Dateien und Aufgaben seines Projekts, aber keine Kontakte, Produkte, Websites und keinen Posteingang der Organisation |
| der Organisation | Was ein Mitglied mit der gewählten Rolle in der ganzen Organisation erreicht |

Diese Schlüssel brauchen keinen `X-Organization-Slug`; ein Header, der eine andere Organisation nennt, wird mit `403 ORG_FORBIDDEN` beantwortet. Ein Schlüssel endet mit dem, dem er gehört: Verlässt sein Mitglied die Organisation oder wird sein Team oder Projekt gelöscht, wird er widerrufen, und das Audit-Log hält den Grund fest; wird die Organisation gelöscht, werden ihre Schlüssel mit ihr gelöscht.

## Den Aufruf prüfen

Führe die authentifizierte Anfrage aus dem [API-Schnellstart](/de/get-started/developers) aus. Prüfe die zurückgegebene Identität und Organisation, bevor du Daten schreibst oder importierst. Kontrolliere anschließend **Zuletzt verwendet** in der Schlüsseltabelle.

Eine erfolgreiche Anmeldung erlaubt nicht automatisch den Zugriff auf jede Ressource. Projektfreigaben und die aktuelle Rolle des Schlüsselinhabers gelten weiterhin. Unterscheide anhand der API-Fehlermeldung zwischen einem abgelaufenen oder widerrufenen Schlüssel und fehlenden Ressourcenrechten.

## Ohne Unterbrechung rotieren

1. Erstelle vor Ablauf des alten Schlüssels einen Ersatz. Wann er abläuft, zeigt die Spalte **Läuft ab**.
2. Aktualisiere den sicheren Schlüsselspeicher des aufrufenden Dienstes. Starte ihn neu oder lade seine Konfiguration neu, falls erforderlich.
3. Prüfe eine authentifizierte Anfrage mit dem neuen Schlüssel.
4. Widerrufe den alten Schlüssel erst, wenn alle abhängigen Aufrufer umgestellt sind.

Tale rotiert Schlüssel nicht automatisch. Erstellen und Widerrufen erfolgen in dieser Oberfläche, nicht über `/api/v1`. Ein Aufrufer kann Name und Ablaufzeit seines Schlüssels mit `GET /api/v1/me` auslesen und die verantwortliche Person rechtzeitig benachrichtigen.

## Einen Schlüssel widerrufen

Öffne das Zeilenmenü, wähle **Schlüssel widerrufen** und bestätige. Weitere Anfragen können sich mit diesem Schlüssel nicht mehr authentifizieren, auch Aufrufe der Modell-Endpunkte; eine Antwort, die bereits gestreamt wird, läuft zu Ende. Der Widerruf ist endgültig. Erstelle einen neuen Schlüssel, falls du den falschen widerrufen hast. Das Erstellen und das Widerrufen eines Schlüssels hinterlassen je einen Eintrag im Audit-Log unter **Einstellungen > Richtlinien > Protokolle**, und zwar in jeder Organisation, der du angehörst.

Inhaber und Admins können jeden Schlüssel widerrufen, der hier für ein Mitglied, ein Team, ein Projekt oder die Organisation erstellt wurde, und ein Mitglied die Schlüssel, die ein Admin für es erstellt hat. Die eigenen Schlüssel eines Mitglieds, die **Alle Schlüssel dieser Organisation** aufführt, widerruft nur das Mitglied selbst, außer einen [nach einer Anmeldung über SSO](#your-key-after-sso) erstellten: Er gehört wie ein für das Mitglied erstellter Schlüssel zu dieser Organisation. Um die übrigen nur in dieser Organisation zu stoppen, [blockiere sie](#block-a-members-own-key); um dem Mitglied den Zugang hier ganz zu nehmen, deaktiviere oder entferne es. Ein solcher Schlüssel wird nur in seiner Organisation verwaltet: Sein Erstellen und sein Widerruf werden dort protokolliert, mit der Person, die ihn erstellt oder widerrufen hat.

Ein altes Datum unter **Zuletzt verwendet** reicht allein nicht als Grund zum Widerruf. Ein monatlicher Auftrag oder ein Wiederherstellungsverfahren kann längere Zeit ungenutzt bleiben. Prüfe zuerst den Dienst, den der Name bezeichnet.

## Die eigenen Schlüssel eines Mitglieds blockieren {#block-a-members-own-key}

Der eigene Schlüssel eines Mitglieds gilt in jeder seiner Organisationen, [in der es einen Schlüssel haben darf](#where-your-key-works). Inhaber und Admins können alle eigenen Schlüssel eines Mitglieds nur in dieser Organisation stoppen: Öffne unter **Einstellungen > Mitglieder** das Zeilenmenü des Mitglieds und wähle **Persönliche API-Schlüssel**. Der Dialog listet die eigenen Schlüssel des Mitglieds, die noch gültig sind, jeweils mit **Funktioniert hier** oder **Hier blockiert**. Über der Liste steht, ob das Mitglied hier blockiert ist. Wähle dort **Blockieren**, auch wenn die Liste leer ist, und bestätige mit **Alle Schlüssel blockieren**. Die Blockierung gilt für das Mitglied, nicht für einen einzelnen Schlüssel: Sie erfasst jeden Schlüssel, den es für sich selbst erstellt hat, auch einen [nach einer Anmeldung über SSO](#your-key-after-sso) erstellten und jeden, den es später erstellt. Die nächste Anfrage mit einem dieser Schlüssel an diese Organisation wird mit `403 API_KEY_BLOCKED` abgelehnt. In den anderen Organisationen des Mitglieds gilt die Blockierung nicht; seine persönlichen Schlüssel funktionieren dort weiter.

Solange die Blockierung besteht, kann das Mitglied in dieser Organisation auch für niemand anderen und nichts anderes einen Schlüssel erstellen. Schlüssel, die es früher für andere erstellt hat, funktionieren weiter; widerrufe die, die du nicht mehr willst. Die Blockierung bleibt bestehen, wenn das Mitglied die Organisation verlässt und wieder beitritt. Solange sie besteht, zeigt der Dialog, wer sie gesetzt hat, mit welcher Rolle und wann. **Blockierung aufheben** lässt alle Schlüssel des Mitglieds wieder zu; darfst du die Blockierung nicht aufheben, sagt der Dialog das, statt die Schaltfläche zu zeigen.

Ein Admin sieht die Schlüssel eines Inhabers, kann sie aber nicht blockieren, und er kann keine Blockierung aufheben, die ein Inhaber gesetzt hat; ein Inhaber kann jedes andere Mitglied blockieren und jede Blockierung außer der eigenen aufheben. Die eigenen Schlüssel blockiert niemand: Widerrufe sie stattdessen. Ein Schlüssel, der hier für ein Mitglied, ein Team, ein Projekt oder die Organisation erstellt wurde, wird widerrufen, nicht blockiert. Jede Blockierung und jede Aufhebung hinterlässt einen Eintrag im Audit-Log mit der Person, die sie vorgenommen hat, und dem Mitglied, für das sie gilt. Das Mitglied erfährt es in seinen Benachrichtigungen, und seine eigene Liste unter **Einstellungen > API > REST** kennzeichnet seine Schlüssel mit **In dieser Organisation blockiert**.

## Rechte und Limits verstehen

Rollenänderungen gelten bei folgenden Anfragen auch für bestehende Schlüssel. Wird die Mitgliedschaft des Inhabers deaktiviert, endet sein Zugriff. Der Schlüssel behält nicht die Rolle vom Erstellungszeitpunkt. Verlierst du die Rolle oder Kompetenz, mit der du Schlüssel erstellen durftest, bleiben deine bestehenden Schlüssel erhalten: **Einstellungen > API > REST** listet sie weiter, damit du sie widerrufen kannst, bietet aber keinen neuen an. Kann Tale deinen Zugriff nicht prüfen, sagt **Einstellungen > API** das und bietet **Erneut versuchen** an, statt dich abzuweisen; Seiten, die Tale bestätigen konnte, bleiben offen.

Gib einer Integration nur den Zugriff, den sie braucht. Ein Dienst, der Benachrichtigungen spiegelt, benötigt zum Beispiel kein Admin-Konto: Ein Admin kann einem gewöhnlichen Mitglied die Berechtigung `tale:notifications.export` erteilen. Sie erlaubt diesen Export, aber keines der übrigen Rechte der Admin-Rolle, gilt nur in der Organisation, kann ablaufen und endet, wenn das Mitglied entfernt wird. Weise sie unter [Kompetenzen](/de/platform/admin/governance/competences) zu. Dort erhält auch eine Integration, die Antworten und Prüfentscheidungen von Personen weiterreicht, auf dieselbe Weise `tale:rest.act-as`; [Export ohne Admin-Rolle delegieren](/de/develop/api-reference#export-ohne-admin-rolle-delegieren) beschreibt die API-Seite.

REST-Ratenlimits gelten für den authentifizierten Schlüsselinhaber. Mehrere Schlüssel derselben Person erhalten keine getrennten Kontingente; ein Schlüssel, den ein Inhaber oder Admin für ein Mitglied, ein Team, ein Projekt oder die Organisation erstellt hat, hat ein eigenes. Siehe [Ratenlimits](/de/develop/rate-limits). Eine [Budgetregel](/de/platform/admin/governance/policies-and-limits) kann zusätzlich begrenzen, was mit einem einzelnen Schlüssel authentifizierte Anfragen ausgeben dürfen: Ihre Nutzung wird dem Schlüssel angerechnet, und ein Senden oder ein Modellaufruf über der Grenze wird mit `429 BUDGET_EXCEEDED` abgelehnt. Auch Automatisierungsläufe, die mit dem Schlüssel gestartet wurden, zählen für ihn, zusätzlich zu den persönlichen Grenzen des Mitglieds, für das der Schlüssel handelt. Ein für ein Mitglied erstellter Schlüssel zählt für die Grenzen dieses Mitglieds, wie sein eigener. Der Schlüssel eines Teams, eines Projekts oder der Organisation gibt unter eigenem Namen aus: Für ihn gilt keine persönliche, Rollen- oder Standardgrenze, wohl aber die Grenzen der Organisation und jede Regel für den Schlüssel selbst, der Schlüssel eines Teams zählt zusätzlich für die Grenze seines Teams und wird von ihr begrenzt, und der Schlüssel eines Projekts ebenso für die Grenze seines Projekts. Die Nutzungsmetriken führen einen solchen Schlüssel als eigene Zeile, nie als aktive Person. [So wird die Nutzung gezählt](/de/platform/admin/governance/usage-attribution) beschreibt die Regel vollständig.

Ein Schlüssel kann außerdem die Modelle der Organisation aus Tools wie opencode oder Claude Code aufrufen, über die [Modell-Endpunkte](/de/develop/use-tale-from-your-editor#model-endpoints), sobald ein Admin sie unter [Modelle](/de/platform/admin/governance/content-models#model-endpoints) eingeschaltet hat. Die Person, der er gehört, muss Inhaber, Admin oder Entwickler sein oder die Kompetenz **Modelle über die API aufrufen** haben, und der Schlüssel eines Teams, eines Projekts oder der Organisation muss als Entwickler oder Admin handeln. Beim Erstellen eines Schlüssels sagt der Dialog in einer Zeile, wenn er sie nicht aufrufen können wird. Diese Aufrufe zählen wie seine Chatnachrichten für die Budgetregeln des Schlüssels und erscheinen in den Nutzungsmetriken als **Direkter API-Aufruf**, unter der Person und dem Schlüssel.

Ein Coding-Agent, der es unterstützt, kann sich selbst am MCP-Endpunkt anmelden und braucht dann keinen Schlüssel; [Verbundene Agenten](/de/platform/admin/connected-agents) beschreibt, wie eine Person einen verbindet und die Verbindung wieder trennt. API-Schlüssel authentifizieren Software, die Tale aufruft. [Connector-Zugangsdaten](/de/platform/admin/connectors) dienen der Gegenrichtung: Damit ruft Tale einen externen Dienst auf. [Tale aus deinem Editor oder einem Skript nutzen](/de/develop/use-tale-from-your-editor) zeigt, wo ein Schlüssel in opencode, Claude Code und einem Shell-Skript hingehört.
