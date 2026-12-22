---
title: Dokumente
description: Lade gemeinsame Referenzdateien hoch, prüfe ihre Suchbarkeit und halte Importe sowie freigegebene Revisionen aktuell.
---

Unter **Wissen > Dokumente** gehören Dateien in die gemeinsame Bibliothek: Richtlinien, Anleitungen, Berichte und Belege. Mitglieder lesen Dokumente innerhalb ihrer Zugriffsrechte. Redakteure und höhere Rollen können sie hochladen und verwalten. Material für ein einzelnes Projekt gehört auf dessen [Wissen-Tab](/de/platform/projects/manage-files).

<Frame caption="Die Dokumentliste verbindet Originaldatei, Herkunft, Indexierungsstatus und Team-Zugriff. Die Ansicht ist auf hochgeladene, indexierte Dateien gefiltert.">

![Der Dokumente-Tab zeigt gemeinsame Dateien mit Größe, Quelle, RAG-Status und Team-Spalten.](/images/get-started/documents-list.webp)

</Frame>

## Vom Gerät hochladen

1. Öffne **Wissen > Dokumente** und den gewünschten Zielordner. Lege bei Bedarf mit **Neuer Ordner** einen an.
2. Wähle **Dokumente hochladen > Von deinem Gerät** und die Dateien.
3. Warte auf den Abschluss des Uploads und suche die Zeilen in der Tabelle.
4. Öffne ein Dokument, um Vorschau und Details zu prüfen. Kontrolliere den **RAG-Status**, bevor du den Assistenten nach seinem Inhalt fragst.

Wähle einen aussagekräftigen Dateinamen. Ein Datum oder eine Revision hilft, Quellen auseinanderzuhalten. Eine weitere Datei mit demselben Namen wird als eigenes Dokument angelegt; sie ersetzt die vorhandene nicht.

## Upload und Suchbarkeit unterscheiden

Eine gespeicherte Datei ist nicht automatisch durchsuchbar. Tale muss zuerst ihren Text auslesen können, um sie für die Wissenssuche zu indexieren.

| Format | Was du erwarten kannst |
| --- | --- |
| PDF mit eingebettetem Text, `.docx`, `.xlsx`, `.pptx`, `.odt`, CSV, reiner Text | Textextraktion und Indexierung werden unterstützt. Prüfe das Ergebnis für die konkrete Datei. |
| Ältere Office-Formate `.doc`, `.xls`, `.ppt` | Speichern und Herunterladen sind möglich. Konvertiere sie zur Indexierung in ein modernes Format. |
| Bilder wie JPG, PNG, GIF, WEBP | Speichern und Herunterladen sind möglich. Der Wissensindex liest daraus keinen Text aus. |
| Microsoft-Loop-Seiten (`.loop`) aus Microsoft 365 | Sie werden als das PDF importiert, das Microsoft aus der Seite erstellt, benannt nach der Seite mit angehängtem `.pdf`, und wie jedes PDF indexiert. Eine Seite, die Microsoft nicht umwandelt oder die größer als 2 MB ist, wird unverändert übernommen und erhält den Status **Nicht unterstützt**. |
| Hochgeladene Loop-Seiten (`.loop`) und `.fluid`-Dateien | Speichern und Herunterladen sind möglich. Tale kann ihren Text nicht auslesen, daher erhalten sie den Status **Nicht unterstützt**. Damit eine Loop-Seite durchsuchbar wird, importiere sie aus Microsoft 365. |
| Gescanntes PDF ohne lesbaren Text | Stelle eine Fassung mit OCR oder Text bereit, wenn der Inhalt durchsuchbar sein soll. |

Wiederholtes Indexieren macht ein nicht unterstütztes Format nicht durchsuchbar. Für Fragen zu einem Bild siehe [Chat-Anhänge](/de/platform/chat/attachments): Ein verfügbares Bildmodell kann es dort direkt lesen.

## Den Indexierungsstatus lesen

