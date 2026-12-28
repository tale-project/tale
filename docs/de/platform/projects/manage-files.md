---
title: Projektdateien verwalten
description: Lade Referenzdateien hoch, ordne sie, prüfe die Indexierung und unterscheide Löschen vom Verschieben in die Wissensbibliothek.
---

Unter **Wissen** im Projekt liegen Dateien, die dessen Chats abrufen können. Lade eine Referenz einmal hoch und verwende sie in mehreren Projektgesprächen. Zum Hinzufügen, Ordnen oder Entfernen brauchst du Bearbeitungszugriff auf das Projekt.

<Frame caption="Die Dateien gehören zum Projekt. Ihre Statusanzeigen zeigen, ob der Chat ihren Text durchsuchen kann.">

![Der Bereich Wissen im Projekt Website relaunch enthält zwei indexierte Dateien sowie Schaltflächen für neue Ordner und Datei- und Ordner-Uploads.](/images/platform/project-knowledge-files.webp)

</Frame>

## In den passenden Ordner hochladen

1. Öffne das Projekt und wähle **Wissen**.
2. Wähle einen Ordner oder bleibe auf der obersten Ebene.
3. Klicke auf **Datei hinzufügen** oder ziehe Dateien auf die Upload-Fläche.
4. Prüfe, ob jede Datei im gewünschten Ordner erscheint und fertig indexiert wird.

**Neuer Ordner** erstellt einen Ordner auf der obersten Ebene. Mit **Neuer Unterordner** legst du einen Ordner innerhalb eines anderen an. **Ordner hochladen** übernimmt einen Ordner von deinem Gerät und bildet seine Struktur am gewählten Ort nach. Ein Ordner-Upload ist auf 200 Dateien und 200 MB begrenzt. Teile größere Ordner auf und prüfe den Bericht auf übersprungene Dateien.

## Prüfen, ob der Chat die Datei lesen kann

| Status | Bedeutung und Maßnahme |
| --- | --- |
| **In Warteschlange** | Die Datei wartet auf die Verarbeitung. |
| **Wird indexiert…** | Tale bereitet den Text für die Suche vor. |
| **Indexiert** | Der Text ist durchsuchbar. Prüfe eine Antwort anhand der Originaldatei. |
| **Fehlgeschlagen** | Lies verfügbare Fehlerdetails und nutze **Indexierung erneut versuchen**. Wiederholt sich der Fehler, bitte einen Admin um Hilfe. |
| **Nicht unterstützt** | Dieser Inhalt lässt sich nicht indexieren. Stelle lesbaren Text oder ein unterstütztes Format bereit; ein erneuter Versuch mit derselben Datei hilft nicht. |
| **Nicht indexiert** | Die Datei ist gespeichert, aber nicht durchsuchbar. Nutze **Jetzt indexieren**, sofern angeboten, oder wandle ein Format ohne Textextraktor um. |

Eine Integration kann Dateien ohne Indexierung hochladen. Sie bleiben im Dateibaum sichtbar, und der Assistent kann eine unterstützte Datei trotzdem lesen, wenn sie genannt wird: Tale liest sie beim ersten Zugriff des Assistenten, unter der Prüfung auf Zugangsdaten und der Datenschutzrichtlinie (PII) deiner Organisation. In der Textsuche erscheint sie erst nach der Indexierung.

Kommen nicht alle Dateien an, nennt der Bericht des Uploads die übrigen mit Grund: **Übersprungen** sind Dateien, die schon vor dem Hochladen an der Typ- oder Größenprüfung gescheitert sind. **Nicht hinzugefügt** sind Dateien, die Tale abgelehnt hat. Organisationsregeln können Datei- und Speichergrenzen weiter einschränken. Versuche bei einem fehlgeschlagenen Upload zuerst eine kleine unterstützte Datei. Ein Admin kann [Richtlinien und Limits](/de/platform/admin/governance/policies-and-limits), Speicher und Embedding-Modell prüfen.

## Wenn Dateien oder Ordner nicht laden

Kann der Tab die Dateien oder Ordner des Projekts nicht laden, sagt ein Hinweis über dem Dateibaum, was fehlgeschlagen ist, und bietet **Erneut versuchen** an. Tale zeigt das Projekt wegen eines Ladefehlers nie als leer an:

- Scheitern nur die Ordner, bleiben alle geladenen Dateien aufgeführt. Dateien auf der obersten Ebene stehen an ihrem Platz, Dateien in Ordnern erscheinen unter **Dateien in Ordnern**, bis die Ordner geladen sind.
- Scheitern nur die Dateien, bleiben die Ordner sichtbar, und der Hinweis sagt, dass die Dateien fehlen.
- Scheitert eine Aktualisierung, nachdem der Baum geladen war, behält er seinen Stand, und der Hinweis sagt, dass er veraltet sein kann.

**Erneut versuchen** wiederholt nur den fehlgeschlagenen Abruf; aufgeklappte und ausgewählte Ordner bleiben erhalten. Scheitert es immer wieder, bitte einen Administrator zu prüfen, ob die Dienste von Tale laufen.

Für den **Versionsverlauf** einer Datei gilt dasselbe. Lassen sich ihre Versionen nicht laden, sagt der Dialog das und bietet **Erneut versuchen** an; bereits angezeigte Versionen bleiben aufgeführt, und der Hinweis sagt, dass sie veraltet sein können. Ein Link, der den Versionsverlauf einer Datei direkt öffnet, geht nicht verloren, wenn Tale die Datei nicht abrufen kann: Er bleibt in der Adresse, und der Hinweis über dem Dateibaum bietet **Erneut versuchen** an. Dass es für die Datei noch keinen Versionsverlauf gibt, meldet Tale nur, wenn der Abruf keine solche Datei findet.

