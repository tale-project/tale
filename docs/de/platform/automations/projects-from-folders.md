---
title: Aus jedem Ordner deines NAS ein Projekt machen
description: Lege für jeden Ordner in einem NAS-Ordner ein Projekt an, das seinen Namen trägt und nur seine eigenen Dateien enthält, mit einer Automatisierung, die Umbenennungen folgt und wartet, bis das NAS verbunden ist.
---

Tale kann für jeden Ordner innerhalb eines Ordners deines NAS ein Projekt führen, sofern der WebDAV-Server jedem Ordner eine ID gibt. Ein neuer Ordner wird zu einem Projekt, das seinen Namen trägt, ein umbenannter Ordner benennt sein Projekt um und behält seine Dateien, und jedes Projekt bekommt die Dateien seines eigenen Ordners und keines anderen. Die [Vorlage](/de/platform/automations/templates#folder-projects-sync-projects) **Projekte aus Ordnern** erledigt das nach einem Zeitplan, anfangs jede Stunde. Sie liest das NAS nur: Das NAS bestimmt die Namen, und nichts, was du in Tale an einem Projekt tust, ändert einen Ordner.

## Bevor du beginnst {#before-you-start}

- Du hast die Rolle Inhaber, Admin oder Entwickler, denn nur diese Rollen legen Automatisierungen an.
- Tale erreicht den WebDAV-Server des NAS. [Von WebDAV oder einem Synology NAS importieren](/de/platform/knowledge/webdav-import) behandelt Konto und Adresse, [Ein Synology NAS mit Tale nutzen](/de/self-hosted/configuration/synology-nas), was deine Administration zuerst einrichtet.
- Der Server gibt jedem Ordner eine ID. [Welche Server Ordnern eine ID geben](#folder-ids) sagt, welche das tun.
- Ein Mitglied verbindet das NAS. Die Automatisierung liest die Ordner mit der Verbindung dieses Mitglieds, und auch die Synchronisierung jedes Projekts läuft darüber. Wähle jemanden, der bleibt, mit einem Konto, das die Ordner lesen darf und sonst nichts.
- Dieses Mitglied hat die Rolle Redakteur oder eine höhere. Öffnest du die Projekte für Teams, gehört es außerdem zu einem dieser Teams, es sei denn, es ist Inhaber oder Admin. Die Synchronisierung jedes Projekts läuft mit seinen Rechten und fragt bei jedem Lauf erneut danach: Ein Mitglied, das die Projekte nicht bearbeiten darf, hält den Lauf an, bevor er eines anlegt, und eine Synchronisierung, deren Mitglied ihr Projekt nicht mehr ändern darf, hält ebenfalls an ([Wenn das Mitglied geht](#member-leaves)).
- Keine Synchronisierung der Bibliothek oder eines anderen Projekts belegt den Basisordner oder einen Ordner darüber, etwa das ganze NAS. Ein Serverordner wird nur einmal synchronisiert, deshalb würde jedem Ordner im Basisordner seine eigene Synchronisierung verweigert: Der Lauf hält an, bevor er ein Projekt anlegt, und sagt das. Wähle für diese Synchronisierung der Bibliothek **Synchronisierung beenden** oder wähle einen anderen Basisordner; die Dateien, die sie bereits importiert hat, bleiben in der Bibliothek. Die Synchronisierung eines Projekts belegt ihren Ordner, solange das Projekt besteht, auch wenn sie beendet ist.
- Die NAS-Verbindung einer Person nutzen nur Automatisierungen, die diese Person oder ein Admin eingerichtet hat. Bist du weder Inhaber noch Admin, kannst du nur dich selbst nennen: Die Vorlage lehnt ein anderes Mitglied ab, und ein Trigger, den du mit einem anderen Mitglied, einem anderen Basisordner, anderen Teams oder einem anderen Umgang mit einem verschwundenen Ordner speicherst, wird ebenfalls abgelehnt. Ein Lauf wird abgelehnt, wenn die Version, die läuft, eine Automatisierung, die sie aufruft, oder die letzte Änderung an der Eingabe des Triggers von jemandem gespeichert wurde, der weder dieses Mitglied noch Inhaber oder Admin ist ([Wenn das NAS ausfällt oder ein Lauf scheitert](#failures)). Die Dateien der NAS-Ordner werden für alle lesbar, die die Projekte öffnen können; wähle das Mitglied und den Ordner mit diesem Wissen.

## Einrichten {#set-up}

<Steps>

<Step title="Das NAS verbinden">

Das Mitglied öffnet **Wissen > Dokumente**, wählt **Dokumente hochladen > Von einem WebDAV-Server** und gibt Adresse, Benutzername und Passwort ein, wie es [Den Server verbinden](/de/platform/knowledge/webdav-import#den-server-verbinden) beschreibt. Importieren muss es nichts: Die Verbindung ist alles, was die Automatisierung braucht. Du kannst die Automatisierung auch zuerst anlegen; bis das NAS verbunden ist, wartet sie.

</Step>

<Step title="Die Vorlage verwenden">

Öffne **Automatisierungen** und wähle **Automatisierung erstellen** › **Aus einer Vorlage**. Wähle in der Kategorie **Aufgaben** die Vorlage **Projekte aus Ordnern**, dann **Vorlage verwenden**, und beantworte ihre Fragen:

| Frage | Was sie entscheidet |
| --- | --- |
| **Mitglied, dessen NAS-Verbindung die Ordner liest** | Das Mitglied aus dem ersten Schritt. Du kannst es nennen, bevor es das NAS verbunden hat. Bist du weder Inhaber noch Admin, kannst du nur dich selbst nennen. |
| **Basisordner** | Der NAS-Ordner, dessen direkte Unterordner zu Projekten werden, als Pfad unterhalb der Adresse der Verbindung, etwa `/Kunden`. Die Ordner in diesen Unterordnern zählen nicht. Keine Synchronisierung der Bibliothek oder eines anderen Projekts darf ihn oder einen Ordner darüber belegen. Lass ihn leer, um ihn später anzugeben. |
| **Offen für diese Teams** | Wer die angelegten Projekte öffnen kann. Leer öffnet jedes neue Projekt für alle Mitglieder. Um neue Projekte einzuschränken, nenne Teams mit ihrer ID, eine pro Zeile, so wie `GET /api/v1/teams` sie auflistet, und achte darauf, dass das Mitglied oben zu einem davon gehört. Die Teams eines Projekts werden beim Anlegen festgelegt, und kein späterer Lauf ändert sie. |
| **Wenn ein Ordner verschwunden ist** | **Projekt behalten und melden** oder **Projekt archivieren**. |
| **Wann** | Wie oft sie läuft, anfangs jede Stunde. |

![Die Fragen von Projects from folders: ihr Name, das Mitglied, dessen NAS-Verbindung die Ordner liest, der Basisordner /Clients, die leeren Teams, Keep the project and report it für einen verschwundenen Ordner, der stündliche Zeitplan und Start it now angehakt, über Create automation.](/images/platform/automation-template-folder-projects-setup.webp)

</Step>

<Step title="Anlegen">

Lass **Jetzt starten** eingeschaltet, um Version 1 live zu schalten und den Zeitplan einzuschalten, oder schalte es aus, um einen Entwurf zu behalten, den du im [Editor](/de/platform/automations/editor) live schaltest. Wähle **Automatisierung erstellen**. Eine gestartete Automatisierung, die noch nicht eingerichtet ist, meldet nur, worauf sie wartet; [Bis sie eingerichtet ist](#not-set-up) beschreibt das.

</Step>

<Step title="Den Basisordner angeben">

Hast du **Basisordner** leer gelassen, öffne den Tab **Allgemein** der Automatisierung, ändere `baseFolder` in der [festen Eingabe](/de/platform/automations/triggers#feste-eingabe) des Triggers und speichere den Trigger. Eine neue Version braucht das nicht: Der nächste Lauf liest den Ordner, den du nennst.

```json
{
  "member": "9c1f2a7e-4b3d-4a52-8e60-1d7c5b0a9f23",
  "baseFolder": "/Clients",
  "teamIds": [],
  "onFolderGone": "leave"
}
```

Nenne das Mitglied allein mit seiner Benutzer-ID, wie oben. Ein `user:` oder `api-key:` davor nennt niemanden, und der Lauf scheitert mit **Das Mitglied ist in dieser Organisation nicht aktiv**. Etwas an dieser Eingabe zu ändern setzt voraus, dass du dieses Mitglied bist oder Inhaber oder Admin: Ein Trigger, den du mit einem anderen Mitglied, einem anderen Basisordner, anderen Teams oder einem anderen Umgang mit einem verschwundenen Ordner speicherst, wird abgelehnt; speicherst du ihn unverändert oder nur mit einem neuen Zeitplan, wird er angenommen.

</Step>

<Step title="Den ersten Lauf prüfen">

Wähle im Abschnitt **Trigger** **Jetzt ausführen** und bestätige mit **Lauf starten**, oder warte auf den Zeitplan. **Jetzt ausführen** braucht eine live geschaltete Version. Öffne den Lauf im Tab **Läufe**: Seine Ausgabe zählt, was der Durchgang getan hat, und listet jeden Ordner auf. Öffne dann [Projekte](/de/platform/projects/overview) und suche für jeden Ordner ein Projekt.

</Step>

</Steps>

## Was ein Lauf tut {#a-run}

Ein Lauf liest die Ordner, die direkt im Basisordner liegen, in der Reihenfolge ihrer Pfade, höchstens 500, vier gleichzeitig und höchstens fünf Minuten lang. Mit jedem Ordner tut er das Folgende, und ein Ordner, der scheitert, hält die anderen nie auf.

- **Er findet das Projekt eines Ordners über die ID, die der Server dem Ordner gibt**, nie über Name oder Pfad. Ein Ordner ohne Projekt bekommt eines, benannt nach dem Ordner. Der Name wird zuvor von überzähligem Leerraum befreit und bei 80 Zeichen mit Auslassungspunkten gekürzt, weil ein Projektname nicht länger sein darf. Zeichen, die den Text daneben umordnen, etwa eine Rechts-nach-links-Überschreibung, werden entfernt. Ein Ordner, dessen Name nichts darstellt, scheitert für sich allein. Ebenso scheitert ein Ordner für sich allein, dessen Name gekürzt wird und dessen erhaltener Teil nichts darstellt, auch wenn danach sichtbarer Text folgt: Sein Projekt trüge sonst einen Namen aus unsichtbaren Zeichen und Auslassungspunkten. Ein geplanter Lauf legt das Projekt als die Automatisierung selbst an, nicht als Person.
- **Er benennt das Projekt um, wenn der Name des Ordners abweicht.** Das NAS entscheidet, und nur in eine Richtung: Eine Umbenennung auf dem NAS erreicht das Projekt beim nächsten Lauf, ein von Hand in Tale geänderter Name wird beim nächsten Lauf zurückgesetzt, und nichts in Tale benennt je einen Ordner um. Stimmt der Name schon, wird nichts geschrieben. Das Projekt behält seine Dateien: Seine Synchronisierung findet den Ordner über seine ID unter dem neuen Namen wieder, es wird also keine Datei erneut gelesen. Das Kürzel des Projekts, der Teil vor den Nummern seiner Aufgaben, wird einmal vergeben und bleibt, wie ihn der erste Name ergeben hat. [Was eine Umbenennung, eine Verschiebung oder eine neue Adresse bewirkt](#follows) listet die Fälle auf.
- **Er gibt dem Projekt eine Synchronisierung seines eigenen Ordners.** Die Dateien dieses Ordners erscheinen direkt im Tab **Wissen** des Projekts, ohne einen Ordner mit dem Namen des NAS-Ordners, und nur dort: In die Bibliothek kommen sie nicht. Die App bietet keine Möglichkeit, sie im Projekt zu löschen, und eine Datei, die auf anderem Weg gelöscht wurde, etwa mit einem API-Schlüssel, wird beim nächsten Lauf erneut gelesen: Entferne Dateien auf dem NAS. [So arbeitet eine Synchronisierung](/de/platform/knowledge/webdav-import#so-arbeitet-eine-synchronisierung) sagt, wann sie ankommen.
- **Er legt für einen Ordner, den eine Synchronisierung schon belegt, kein Projekt an.** Deckt eine Synchronisierung der Bibliothek oder eines anderen Projekts den Ordner ab, einen Ordner darin oder einen darüber, scheitert der Ordner für sich allein mit dem Satz, dass er schon synchronisiert wird, und für ihn entsteht kein Projekt: Seine eigene Synchronisierung würde abgelehnt, und das Projekt bliebe leer. Beende diese Synchronisierung der Bibliothek, dann legt der nächste Lauf das Projekt an.
- **Er lässt ein archiviertes Projekt in Ruhe.** Es wird weder umbenannt noch synchronisiert, und sein Ordner wird als übersprungen gemeldet. Stelle das Projekt wieder her, damit der nächste Lauf nachzieht.
- **Er legt ein Projekt, das du löschst, neu an.** Ein Projekt, das du löschst, solange sein Ordner auf dem NAS liegt, wird beim nächsten Lauf neu angelegt, und seine Dateien lassen sich bei keinem Lauf synchronisieren, bis die Dokumente des gelöschten Projekts weg sind. Hast du das [Häkchen des Löschdialogs](#member-leaves) nicht gesetzt, liegen sie in der Bibliothek, und du löschst sie dort. Hast du es gesetzt, sind sie sofort ausgeblendet, und für immer entfernt sie nur die **Aufbewahrung von Dokumenten** deiner Organisation: Sie ist aus, bis ein Admin sie einschaltet. In der Zwischenzeit sagt der Tab **Wissen** des Projekts, wie viele Dateien des Serverordners sich nicht synchronisieren ließen, und sein Warnsymbol zeigt, welche und warum. Archiviere ein Projekt, das du nicht mehr brauchst, statt es zu löschen.

Die Ausgabe des Laufs hält das Ergebnis fest:

| Feld | Was es sagt |
| --- | --- |
| `configured` | `true`, oder `false`, solange die Automatisierung noch nicht eingerichtet ist; dann sagt `note`, was fehlt. |
| `created`, `renamed`, `unchanged` | Wie viele Projekte der Durchgang angelegt, umbenannt und unverändert gelassen hat. Ein Projekt, das seinen Namen schon hatte und nur seine Synchronisierung bekam, zählt als unverändert gelassen. |
| `skipped` | Ordner, deren Projekt archiviert ist. |
| `failed` | Ordner, die gescheitert sind. Ihre Zeilen in `folders` sagen, warum; die anderen liefen weiter. |
| `gone` | Projekte, deren Ordner der Server nicht mehr auflistet. |
| `truncated` | `true`, wenn die Liste der Ordner nur ein Teil des Basisordners ist. Entweder enthält er mehr als 500 Ordner, und die nach dem 500., in der Reihenfolge der Pfade, bekommen kein Projekt, oder der Server hat seine eigene Antwort abgeschnitten, was ein Ordner mit sehr vielen Einträgen, Dateien eingeschlossen, auslösen kann. Verteile die Ordner auf mehrere Basisordner und verwende die Vorlage für jeden einmal. |
| `folders` | Eine Zeile pro Ordner: sein `name`, `path` und `remoteId`, die `projectId` und eine `action`, eine von `created`, `renamed`, `unchanged`, `skipped`, `failed` oder `gone`. Eine gescheiterte Zeile hat zusätzlich einen `error`. |

## Was eine Umbenennung, eine Verschiebung oder eine neue Adresse bewirkt {#follows}

Die Synchronisierung jedes Projekts kennt ihren Ordner an der ID, die der Server ihm gibt, nie an seinem Pfad und nie an der Adresse des NAS. Zu Beginn jedes Laufs fragt sie den Server, ob der Ordner noch dort liegt, wo sie ihn zuletzt gesehen hat, und sucht andernfalls die ID unter den Ordnern des Basisordners. Einen Namen sucht sie nie. Was jede Änderung auf dem NAS bewirkt:

| Auf dem NAS | Was das Projekt und seine Synchronisierung tun |
| --- | --- |
| Ein Ordner wird umbenannt | Der nächste Lauf der Automatisierung benennt das Projekt um. Die Synchronisierung des Projekts findet den Ordner bei ihrem nächsten Durchlauf unter dem neuen Namen und macht weiter: Die Dateien sind dieselben Dokumente, und keine wird erneut gelesen. |
| Zwei Ordner tauschen ihre Namen | Jedes Projekt bekommt den neuen Namen seines Ordners und behält seine eigenen Dateien. Keine Datei wechselt das Projekt. |
| Ein Ordner wird aus dem Basisordner heraus verschoben oder gelöscht | Die Synchronisierung des Projekts scheitert, und ihre Meldung beginnt mit `No folder inside "/Clients" has the id of the folder this project syncs`, mit deinem Basisordner statt `/Clients`. Die Dateien des Projekts bleiben, und die Automatisierung meldet es als `gone`. Archiviere das Projekt, damit die Synchronisierung es nicht weiter versucht: Die Synchronisierung eines archivierten Projekts ruht. |
| Ein Ordner wird gelöscht und ein neuer übernimmt seinen Namen | Der neue Ordner ist ein anderer Ordner. Er bekommt ein eigenes Projekt mit einer eigenen Synchronisierung, und die Synchronisierung des alten Projekts hält ihn nie für ihren Ordner: Das alte Projekt wird als `gone` gemeldet, und seine Synchronisierung scheitert, wie in der Zeile darüber. |
| Der Basisordner wird umbenannt oder verschoben | Der Lauf scheitert mit **Der Basisordner konnte nicht gelesen werden**, und die Synchronisierung jedes Projekts scheitert und sagt, dass der Basisordner nicht gefunden wurde. Nenne den neuen Pfad in `baseFolder`, wie [Einrichten](#set-up) zeigt. Der nächste Lauf findet dieselben Projekte, und ihre Synchronisierungen machen mit denselben Dateien weiter. |
| Das NAS wird unter einer anderen Adresse erreicht | Verbinde das NAS unter **Wissen > Dokumente** mit demselben Mitglied und der neuen Adresse erneut. Dieselben Projekte werden gefunden, und ihre Synchronisierungen lesen über die neue Adresse und behalten ihre Dateien. Synchronisierungen der Bibliothek, die für die alte Adresse angelegt wurden, scheitern weiterhin, bis du diese Adresse erneut verbindest oder sie neu startest. Die Synchronisierungen des Mitglieds belegen ihre Ordner außerdem weiterhin: Beende sie, sonst legt der Lauf für einen Ordner, den sie abdecken, kein Projekt an. Ein Server, der dem Basisordner selbst keine ID gibt, ist die Ausnahme: Seine Projekte unterscheidet auch die Adresse, und eine neue Adresse würde für jeden Ordner ein neues Projekt ergeben. Die alten Projekte behalten ihre Dateien, und ihre Synchronisierungen belegen die Ordner weiterhin; deshalb legt der Lauf kein neues Projekt an: Jeder Ordner scheitert für sich allein mit dem Satz, dass er schon synchronisiert wird, und der Lauf scheitert mit **Kein Ordner konnte verarbeitet werden**. Verbinde das NAS wieder unter der alten Adresse, damit die alten Projekte wieder gefunden werden. |
| Alle Dateien eines Ordners werden verschoben oder gelöscht, und der Ordner bleibt | Die Synchronisierung des Projekts scheitert bei jedem Lauf, und ihre Meldung beginnt mit `The folder lists no files on the WebDAV server`, weil eine Freigabe, die eine Weile nicht eingehängt ist, genauso aussieht. Die Dateien bleiben im Projekt, und nichts entfernt sie: Tale löscht nie, was ein Ordner enthielt, der leer aufgelistet wird. Lege Dateien zurück oder archiviere das Projekt, damit die Synchronisierung es nicht weiter versucht; seine Dateien bleiben dann, wie sie sind. |
| Das NAS wird wiederhergestellt, neu aufgebaut oder ersetzt und gibt seinen Ordnern neue IDs | Jeder Ordner sieht wie ein neuer aus: Er bekommt ein neues Projekt mit einer eigenen Synchronisierung, und seine Dateien werden erneut gelesen. Die alten Projekte behalten ihre Dateien, und ihre Synchronisierungen scheitern bei jedem Lauf, wie bei einem gelöschten Ordner. Die Automatisierung meldet sie als `gone`, es sei denn, auch die ID des Basisordners hat sich geändert: Dann findet sie sie nicht mehr und sagt nichts über sie. Archiviere die alten Projekte oder lösche sie, sobald du ihre Dateien nicht mehr brauchst. [Welche Server Ordnern eine ID geben](#folder-ids) sagt, was ein Server beibehalten muss. |

## Wenn ein Ordner verschwunden ist {#folder-gone}

Ein Projekt, dessen Ordner der Server im Basisordner nicht mehr auflistet, wird als `gone` gemeldet und standardmäßig so belassen, wie es ist. Wähle unter **Wenn ein Ordner verschwunden ist** **Projekt archivieren**, um es stattdessen zu archivieren; seine Synchronisierung ruht, solange es archiviert ist. Kein Projekt wird je gelöscht. Auch ein Ordner, den du aus dem Basisordner heraus verschiebst, gilt als verschwunden. Es zählen nur Projekte, deren Synchronisierung unter der Verbindung dieses Mitglieds zu diesem Server läuft: Ein zweites NAS mit einer gleichnamigen Freigabe oder das, was das Konto eines anderen Mitglieds vom selben Server sieht, macht hier nie ein Projekt zu einem verschwundenen.

Eine Auflistung, die leer zurückkommt, von Tale bei 500 Ordnern oder vom Server abgeschnitten wurde oder für einen aufgelisteten Ordner keine ID enthält, beweist nie, dass etwas verschwunden ist. Eine NAS-Freigabe, die eine Stunde lang nicht eingehängt ist, sieht aus wie ein leerer Ordner und darf nicht jedes Projekt archivieren.

## Wenn das Mitglied geht oder ersetzt wird {#member-leaves}

Die Synchronisierung jedes Projekts läuft mit der Verbindung und den Rechten des Mitglieds, das du genannt hast, und eine Synchronisierung hat keinen anderen Besitzer. Noch gibt nichts die Synchronisierung eines Projekts an ein anderes Mitglied weiter; wähle deshalb jemanden, der bleibt. Was geschieht, wenn dieses Mitglied geht:

- **Es verlässt die Organisation, wird deaktiviert, verliert die Rolle, die Dateien hinzufügt, oder verlässt die Teams der Projekte.** Bei ihrem nächsten Lauf scheitert die Synchronisierung jedes Projekts mit einem Satz, der sagt, welcher Fall es ist. Sie liest nichts vom NAS und entfernt nichts. Ein Lauf, der schon läuft, fragt alle fünf Minuten erneut: Darf das Mitglied nicht mehr, hält er nach der Datei an, bei der er ist, fängt keine weitere an, entfernt nichts und scheitert mit demselben Satz. Kommt die Antwort, während der Lauf schon entfernt, was den Ordner verlassen hat, führt er dieses Entfernen zu Ende, und der nächste Lauf wird abgewiesen. Das Scheitern wird niemandem gemeldet, der das Projekt nicht mehr öffnen kann; der erste Lauf, der scheitert, nachdem das Mitglied das Projekt wieder lesen darf, meldet es ihm. Die Projekte behalten ihre Dateien, und jede Synchronisierung macht von selbst weiter, sobald das Mitglied wieder darf. Die Läufe der Automatisierung sagen **Das Mitglied ist in dieser Organisation nicht aktiv** oder **Das Mitglied kann diese Projekte nicht synchronisieren**, und fünf hintereinander schalten ihren Zeitplan aus.
- **Eine [Löschanfrage](/de/platform/admin/governance/data-subject-requests) für das Mitglied wird ausgeführt.** Sie entfernt die Synchronisierungen, die unter seiner Verbindung liefen, und jedes Dokument, das es angelegt hat; die Dateien, die diese Synchronisierungen gebracht haben, gehören dazu: Jedes Projekt, das es gefüllt hat, verliert auf einen Schlag alle seine Dateien, ohne Hinweis, während das NAS sie noch hat. Die Projekte bleiben mit ihren Aufgaben, Chats und Agenten, aber ohne Synchronisierung. Denke daran, wenn du das Mitglied wählst.
- **Du nennst im Trigger ein anderes Mitglied.** Das Mitglied gehört zum Schlüssel jedes Projekts, deshalb findet die Automatisierung die Projekte des ersten Mitglieds nicht. Solange die Synchronisierungen des ersten Mitglieds noch bestehen, belegen sie ihre Ordner, archivierte Projekte eingeschlossen: Jeder Ordner scheitert mit dem Satz, dass er schon synchronisiert wird, und der Lauf scheitert mit **Kein Ordner konnte verarbeitet werden**. Nach einer Löschanfrage, die diese Synchronisierungen entfernt, legt die Automatisierung für jeden Ordner ein neues Projekt an, neben den leeren.

Um mit einem anderen Mitglied weiterzumachen, lösche zuerst die Projekte des ersten und nenne erst danach im Trigger das neue Mitglied: Der nächste Lauf legt jedes Projekt neu an und liest seine Dateien erneut. Nur Inhaber und Admins können ein Projekt löschen; ein Entwickler, der die Automatisierung eingerichtet hat, muss jemanden mit einer dieser Rollen darum bitten. Archivieren gibt einen Ordner nicht frei.

Setze im Dialog **Projekt löschen** das Häkchen bei **Angehängte Dateien und projektgeteilte Chats ebenfalls löschen** und tippe den Projektnamen. Ohne Häkchen bleiben die Dateien erhalten und werden in die Bibliothek verschoben, wo jedes Mitglied der Organisation sie lesen kann, auch die Dateien eines Projekts, das nur einige Teams öffnen konnten. Mit dem Häkchen werden alle Dateien des Projekts sofort ausgeblendet, auch die, die jemand von Hand ins Projekt gelegt hat, und deine eigenen Chats darin gelöscht. Für immer entfernt werden die Dateien nur, wenn die **Aufbewahrung von Dokumenten** deiner Organisation eingeschaltet ist: Das tut ein Admin unter [Richtlinien und Limits](/de/platform/admin/governance/policies-and-limits), und bis dahin ist sie aus. Die ausgeblendeten Dateien stehen dem Projekt eines neuen Mitglieds nicht im Weg, denn das Mitglied ist Teil der ID jeder Datei. In beiden Fällen werden die Aufgaben und Agenten des Projekts gelöscht, und seine übrigen Chats bleiben als persönliche Chats bei den Mitgliedern, die sie geführt haben. [Projektgrundlagen](/de/platform/projects/concepts) und [Projektdateien verwalten](/de/platform/projects/manage-files) sagen mehr dazu, was das Behalten und das Löschen der Projektdateien bedeutet.

## Bis sie eingerichtet ist {#not-set-up}

Die Automatisierung ist eingerichtet, wenn zwei Dinge stimmen: Das Mitglied hat das NAS verbunden, und ein Basisordner ist angegeben. Bis dahin ist jeder Lauf erfolgreich, ändert nichts und sagt, was von beidem fehlt, mit `configured: false` und einem Satz in `note`, etwa `Not set up yet: no base folder is named, so there is nothing to read.` Solche Läufe zählen nie für die [Pause eines Zeitplans](/de/platform/automations/triggers#wenn-sich-ein-zeitplan-selbst-pausiert). Du kannst die Automatisierung also anlegen, auch gestartet, bevor das NAS bereit ist. Sie beginnt zu arbeiten, sobald der letzte fehlende Teil da ist, mit dem nächsten Lauf.

Eine Verbindung, die das NAS zurückgewiesen hat, ist kein Warten, sondern ein Fehler. Nimmt das NAS das gespeicherte Passwort nicht mehr an, scheitert der Lauf mit **Die WebDAV-Verbindung ist nicht nutzbar**, und fünf solche Läufe hintereinander schalten den Zeitplan aus. Das Mitglied verbindet das NAS unter **Wissen > Dokumente** erneut; schalte danach den Trigger wieder ein und speichere ihn.

## Welche Server Ordnern eine ID geben {#folder-ids}

Tale folgt einem Ordner durch eine Umbenennung über eine ID, die der Server ihm gibt. Ein Server, der keine gibt, einigen Ordnern keine gibt oder zwei Ordnern dieselbe, wird mit **Der Server gibt seinen Ordnern keine ID** abgelehnt, und die Seite des Laufs sagt, welcher Fall es ist. Es wird nichts geschrieben: Ohne IDs sähe ein umbenannter Ordner aus wie ein verschwundener und ein neuer. Dieselbe ID lässt die Synchronisierung des Projekts ihren Ordner nach einer Umbenennung wiederfinden ([was das umfasst](#follows)).

| Server | Gibt Ordnern eine ID |
| --- | --- |
| Nextcloud und ownCloud | Ja, als Datei-ID des Ordners. |
| Der WebDAV-Server von Tale selbst, etwa ein anderes Tale als Quelle | Ja. |
| Das WebDAV-Modul von Apache (`mod_dav`) | Nein. |
| Ein Synology NAS mit dem Paket WebDAV Server | Nicht bekannt. Synology dokumentiert dafür keine Ordner-ID, und wir haben keines getestet. |

[Ein Synology NAS mit Tale nutzen](/de/self-hosted/configuration/synology-nas#folder-id-check) zeigt, wie du deinen eigenen Server fragst. Tale rät keine ID aus dem Pfad eines Ordners, und es erkennt nicht, ob sich eine ID bei einer Umbenennung ändert. Bei einem Server, dessen ID sich mit dem Namen ändert, bekommt der Ordner bei der ersten Umbenennung ein zweites Projekt, und das erste gilt als verschwunden. Mache die Umbenennungsprobe und die Löschprobe, bevor du dich auf einen Server verlässt: Die ID muss bei einer Umbenennung bleiben und eine andere sein, wenn du einen Ordner löschst und einen neuen mit demselben Namen anlegst. Vergibt ein Server eine ID zweimal, nimmt das alte Projekt die Dateien des neuen Ordners auf.

Um zu sehen, was ein Server für einen Basisordner antwortet, füge einer eigenen Automatisierung den Schritt **Projekte aus Ordnern vorschauen** hinzu und führe sie aus. Er listet die Ordner mit der ID, die der Server jedem gibt, und dem Projekt, das jeder schon hat, und ändert nichts. Sein Feld `idSupport` sagt `provided`, wenn jeder Ordner eine eigene ID hat, sonst `none`.

## Wenn das NAS ausfällt oder ein Lauf scheitert {#failures}

Ein Lauf scheitert, bevor er ein Projekt anlegt oder ändert, wenn sein Mitglied, dessen Rechte oder dessen Verbindung nicht nutzbar sind, wenn die Person, die ihn gestartet hat, keine Projekte ändern darf, wenn der Server nicht antwortet oder seinen Ordnern keine ID gibt, wenn eine Synchronisierung den Basisordner belegt oder wenn sich der Basisordner nicht lesen lässt, und danach nur, wenn jeder Ordner gescheitert ist; ein schlechter Ordner hält den Rest also nie auf. Die Seite des Laufs nennt den Grund in diesen Worten, und das Scheitern eines einzelnen Ordners steht in seiner Zeile. Bis auf einen Server, der nicht antwortet, zählt jeder dieser Fehler bei einem geplanten Lauf für die [Pause eines Zeitplans](/de/platform/automations/triggers#wenn-sich-ein-zeitplan-selbst-pausiert): Fünf hintereinander schalten den Zeitplan aus. Hast du die Ursache behoben, schalte den Trigger wieder ein und speichere ihn.

| Der Lauf sagt | Was zu tun ist |
| --- | --- |
| **Das Mitglied ist in dieser Organisation nicht aktiv** | Nenne in der festen Eingabe des Triggers ein aktives Mitglied der Organisation. |
| **Das Mitglied kann diese Projekte nicht synchronisieren** | Die Rolle des Mitglieds darf der Wissensdatenbank keine Dateien hinzufügen, oder es gehört zu keinem der Teams, die du genannt hast. Nenne ein Mitglied mit der Rolle Redakteur oder höher, das zu einem der Teams gehört, oder einen Admin, oder lass die Teams leer. Es wurde nichts angelegt. |
| **Diese Automatisierung darf die Verbindung dieses Mitglieds nicht nutzen** | Die NAS-Verbindung einer Person nutzen nur Automatisierungen, die diese Person oder ein Admin eingerichtet hat. Die Seite des Laufs nennt das Mitglied und sagt, welche von zwei Ursachen ihn abgelehnt hat. **Diesen Lauf hat jemand gestartet, der weder das Mitglied noch ein Inhaber oder Admin ist**, zum Beispiel ein Entwickler mit **Jetzt ausführen**: Wer einen Lauf startet, bestimmt seine Eingabe. Bitte das Mitglied oder einen Inhaber oder Admin, ihn zu starten, oder lass ihn vom Zeitplan ausführen; eine neue Version zu speichern hilft nicht. **Was der Lauf liest, hat jemand anderes gespeichert**: Die laufende Version oder eine Automatisierung, die sie aufruft, wurde zuletzt von jemand anderem gespeichert, oder jemand anderes hat zuletzt Mitglied, Basisordner, Teams oder den Umgang mit einem verschwundenen Ordner im Trigger geändert. Bitte das Mitglied oder einen Inhaber oder Admin, eine neue Version der Automatisierung zu speichern und live zu schalten und danach ihren Trigger zu speichern oder die Automatisierung aus der Vorlage neu anzulegen. Eine Version, die nur gespeichert und nicht live geschaltet ist, ändert nichts: Der Lauf liest die live geschaltete. Die Verbindung wurde nicht geöffnet, und es wurde nichts angelegt. |
| **Eine Synchronisierung belegt schon den Basisordner** | Eine Synchronisierung der Bibliothek oder eines anderen Projekts deckt den Basisordner oder einen Ordner darüber ab. Beende diese Synchronisierung, wenn sie zur Bibliothek gehört, oder nenne einen anderen Basisordner: Die Synchronisierung eines Projekts belegt ihren Ordner, solange das Projekt besteht. Es wurde nichts angelegt. |
| **Dieser Lauf darf keine Projekte ändern** | Ein Lauf, den du mit **Jetzt ausführen** gestartet hast, ändert Projekte mit deinen Rechten: Starte ihn als Redakteur oder mit einer höheren Rolle, oder lass den Zeitplan ihn ausführen. |
| **Die WebDAV-Verbindung ist nicht nutzbar** | Das Mitglied verbindet das NAS unter **Wissen > Dokumente** erneut; womöglich muss deine Administration die Adresse zuerst freigeben. |
| **Der WebDAV-Server hat nicht geantwortet** | Prüfe, ob das NAS eingeschaltet und von Tale aus erreichbar ist. Der nächste geplante Lauf versucht es erneut, und dieser Fehler zählt nie für die Pause. |
| **Der Basisordner konnte nicht gelesen werden** | Prüfe, ob der Ordner existiert und nicht umbenannt wurde und ob das Konto der Verbindung ihn lesen darf. |
| **Der Server gibt seinen Ordnern keine ID** | Siehe [Welche Server Ordnern eine ID geben](#folder-ids). Die Seite des Laufs sagt, ob der Server keine ID gibt, einigen Ordnern eine ID gegeben hat und anderen keine, oder zwei Ordnern dieselbe. |
| **Kein Ordner konnte verarbeitet werden** | Jeder Ordner ist gescheitert. Behebe, was der erste meldet, und führe den Lauf dann erneut aus. |

Während das NAS ausfällt, scheitern die Synchronisierungen der Projekte wie jede WebDAV-Synchronisierung, und die Projekte behalten die Dateien, die sie haben. [Wenn eine Synchronisierung stehen bleibt](/de/platform/knowledge/webdav-import#wenn-eine-synchronisierung-stehen-bleibt) erklärt, was jedes Mitglied sieht.

Erreicht der Lauf der Synchronisierung eines Projekts das Limit von sechs Stunden, scheitert die Synchronisierung nicht: Sie hält nach der Datei an, bei der sie ist, behält, was sie gelesen hat, zeigt kein Warnzeichen und wird niemandem gemeldet, und ihr nächster Lauf macht weiter. Ein sehr großer Ordner kann mehrere Läufe brauchen, bis er ganz gelesen ist. Ein Neustart von Tale hält einen Lauf nur dann ebenso an, wenn die Datei, bei der er ist, oder die Auflistung des Ordners innerhalb der 90 Sekunden endet, die ein Worker standardmäßig auf seine Jobs wartet (`SHUTDOWN_DRAIN_MS`). Ein Neustart mitten in einer längeren Auflistung oder einem längeren Download unterbricht den Lauf mittendrin. Die Synchronisierung zeigt auch dann keinen Fehler und wird niemandem gemeldet, doch Tale betrachtet den unterbrochenen Lauf erst 30 Minuten nach seinem letzten Lebenszeichen als abgebrochen, und die Synchronisierung macht danach weiter, etwa 30 bis 45 Minuten nach dem Neustart.

## Grenzen {#limits}

| Grenze | Wert |
| --- | --- |
| Ordner, die ein Lauf verarbeitet | 500, in der Reihenfolge der Pfade |
| Ordner, die gleichzeitig verarbeitet werden | 4 |
| Zeit, in der ein Lauf weitere Ordner anfängt | 5 Minuten; ein Ordner, der nicht mehr drankommt, wird als gescheitert gemeldet, und der nächste Lauf macht weiter |
| Länge eines Projektnamens | 80 Zeichen |
| Größe des Ordners, den die Synchronisierung eines Projekts liest | 20.000 Dateien, 5.000 Ordner, 10 Minuten Auflistung und 10.000 Einträge in einem Ordner; ein Ordner über einer dieser Grenzen lässt seine Synchronisierung bei jedem Lauf scheitern, und nichts wird gelesen. [So arbeitet eine Synchronisierung](/de/platform/knowledge/webdav-import#so-arbeitet-eine-synchronisierung) sagt mehr zu einem Ordner, der zu groß zum Auflisten ist |
| Tiefe der Ordner, die die Synchronisierung eines Projekts liest | 20 Ebenen unterhalb des Projektordners; tiefere Ordner werden ohne Hinweis ausgelassen |
| Größe einer Datei | 512 MiB; eine größere Datei wird abgelehnt, bevor sie gelesen wird |
| Wie oft die Synchronisierung eines Projekts läuft | Etwa alle 15 Minuten |
| Synchronisierungen, die eine Organisation gleichzeitig ausführt | 4; die übrigen warten, bis sie dran sind |
| Zeit, die ein Lauf einer Synchronisierung höchstens braucht | 6 Stunden, dann hält er nach der Datei an, bei der er ist, und der nächste Lauf macht weiter. Ein Neustart von Tale hält ihn ebenso an, wenn die Datei oder die Auflistung innerhalb der 90 Sekunden endet, die ein Worker standardmäßig wartet, und unterbricht ihn sonst mittendrin, sodass die Synchronisierung etwa 30 bis 45 Minuten später weitermacht. Ein Anhalten ist kein Scheitern und wird niemandem gemeldet |

### Was es kostet {#cost}

Die Synchronisierung jedes Projekts kopiert jede Datei ihres Ordners nach Tale, extrahiert ihren Text und indexiert sie, und jeder Snapshot deines Deployments archiviert die Kopie erneut. Nennst du `/` oder eine Freigabe von Terabytes als Basisordner, wird alles kopiert; schätze den Ordner also ab, bevor du ihn nennst, und beginne mit einem kleinen Testordner. Eine Synchronisierung liest eine Datei ganz, bevor sie sie speichert: Eine Datei von 400 MB hob den Speicher eines Backends beim Lesen von etwa 0,4 GB auf 1,7 GB, und eine Organisation hat über alle Worker hinweg bis zu vier Synchronisierungen, die gleichzeitig lesen, während ein Worker höchstens `WORKER_CONCURRENCY` davon ausführt (standardmäßig fünf); gib dem Backend also Speicher für die größten Dateien, die deine NAS-Freigaben enthalten. Bei 500 Ordnern laufen bei jedem Durchlauf 500 Synchronisierungen. Und solange das NAS ausfällt, scheitert die Synchronisierung jedes Projekts für sich: Nach einer Stunde meldet jede es ihrem Besitzer, bei 40 Projekten also 40 Meldungen in der Glocke und, für ein Mitglied, das [Handlungsrelevante Alerts per E-Mail](/de/platform/member/preferences#notification-email) eingeschaltet hat, 40 E-Mails, und keine davon hat einen eigenen Schalter. [Ein Synology NAS mit Tale nutzen](/de/self-hosted/configuration/synology-nas) sagt mehr dazu, was ein NAS braucht.