| Status | Bedeutung und nächster Schritt |
| --- | --- |
| **In Warteschlange** | Wartet auf einen freien Indexierungsplatz. Eine ausgelastete Bibliothek verarbeitet Dateien nach und nach, die ältesten zuerst; eine an eine Chatnachricht angehängte Datei kommt vorher an die Reihe, wenn eine Nachricht auf ihren Index wartet. |
| **Wird indexiert** | Der Text wird für die Suche vorbereitet. Warte mit der Prüfung der Quelle. |
| **Indexiert** | Die Indexierung ist abgeschlossen. Stelle eine konkrete Frage und öffne den Quellenbeleg. |
| **Neuindexierung nötig** | Der Index ist veraltet. Nutze **Indexierung erneut versuchen** neben der Statusanzeige. |
| **Wartet auf ein Nutzungslimit** | Ein Nutzungslimit, das für die Person gilt, für die das Dokument indexiert wird, ist erreicht. Die Indexierung läuft von selbst weiter, spätestens eine Stunde nachdem das Limit zurückgesetzt oder erhöht wurde; an der Datei ist nichts zu beheben. |
| **Fehlgeschlagen** | Lies den Fehler, behebe die Ursache und versuche es erneut. |
| **Nicht unterstützt** | Dieser Dateiinhalt lässt sich nicht indexieren: etwa bei einem ungeeigneten Format, leerem oder unlesbarem Text oder einer beschädigten PDF-Datei. Öffne die Statusanzeige für die Ursache. |
| **Nicht indexiert** | Es liegt kein abgeschlossener Index vor. Prüfe die Datei und starte die Indexierung, wenn angeboten. |

Unterbrochene Vorgänge werden im Hintergrund wieder aufgenommen oder melden einen Fehler mit Wiederholungsoption. Bleibt der Status stehen, gib einem Administrator Dokumentname und Fehlermeldung. Er kann Indexierungsdienste und Embedding-Konfiguration prüfen. Fehlgeschlagene und nicht unterstützte Dateien belegen weiterhin Speicher, bis du sie entfernst.

## Ein Indexierungsproblem beheben

Klicke auf **Fehlgeschlagen** oder **Nicht unterstützt**, um die Erklärung zu lesen. Entscheidend für die Abhilfe ist die Ursache, nicht allein die Dateiendung.