## Im Projektchat nach Dateien fragen

Öffne **Chats** in diesem Projekt, starte ein Gespräch und frage nach Dateiname oder Thema. Der Assistent kann Dateien dieses Projekts und zugängliche Dokumente der Wissensbibliothek abrufen. Dateien anderer Projekte erreicht er von hier aus nicht.

Der allgemeine Organisationschat durchsucht keine Projektdateien. Solange sie zum Projekt gehören, stehen sie weder in der Dokumentliste der Organisation noch in deren WebDAV-Bibliothek. Wer sie lesen darf, bestimmt der Projektzugriff. Separate Team-Zuordnungen gibt es bei Projektdateien nicht.

## Gelenkte Dateien mit Prüfverlauf ersetzen

Ein erneuter Upload unter demselben Namen erstellt ein separates Dokument. Ein gleicher Dateiname verknüpft keine Revisionen. Soll eine Freigabe an genau die geprüfte Datei gebunden bleiben, wähle im Zeilenmenü **Als gelenktes Dokument führen**.

Das gelenkte Dokument startet als Entwurf. **Datei ersetzen** aktualisiert einen Entwurf oder öffnet aus einer genehmigten Version den nächsten Entwurf, ohne die genehmigte Version zu verändern. **Zum Review einreichen** friert den Entwurf für den benannten Reviewer ein. [Gelenkte Dokumente](/de/platform/knowledge/documents) erklärt den gesamten Ablauf und die Regeln für Reviewer.

## Wenn ein Serverordner das Projekt füllt

Ein Projekt kann die Dokumente eines Ordners auf einem WebDAV-Server enthalten, etwa auf einem Synology NAS. Die Dateien des Ordners liegen oben im Tab **Wissen**, seine Unterordner direkt darunter, ohne einen Ordner, der nach dem Serverordner benannt ist; Tale liest den Server etwa alle 15 Minuten. [So arbeitet eine Synchronisierung](/de/platform/knowledge/webdav-import#so-arbeitet-eine-synchronisierung) erklärt die Durchläufe.

Eine Zeile über den Dateien sagt, wie die Synchronisierung läuft: **Wird mit einem Ordner auf einem Server synchronisiert**, **Die Synchronisierung mit dem Serverordner ist fehlgeschlagen**, **Die Verbindung zum Server muss erneuert werden, damit die Synchronisierung weiterläuft**, **2 Dateien des Serverordners konnten nicht synchronisiert werden** (oder eine andere Zahl) oder **Pausiert, solange das Projekt archiviert ist**. Ist eine Synchronisierung fehlgeschlagen, öffnet das Server-Symbol neben der Zeile die Ursache. Das Mitglied, über dessen Verbindung die Synchronisierung läuft, kann den Server dort erneut verbinden, alle anderen lesen, wen sie fragen können; ein neuer Synchronisierungsimport desselben Ordners übernimmt die Synchronisierung eines Projekts nicht. Ist ein Durchlauf gelungen, hat aber einige Dateien ausgelassen, trägt das Symbol stattdessen ein Warnzeichen: Wähle es, um die ersten Dateien zu sehen und warum jede draußen blieb, zum Beispiel eine Datei, die schon ein Dokument der Bibliothek oder eines anderen Projekts ist. Der Rest des Ordners ist im Projekt, Tale versucht es etwa alle 15 Minuten erneut, und niemand wird benachrichtigt.

Die Ordner, die die Synchronisierung füllt, lassen sich nicht umbenennen oder löschen, solange sie aktiv ist, weil der nächste Durchlauf sie neu aufbauen würde; beim Löschen meldet Tale, dass der Ordner mit einem Server synchronisiert wird. Was du selbst anlegst, bleibt deins: Dateien oben oder in einem Ordner und Ordner, in denen keine Datei der Synchronisierung liegt. Ein Durchlauf ändert oder entfernt sie nie, und eine Datei von dir mit dem Namen einer Serverdatei bleibt neben ihr bestehen.

## In die Wissensbibliothek verschieben oder löschen

**Aus Projekt entfernen** verschiebt die Datei in die Wissensbibliothek der Organisation. Die Datei wird dabei nicht gelöscht.

<Warning>

Durch das Entfernen aus dem Projekt wird die Datei für alle Personen der Organisation sichtbar. Verwende diese Aktion nur, wenn du diesen größeren Personenkreis erreichen möchtest. Lies die Bestätigung vor dem Fortfahren.

</Warning>

Soll die Datei vollständig entfernt werden, nutze **Löschen** im Zeilenmenü und lies die Bestätigung. Das Löschen eines Ordners entfernt auch seine Dateien, Unterordner und Sucheinträge. Über den Dateibaum lassen sich diese Aktionen nicht rückgängig machen. Ein Legal Hold oder geschützte gelenkte Dokumente können das Löschen verhindern.

**Löschen** steht für hochgeladene Dateien und für Dateien bereit, die ein Agent im Projekt angelegt hat, etwa Lesungen oder erzeugte Berichte. Eine über einen Connector synchronisierte Datei bietet im Projekt kein Löschen an, weil die nächste Synchronisierung sie wiederherstellen würde; entferne sie stattdessen an ihrer Quelle. Eine Datei, die die WebDAV-Synchronisierung eines Projekts hält, bietet auch **Aus Projekt entfernen** nicht an: Sie käme beim nächsten Durchlauf ins Projekt zurück und ließe die Synchronisierung scheitern, solange sie in der Bibliothek liegt.

Wird eine Datei in mehreren unabhängigen Projekten gebraucht, eignet sich möglicherweise eine passend freigegebene Kopie in der [Wissensbibliothek](/de/platform/knowledge/documents). Vermeide mehrere widersprüchliche Fassungen derselben Richtlinie.