| Ursache | Nächster Schritt |
| --- | --- |
| Nicht unterstütztes Format oder Bild | Konvertiere die Quelle in ein unterstütztes Dokument mit lesbarem Text. Ein Bild-Upload allein führt keine OCR für die Wissenssuche aus. |
| Leerer Text oder gescannte PDF-Datei ohne Textebene | Ergänze den fehlenden Inhalt oder stelle eine OCR-verarbeitete Fassung bereit. Nur Leerzeichen und Zeilenumbrüche zählen ebenfalls als leer. |
| Binärdaten mit einer Textdateiendung | Exportiere lesbaren Text, möglichst in UTF-8. Das Umbenennen einer Binärdatei in `.txt` konvertiert sie nicht. |
| PDF-Datei lässt sich nicht auslesen | Prüfe, ob sich das Original öffnen lässt. Entferne einen Kennwortschutz, soweit erlaubt, oder exportiere eine neue PDF-Datei. Bei beschädigten Office-Dateien kann stattdessen ein allgemeiner Indexierungsfehler erscheinen; prüfe das Original vor weiteren Versuchen. |
| Die Datei braucht mehr Arbeitsspeicher, als der Server einer Datei gibt | Tale liest jede Datei innerhalb eines Speicherlimits, damit eine große Datei nicht den ganzen Server mitreißt. Die Erklärung nennt das Limit und die Einstellung, die es anhebt. Gib einem Administrator des Servers Dokumentname und Erklärung. Sobald das [Limit angehoben](/de/self-hosted/configuration/environment-reference#file-memory) ist, nutze **Indexierung erneut versuchen**. Lässt sich das Limit nicht anheben, teile die Datei auf, zum Beispiel eine Tabelle nach Jahren, und lade die Teile hoch. |
| Ein Zugangsschlüssel oder eine Datenschutzregel blockiert die Indexierung | Entferne die Zugangsdaten aus der Quelle oder lass einen Administrator die gemeldete Richtlinie prüfen. Lade danach das korrigierte Material hoch oder versuche es nach der Konfigurationskorrektur erneut. |
| Das Dokument ließ sich nicht auf personenbezogene Daten prüfen | Der **PII-Schutz** der Organisation konnte das Dokument nicht scannen. Tale hat es deshalb nicht indexiert, statt ungeprüften Text durchsuchbar zu machen, ganz gleich, ob der Schutz Treffer maskiert, blockiert oder tokenisiert. Die Erklärung nennt, ob sich der Schutz nicht starten ließ oder ob ein Teil des Dokuments nicht geprüft werden konnte; die Ursache steht im Log der Plattform. Gib einem Administrator Dokumentname und Erklärung. Ließ sich der Schutz nicht starten, stellt Tale das Dokument von selbst wieder in die Warteschlange, sobald der Schutz wieder funktioniert: wenn die reparierte Plattform startet, oder innerhalb einer Stunde, wenn die Reparatur keinen Neustart brauchte; ein großer Rückstand verteilt sich auf die folgenden Stunden. Ein Dokument, das sich teilweise nicht prüfen ließ, versucht Tale nicht von selbst erneut, weil es auf dieselbe Weise scheitern würde. Das Speichern der Einstellungen zum PII-Schutz unter **Einstellungen > Richtlinien > Guardrails**, auch ohne Änderung, stellt jedes solche Dokument nach etwa 15 Sekunden wieder in die Warteschlange, gleich aus welchem Grund. Beides gilt auch für jede E-Mail, die Tale auf dieselbe Weise nicht prüfen konnte. Für ein einzelnes Dokument nutze **Indexierung erneut versuchen**. |
| Embedding-Modell fehlt oder der Anbieter lehnt das Konto ab | Ein Administrator muss das Modell unter **Einstellungen > Datenresidenz** konfigurieren oder Schlüssel, Modellzugriff, Tarif beziehungsweise Guthaben beim Anbieter korrigieren. Versuche es danach erneut. |
| Zugangsdaten für das Embedding fehlen oder sind unbrauchbar | Die Zugangsdaten, die das Embedding-Modell verwendet, wurden gelöscht oder deaktiviert, der Anbieter hat keinen Standard mehr (**Einstellungen > Datenresidenz** zeigt **Zugangsdaten fehlen**), oder ihr Geheimnis lässt sich nicht lesen: Es wurde mit einem früheren Verschlüsselungsschlüssel gespeichert, oder die Zugangsdaten verweisen auf eine Umgebungsvariable, die der Server nicht setzt. Ein Administrator legt die Zugangsdaten unter **Einstellungen > KI-Anbieter** an oder repariert sie oder wählt andere für das Embedding-Modell. Jede dieser Speicherungen stellt die betroffenen Dokumente wieder in die Warteschlange. Wurde der Fehler auf dem Server selbst behoben, etwa durch das Setzen der Umgebungsvariable, nutze **Indexierung erneut versuchen**. |
| Vorübergehender Fehler beim Anbieter oder Indexierungsdienst | Hintergrundaufträge wiederholen vorübergehende Fehler. Bleibt der Fehler bestehen, gib einem Administrator Dokumentname und Meldung. Nach der Reparatur nutze **Indexierung erneut versuchen**. |
| Ein Nutzungslimit ist erreicht | Beim Indexieren wird Text über das Embedding-Modell in Vektoren umgewandelt. Das zählt für die Limits der Person, für die das Dokument indexiert wird: wer es hochgeladen hat, wem ein synchronisiertes Laufwerk gehört, oder die Organisation bei einem E-Mail-Anhang. Das Dokument zeigt **Wartet auf ein Nutzungslimit** und läuft von selbst weiter, spätestens eine Stunde nachdem das Limit zurückgesetzt wurde oder ein Administrator es unter **Einstellungen > Richtlinien > Richtlinien & Limits** erhöht hat. |
| Suchindex wird neu aufgebaut oder Reparatur fehlgeschlagen | Der Neuaufbau kann automatisch abschließen. Scheitert die Reparatur, muss der Betreiber die Wissensdatenbank reparieren oder wiederherstellen, bevor ein neuer Versuch hilft. |

Bei **Nicht unterstützt** gibt es keine Wiederholungsaktion: Dieselben Dateiinhalte würden wieder scheitern. Auch bei **Fehlgeschlagen** kann zuerst eine Änderung an Quelle oder Konfiguration nötig sein. Anwendungen unterscheiden die Fälle anhand von `indexing.errorCode`; die [API-Referenz](/de/develop/api-reference) führt die stabilen Codes auf.

<Frame caption="Der Statusdialog erklärt, dass dieses Dokument keinen indexierbaren Text enthält. Ergänze lesbaren Inhalt vor dem erneuten Upload.">

![Der englische Statusdialog meldet ein leeres Dokument oder einen Scan ohne Textebene und empfiehlt eine lesbare Textversion.](/images/platform/document-indexing-unsupported.webp)

</Frame>

## Wenn die Dokumente nicht geladen werden

**Dokumente** listet Ordner und Dokumente aus zwei getrennten Abrufen auf. Lassen sich die Dokumente nicht laden, gibt Tale die Ordner nicht als den ganzen Inhalt aus:

- Die Ordner bleiben in der Liste, und du kannst sie weiter öffnen. Ein Hinweis über der Tabelle sagt, dass die Dokumente nicht geladen werden konnten, und bietet **Erneut versuchen** an. Das wiederholt den Abruf, ohne dass du die Seite neu laden musst.
- Die Anzahl unter der Tabelle sagt, dass nur die ersten Einträge angezeigt werden und der Rest nicht geladen werden konnte. Eine Suche umfasst nur, was aufgelistet ist.
- Waren bereits Dokumente zu sehen, als eine Aktualisierung fehlschlug, bleiben sie stehen, und der Hinweis sagt, dass die Liste unvollständig oder veraltet sein kann.
- Während du es erneut versuchst, bleiben die Zeilen sichtbar, und deine Suche, deine Filter und ein geöffneter Dialog bleiben erhalten.
- Lässt sich gar nichts laden, zeigt die Tabelle statt des leeren Zustands den Fehler mit **Erneut versuchen**.

Ein Ordner, der wirklich keine Dokumente enthält, zeigt seine Unterordner ohne Hinweis. Scheitert **Erneut versuchen** immer wieder, bitte einen Administrator zu prüfen, ob die Dienste von Tale laufen.

## Festlegen, wer das Dokument lesen kann

Bibliotheksdokumente sind standardmäßig **Organisationsweit** zugänglich. Begrenze den Zugriff über **Team zuweisen** im Zeilenmenü auf die gewählten Teams: Die Mitglieder eines dieser Teams können das Dokument lesen, Inhaber und Admins immer. Sofern du nicht Inhaber oder Admin bist, kannst du nur Teams wählen, denen du selbst angehörst. Ein Dokument in einem Team-Ordner übernimmt die Teams des Ordners und kann kein Team außerhalb davon nennen; wird ein Dokument in einen solchen Ordner verschoben, gelten die Teams des Ordners. Diese Beschränkungen gelten auch bei der Wissenssuche. Ein Agent kann unzugängliche Dokumente nicht über die Suche sichtbar machen.

Auf der obersten Bibliotheksebene siehst du Ordner und Dokumente, die keinem Ordner zugeordnet sind. Öffne einen Ordner, um seinen Inhalt zu sehen. Ein dort abgelegtes Dokument erscheint nicht zusätzlich als Dateizeile auf der obersten Ebene.

Ordner gliedern die Bibliothek; umbenennen kannst du einen Ordner mit **Umbenennen** in seinem Zeilenmenü. Ein synchronisierter Ordner, die Ordner darin und die Ordner, die ihn enthalten, behalten ihre Namen, denn jede Synchronisierung baut diesen Pfad neu auf. Prüfe den Zugriff in der Zelle **Teams** und die Herkunft in der Spalte **Quelle**. Der Filter **Teams** grenzt die Liste auf **Organisationsweit** zugängliche Einträge, auf **Meine Teams** (alles, was eines deiner Teams sehen darf) oder auf ein Team nach Namen ein; die Auswahl steht in der Seitenadresse, sodass sich eine gefilterte Liste als Lesezeichen speichern lässt. Der Filter **Hochgeladen von** mit **Mir** zeigt die Dokumente, die du hochgeladen hast, aus allen Ordnern in einer Liste: die Dateien hinter deiner Speicheranzeige unter **Einstellungen > Nutzung**. Projektdateien haben einen eigenen Zugriffsbereich und erscheinen nicht hier. Der [Wissensüberblick](/de/platform/knowledge/overview) hilft bei der Wahl des Ablageorts.

## Aus Microsoft 365 oder Google Drive importieren

Wähle **Von Microsoft 365** oder **Von Google Drive** unter **Dokumente hochladen**. Verbinde beim ersten Mal dein Konto und erlaube den Import. Meldet Tale eine fehlende Einrichtung, muss ein Administrator den Dienst unter [Connectors](/de/platform/admin/connectors) konfigurieren. Kann Tale nicht prüfen, ob der Import eingerichtet ist, sagt der Dialog das und bietet **Erneut versuchen** statt der Schaltfläche zum Verbinden an. Verbinden kannst du, sobald die Prüfung klappt.

Wähle Dateien oder Ordner und anschließend den Importmodus:

| Modus | Ergebnis |
| --- | --- |
| **Einmaliger Import** | Kopiert die Auswahl einmal und erhält die Ordnerstruktur. Spätere Änderungen an der Quelle ändern die Kopie nicht. |
| **Synchronisierungsimport** | Hält die unterstützte Auswahl aktuell. Neue Dateien folgen bei einem späteren Abgleich; Änderungen werden neu indexiert; an der Quelle gelöschte Dateien verschwinden aus dem Abbild. |

In der Bibliothek zeigt die Spalte **Quelle**, woher eine Datei stammt. Eine importierte Datei trägt das Logo von OneDrive, SharePoint oder Google Drive oder, wenn sie von einem WebDAV-Server stammt, ein Server-Symbol. Kreispfeile neben dem Logo bedeuten, dass ein Synchronisierungsimport die Datei aktuell hält; sie stehen auch beim synchronisierten Ordner selbst. Durchgestrichene Kreispfeile stehen für einen einmaligen Import. Hochgeladene Dateien, von einem Agenten oder einer Automatisierung geschriebene Dateien, Wissenseinträge und API-Importe zeigen jeweils ein eigenes Symbol. Zeigst du auf ein Symbol, erscheint die Quelle als Text.

Ein neuer Ordnerabgleich kann auch einen früheren Import umordnen. Ist dieselbe Quelldatei bereits in Tale vorhanden, übernimmt die Synchronisierung dieses Dokument und verschiebt es in den passenden Sync-Ordner — selbst wenn der Inhalt unverändert ist. Entscheidend ist die Identität der Quelldatei, nicht nur ihr Name. Gibt es keinen Zielordner für den Abgleich, bleibt die bisherige Ablage erhalten.

Bei Microsoft 365 stehen **Mein OneDrive** und **SharePoint-Websites** zur Wahl. Die Synchronisierung unterstützt persönliche OneDrive-Ordner; SharePoint wird einmalig importiert. Wähle bei Google Drive aus Mein Drive. Native Google Docs, Tabellen und Präsentationen werden übersprungen. Exportiere sie zuerst als PDF oder Office-Dateien.

Ist ein Ordner zu groß für eine vollständige Auflistung, lehnt Tale den Import ab. Wähle kleinere Unterordner oder nutze die Synchronisierung, soweit unterstützt. Wird der ausgewählte Quellordner oder die Quelldatei gelöscht, entfernt Tale das Abbild und beendet die Synchronisierung.

Am Ende eines Imports meldet ein Hinweis das Ergebnis. **Import abgeschlossen** zählt die Dateien, die dieser Import übernommen hat, zusammen mit denen, die ein früherer Import schon unverändert übernommen hatte. Konnten nicht alle Dateien importiert werden, erscheint stattdessen eine Warnung wie **3 von 4 Dateien importiert**. Hat die erste fehlgeschlagene Datei einen Grund, den Tale anzeigen kann, etwa eine Datei über der Upload-Grenze, nennt die Warnung diese Datei und den Grund. Konnte keine Datei importiert werden, lautet der Hinweis **Import fehlgeschlagen**. Wenn die Dateiauswahl noch offen ist, importiere erneut, um die fehlgeschlagenen Dateien noch einmal zu versuchen. Bereits importierte Dateien werden übersprungen.

Endet der Zugriff auf dein Microsoft-365- oder Google-Drive-Konto während eines Imports, etwa weil die Verbindung getrennt wurde oder abgelaufen ist, öffnet Tale statt eines Hinweises **Microsoft 365 erneut verbinden** oder **Google Drive erneut verbinden**, solange die Dateiauswahl noch offen ist. Der Dialog sagt, wie viele Dateien bis dahin importiert wurden; diese Dateien bleiben erhalten. Verbinde dein Konto erneut und importiere dann dieselben Dateien oder Ordner noch einmal, um den Rest zu holen. Bereits importierte Dateien werden nicht doppelt importiert.

Wenn du die Dateiauswahl schließt, läuft ein bereits gestarteter Import weiter. Sein Ergebnis erscheint als Hinweis. Eine später geöffnete Dateiauswahl bleibt mit deiner neuen Auswahl erhalten. Ist der Zugriff abgelaufen, öffne den Import erneut, um dein Konto wieder zu verbinden.

Eine Synchronisierung läuft etwa alle 15 Minuten über das Konto des Mitglieds, das sie eingerichtet hat. Eine an der Quelle hinzugefügte Datei erscheint innerhalb dieses Zeitfensters in ihrem Ordner und wird dann wie ein Upload indexiert. Erreicht ein Durchlauf die Quelle nicht, ersetzt die Zelle **Quelle** der Ordnerzeile die Kreispfeile durch ein rotes Warnzeichen mit dem Hinweis **Sync-Fehler** — oder durch einen roten gezogenen Stecker mit dem Hinweis **Neu verbinden**, wenn die Microsoft-365-, Google-Drive- oder WebDAV-Verbindung dieses Mitglieds abgelaufen ist. Das Symbol öffnet die Ursache, den Beginn der Fehlschläge und das Konto, über das die Synchronisierung läuft; die bisher synchronisierten Dateien bleiben erhalten. Das Mitglied wird außerdem über die Glocke und per E-Mail benachrichtigt: bei einer abgelaufenen Verbindung sofort, sonst sobald die Synchronisierung eine Stunde lang fehlschlägt. Verbindet es das Konto erneut — der Dialog bietet das diesem Mitglied an —, läuft die Synchronisierung beim nächsten Durchlauf weiter. Jedes Mitglied, das Dokumente importieren darf, kann stattdessen einen neuen Synchronisierungsimport desselben Elements starten und die Synchronisierung über das eigene Konto übernehmen. Der Hinweis verschwindet mit dem nächsten erfolgreichen Durchlauf.

Über **Synchronisierung beenden** im Zeilenmenü bleiben die importierten Dateien erhalten, ohne weiter aktualisiert zu werden. Das Löschen des importierten Elements beendet die Synchronisierung ebenfalls. Die Originale in OneDrive, Google Drive oder auf deinem WebDAV-Server bleiben unberührt. **Google Drive trennen** im Importdialog widerruft die Verbindung; verbinde dich für weitere Importe erneut.

## Von einem WebDAV-Server importieren

Wähle **Von einem WebDAV-Server** unter **Dokumente hochladen**, um von einem eigenen WebDAV-Server zu importieren, etwa einem Synology NAS. Du gibst Adresse und Konto des Servers ein, statt ein Cloud-Konto zu autorisieren, und danach folgt dieselbe Wahl zwischen **Einmaliger Import** und **Synchronisierungsimport**. Die Spalte **Quelle**, die Hinweise **Sync-Fehler** und **Neu verbinden** sowie **Synchronisierung beenden**, wie oben beschrieben, gelten auch dafür. [Von WebDAV oder einem Synology NAS importieren](/de/platform/knowledge/webdav-import) behandelt die Verbindung, was eine Synchronisierung liest und entfernt und was zu tun ist, wenn sie stehen bleibt.

## Gelenktes Dokument überarbeiten

Nutze ein gelenktes Dokument, wenn die Freigabe mit genau der Datei verknüpft bleiben muss, die der Reviewer gesehen hat. Ersetzt du die Datei im Entwurf, aktualisiert Tale den bestehenden Datensatz; lädst du eine weitere Datei mit demselben Namen hoch, entsteht weiterhin ein separates Dokument.

<Steps>

<Step title="Gelenktes Dokument wählen">

Öffne bei einem normalen Upload das Zeilenmenü und klicke auf **Als gelenktes Dokument führen**. Der Datensatz steht danach auf `v1 · Entwurf`. Ein freigegebenes Dokument bietet **Datei ersetzen** und **Neue Revision**. Nutze **Neue Revision** nur, wenn du den nächsten Entwurf ohne Ersatzdatei brauchst.

</Step>

<Step title="Aktuelle Datei ersetzen">

Öffne das Zeilenmenü eines Entwurfs oder freigegebenen Dokuments und klicke auf **Datei ersetzen**. Wähle eine Datei im selben Format. Ein Entwurf behält seine Revision. Bei einem freigegebenen Dokument erhält Tale die freigegebene Version vN und öffnet Entwurf vN+1 erst, wenn das Ersetzen abgeschlossen ist; brichst du ab oder schlägt der Upload fehl, bleibt vN freigegeben. Ein Legal Hold blockiert beide Wege.

<Frame caption="Der Dialog nimmt genau eine Datei im vorhandenen Format des Datensatzes an.">

![Der Dialog „Datei ersetzen“ für ein gelenktes Textdokument mit einer Dateiauswahl für dasselbe Format und dem Hinweis, dass freigegebene Versionen im Verlauf bleiben.](/images/platform/controlled-document-replace-file.webp)

</Frame>

</Step>

<Step title="Revision prüfen und einreichen">

Öffne die Dokumentvorschau und prüfe, ob sie die Ersatzdatei zeigt. Öffne dann das Zeilenmenü und klicke auf **Zum Review einreichen**. Die Auswahl bietet nur Mitglieder an, die das Dokument auch öffnen können — eine Projekt-Datei verlangt Bearbeitungszugriff auf das Projekt — und nie dich selbst: Nur der Reviewer, den du benennst, kann freigeben oder Änderungen anfordern, jedes Review ist also ein zweites Augenpaar.

Der Entwurf bleibt während der Entscheidung für genau diese Datei gesperrt; der Reviewer wird über die Glocke und per E-Mail benachrichtigt, und die Entscheidung kommt über die Glocke zu dir zurück — eine Änderungsanforderung trägt das Feedback des Reviewers, das der Einreichen-Dialog vor deinem nächsten Anlauf ebenfalls zeigt.

Kann der Reviewer nicht mehr entscheiden — er hat die Organisation verlassen, wurde deaktiviert oder hat den Zugriff auf das Dokument verloren —, öffne das Zeilenmenü und klicke auf **Reviewer wechseln**: Die offene Anfrage geht an das Mitglied, das du benennst, und der Datensatz bleibt für dieselbe Datei gesperrt.

</Step>

</Steps>

## Vor dem Löschen die Inhalte prüfen

**Löschen** entfernt das Dokument und seinen indexierten Inhalt. Die Bestätigung erläutert die Folgen. Sichere eine Kopie, wenn du die Datei später brauchst. Ein erneuter Upload erzeugt ein neues Dokument.

<Warning>

Das Löschen eines Ordners entfernt seine Dateien und Unterordner endgültig. Bei einem synchronisierten Ordner werden auch Sync-Konfiguration und Verlauf entfernt. Die Originale in Microsoft 365, Google Drive oder auf einem WebDAV-Server bleiben unberührt.

</Warning>

Ein gelenktes Dokument mit einer freigegebenen Version ist vor dem Löschen geschützt, auch während der Vorbereitung eines späteren Entwurfs. Das Menü zeigt **Geschütztes gelenktes Dokument**. Ein Ordner mit einem solchen Dokument lässt sich ebenfalls nicht löschen. Auch ein Legal Hold kann Änderungen oder Löschungen sperren. Lass die konkrete Beschränkung von einem Administrator prüfen, statt sie durch doppelte Uploads zu umgehen.
