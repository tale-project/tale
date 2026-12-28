---
title: Von WebDAV oder einem Synology NAS importieren
description: Verbinde einen WebDAV-Server wie ein Synology NAS, importiere seine Dateien einmalig oder halte einen Ordner synchron und behebe eine unterbrochene Verbindung.
---

Tale kann die Dateien eines eigenen WebDAV-Servers lesen, typischerweise eines Synology NAS, und sie in **Wissen > Dokumente** übernehmen. Du importierst sie einmalig oder hältst einen Ordner synchron, sodass neue und geänderte Dateien nachfolgen. Tale liest nur: Es listet Ordner auf und lädt Dateien herunter, schreibt, benennt oder löscht auf dem Server aber nichts. Redakteure und höhere Rollen können von einem Server importieren.

## Bevor du beginnst

- Ein WebDAV-Server, den Tale erreichen kann. Installiere und aktiviere auf einem Synology NAS das Paket **WebDAV Server** und notiere seinen HTTPS-Port, standardmäßig 5006.
- Ein Konto auf diesem Server nur für Tale, das nur die Ordner lesen darf, die du importieren oder synchronisieren willst. Synology führt WebDAV Server unter den Diensten auf, die keine Zwei-Faktor-Authentifizierung unterstützen; gib dem Konto daher ein langes zufälliges Passwort und nur Leserechte.
- Die Zustimmung deiner Administration, wenn der Server in einem privaten Netz liegt, etwa ein NAS unter `192.168.1.20`, oder über reines `http://` erreicht wird. Ein Server im öffentlichen Internet über `https://` braucht keine.

Wer das NAS oder Tale betreibt, findet die Einrichtung in [Ein Synology NAS mit Tale nutzen](/de/self-hosted/configuration/synology-nas).

## Den Server verbinden

<Steps>

<Step title="Den Import öffnen">

Öffne **Wissen > Dokumente** und den Ordner, in den die Dateien sollen, und wähle **Dokumente hochladen > Von einem WebDAV-Server**. Beim ersten Mal heißt der Dialog **WebDAV-Server verbinden**.

</Step>

<Step title="Adresse und Konto eingeben">

Fülle **Serveradresse**, **Benutzername** und **Passwort** aus. Die Adresse besteht aus `https://`, dem Hostnamen und dem Port, zum Beispiel `https://nas.example.com:5006`; lass Benutzername und Passwort weg. Nutze auf einem Synology NAS den Port des Pakets WebDAV Server, nicht die DSM-Seite.

</Step>

<Step title="Verbinden wählen">

Tale fragt den Server mit diesen Angaben nach seinem obersten Ordner, bevor es etwas speichert. Ein falsches Passwort, eine Adresse, die kein WebDAV-Server ist, oder ein Zertifikat, das Tale nicht prüfen kann, speichert nichts, und der Dialog sagt, was zu korrigieren ist.

</Step>

</Steps>

Tale speichert das Passwort verschlüsselt und zeigt es nie wieder an. Danach steht im Dialog **Verbunden als** mit deinem Konto, daneben **Verbindung ändern** und **Trennen**. Die Verbindung gehört dir: Jedes Mitglied verbindet sich mit dem eigenen Konto, und du hast immer nur eine Verbindung.

### Wenn Tale sich nicht verbinden kann

Eine Ablehnung erscheint unter dem Feld, dem sie gilt, also der Adresse oder dem Passwort, alles andere über den Feldern. Deine Eingaben bleiben für den nächsten Versuch stehen.

| Tale sagt | Was zu tun ist |
| --- | --- |
| „Das ist keine gültige Serveradresse.“ | Verwende `https://` gefolgt vom Hostnamen, zum Beispiel `https://nas.example.com:5006`, und lass Benutzername und Passwort weg. |
| „Diese Tale-Installation erlaubt diese Adresse nicht.“ | Ein Server in einem privaten Netz und eine Adresse mit `http://` brauchen die Freigabe deiner Administration. Wende dich an sie; [Das NAS in Tale freigeben](/de/self-hosted/configuration/synology-nas#admit-nas) ist ihr Schritt. |
| „Der Server hat Benutzername oder Passwort abgelehnt.“ | Prüfe beides und versuche es erneut. |
| „Die Adresse antwortet, aber nicht als WebDAV-Server.“ | Nutze auf einem Synology NAS den Port des Pakets WebDAV Server (standardmäßig 5006), nicht die DSM-Seite. Stimmt der Port, nimm den Namen eines freigegebenen Ordners in die Adresse auf, etwa `https://nas.example.com:5006/share`: Manche Server liefern ihre oberste Ebene nicht aus. |
| „Tale erreicht den Server nicht.“ | Prüfe Adresse und Port und ob der Server eingeschaltet und von Tale aus erreichbar ist. Ein Name, den nur dein eigener Computer auflöst, etwa ein `.local`-Name, funktioniert von Tale aus womöglich nicht: Nimm die IP-Adresse des Servers oder einen DNS-Namen. |
| „Tale vertraut dem Sicherheitszertifikat des Servers nicht.“ | Tale prüft das Zertifikat wie ein Browser, ein selbst signiertes scheitert. Der Server braucht ein Zertifikat einer vertrauenswürdigen Zertifizierungsstelle, oder deine Administration muss dafür sorgen, dass Tale ihm vertraut; [Dem NAS ein Zertifikat geben, dem Tale vertraut](/de/self-hosted/configuration/synology-nas#nas-certificate) ist ihr Schritt. |
| „Der Server hat den Zugriff verweigert.“ | Prüfe, ob das Konto diesen Ordner lesen darf. Der DSM-Benutzer braucht auf einem Synology NAS die Berechtigung für WebDAV Server und Leserechte auf dem freigegebenen Ordner. |
| „Der Server hat unter dieser Adresse keinen Ordner.“ | Er wurde vielleicht verschoben oder gelöscht. Prüfe die Adresse oder wähle einen anderen Ordner. |
| „Dieser Ordner enthält mehr Elemente, als Tale auflisten kann.“ | Wähle einen Ordner mit weniger Elementen. |
| „Der Server hat einen Fehler gemeldet.“ | Versuche es gleich noch einmal und prüfe den Server, falls es immer wieder passiert. |

## Auswählen, was importiert wird

Nach dem Verbinden listet der Dialog die obersten Ordner des Servers. Öffne einen Ordner, um hineinzusehen; der Pfad über der Liste, der bei **WebDAV-Server** beginnt, führt dich wieder nach oben. **Dateien und Ordner suchen** filtert den Ordner, in dem du dich befindest. Hake die gewünschten Dateien und Ordner an und wähle **Importieren (3)** mit der Zahl deiner Auswahl. Du kannst höchstens 100 Elemente auf einmal anhaken; hake für mehr stattdessen den Ordner an, der sie enthält.

## Einmalig importieren oder einen Ordner synchron halten

**Importeinstellungen** fragt, wie die Auswahl importiert wird:

| Modus | Ergebnis |
| --- | --- |
| **Einmaliger Import** | Kopiert die Auswahl einmal und erhält die Ordnerstruktur. Spätere Änderungen auf dem Server ändern die Kopie nicht. |
| **Synchronisierungsimport** | Hält die Auswahl aktuell. Neue Dateien folgen bei einem späteren Durchlauf, geänderte Dateien werden neu gelesen und neu indexiert, und auf dem Server gelöschte Dateien werden aus Tale entfernt. |

Die Dateien landen in dem Ordner, den du beim Wählen von **Dokumente hochladen** geöffnet hattest, oder oben in der Bibliothek, wenn keiner offen war; ein synchronisierter Ordner entsteht darin. Wähle unter **Teams zuweisen** das Team, dem die Dokumente gehören, standardmäßig **Organisationsweit**; der Ordner eines Teams gibt seinen Dateien dieses Team. [Festlegen, wer das Dokument lesen kann](/de/platform/knowledge/documents#festlegen-wer-das-dokument-lesen-kann) erklärt den Zugriff. Wähle dann **3 Elemente importieren** oder **3 Elemente synchronisieren**; **Zurück** führt zur Liste.

## Ein einmaliger Import

Er übernimmt höchstens 500 Dateien. Tale löst die gewählten Ordner auf dem Server auf, bevor es etwas herunterlädt; eine Auswahl von mehr als 500 Dateien importiert daher nichts und meldet: „Ein einmaliger Import übernimmt höchstens 500 Dateien. Wähle weniger Dateien aus oder halte den Ordner stattdessen synchron.“

Tale liest die Dateien, bevor es antwortet; ein Hinweis, **Import gestartet**, zeigt dir, dass es arbeitet. Er endet mit **Import abgeschlossen** und einer Zahl wie „12 von 12 Dateien importiert“, mit einer Warnung wie **3 von 4 Dateien importiert** oder mit **Import fehlgeschlagen**. [Die Hinweise funktionieren wie bei den anderen Importen](/de/platform/knowledge/documents#aus-microsoft-365-oder-google-drive-importieren), und bereits importierte Dateien werden beim nächsten Import übersprungen.

Endet die Verbindung während eines Imports, etwa weil sich das Passwort auf dem Server geändert hat, wechselt der Dialog zu **WebDAV-Server erneut verbinden** und sagt, wie viele Dateien angekommen sind; sie bleiben erhalten. Verbinde erneut und importiere dann dieselben Dateien noch einmal, um den Rest zu holen. Bereits importierte Dateien werden nicht doppelt importiert.

## So arbeitet eine Synchronisierung

**Synchronisierungsimport** antwortet sofort. Tale legt für jeden angehakten Ordner und jede angehakte Datei eine Synchronisierung an, erstellt den Ordner, den sie füllt, und reiht den ersten Durchlauf ein. **Synchronisierung gestartet** sagt das, und die Dateien erscheinen, sobald der Durchlauf sie liest.

- Eine Synchronisierung prüft den Server etwa alle 15 Minuten, über die Verbindung des Mitglieds, das sie eingerichtet hat. Eine auf dem Server hinzugefügte Datei erscheint innerhalb dieses Zeitfensters und wird dann wie ein Upload indexiert.
- Tale vergleicht Größe und Änderungszeit jeder Datei, wie der Server sie meldet, mit dem, was es hält. Eine Datei, die sich in einem von beiden geändert hat, wird neu gelesen und neu indexiert; eine unveränderte wird bei jedem Durchlauf übersprungen.
- Eine Datei wird nur dann aus Tale entfernt, wenn die Liste ihres Ordners auf dem Server sie nicht mehr nennt. Ein Server, der ausgeschaltet ist, den Zugriff verweigert oder einen Fehler meldet, entfernt nichts: Der Durchlauf scheitert, und deine Dokumente bleiben.
- Ein Server kennt eine Datei an ihrem Pfad. Eine Datei, die du auf dem NAS umbenennst oder verschiebst, ist deshalb eine Entfernung und eine neue Datei: Tale entfernt das Dokument und holt die Datei als neues Dokument erneut herein.
- Ein synchronisierter Ordner, den Tale auf dem Server nicht findet, weil er umbenannt oder verschoben wurde oder seine Freigabe gerade nicht eingebunden ist, lässt den Durchlauf scheitern und entfernt nichts. Ebenso ein Ordner, der gar keine Dateien auflistet, während Tale Dateien aus ihm hält. Die Synchronisierung bleibt bestehen, und der nächste Durchlauf nimmt den Ordner wieder auf, sobald er unter seiner Adresse zurück ist. Dass die Dateien endgültig weg sind, sagst du mit **Synchronisierung beenden** (die Dokumente bleiben) oder indem du den Synchronisierungsordner löschst (die Dokumente gehen). Die Synchronisierung eines Projekts, die die Automatisierung angelegt hat, ist bei einem umbenannten Ordner die Ausnahme: Sie findet den Ordner über seine ID wieder ([Jedem Ordner ein eigenes Projekt geben](#project-per-folder)).
- Eine Antwort, die den angeforderten Ordner nicht nennt, etwa eine Anmeldeseite einer Firewall, ist ein Fehler und nie ein leerer Ordner.
- Tale überspringt, was Server und Editoren neben Dokumenten ablegen: die Ordner `@eaDir`, `#recycle` und `#snapshot` von Synology, Systemdateien wie `.DS_Store`, `Thumbs.db` und `desktop.ini` sowie Sperr- und temporäre Dateien von Editoren wie `~$`-Dateien, `.tmp`-Dateien und `.part`-Dateien.
- Eine Datei über der Upload-Grenze von Tale wird nicht übernommen, wie bei den anderen Importen.
- Ein Serverordner wird nur einmal synchronisiert. **Synchronisierungsimport** lehnt einen Ordner ab, den ein Projekt bereits synchronisiert, ebenso einen Ordner darin und einen Ordner, der ihn enthält. Er sagt, dass sich der Ordner mit einem Ordner überschneidet, den ein Projekt synchronisiert, und legt nichts an. Die Dateien des Ordners eines Projekts gehören allein dem Projekt; die Bibliothek spiegelt sie deshalb nicht zusätzlich. Eine Synchronisierung, die du beendest, belegt ihren Ordner nicht mehr, sodass eine Automatisierung dann ein Projekt dafür anlegen kann; die Dateien, die sie bereits importiert hat, bleiben in der Bibliothek.

Ein Ordner, der zu groß zum Auflisten ist, lässt den Durchlauf scheitern, und deswegen wird nichts entfernt: Wähle stattdessen kleinere Ordner. Die Grenzen:

| Grenze | Wert |
| --- | --- |
| Einmaliger Import | 500 Dateien |
| Auf einmal angehakte Elemente | 100 |
| Auflistung eines Ordners | 10.000 Einträge |
| Ein synchronisierter Ordner | 20.000 Dateien und 5.000 Ordner; Unterordner tiefer als 20 Ebenen werden nicht gelesen |

## Nach dem Import

Die Dokumente erscheinen im Ordner und werden wie ein Upload im Hintergrund indexiert. Kontrolliere den **RAG-Status**, bevor du den Assistenten danach fragst ([Den Indexierungsstatus lesen](/de/platform/knowledge/documents#den-indexierungsstatus-lesen)).

In der Spalte **Quelle** trägt eine Datei von einem Server ein Server-Symbol, mit Kreispfeilen, wenn eine Synchronisierung sie aktuell hält, und mit denselben durchgestrichenen Pfeilen bei einem einmaligen Import. Zeige auf das Symbol, um **WebDAV-Server (synchronisiert)** oder **WebDAV-Server (nicht synchronisiert)** zu lesen. Der Filter **Quelle** mit **WebDAV-Server** zeigt nur diese Dateien.

Um die Dateien zu behalten und eine Synchronisierung zu beenden, wähle **Synchronisierung beenden** im Zeilenmenü der synchronisierten Datei oder des Ordners: Die importierten Dateien bleiben in deinem Arbeitsbereich. Das Löschen des synchronisierten Elements in Tale beendet die Synchronisierung ebenfalls. Beides ändert nichts auf dem Server. Tale schreibt dort nie, eine in Tale gelöschte Datei bleibt also auf dem NAS.

Startet ein anderes Mitglied einen Synchronisierungsimport desselben Ordners auf demselben Server, geht die Synchronisierung an dieses Mitglied über und läuft über dessen Verbindung. Ein Ordner, den ein Projekt synchronisiert, ist die Ausnahme: Er gehört dem Projekt, und ein Synchronisierungsimport dieses Ordners wird abgelehnt.

## Die Verbindung ändern oder beenden

**Verbindung ändern** im Importdialog lässt dich Adresse, Benutzernamen oder Passwort bearbeiten und prüft sie wie die erste Verbindung. Eine Synchronisierung, die für die alte Adresse angelegt wurde, scheitert mit einer Meldung, die das sagt, und ihre Dokumente bleiben: Verbinde die alte Adresse erneut oder beende diese Synchronisierungen und starte neue. Die Synchronisierung eines Projekts, die die Automatisierung angelegt hat, ist für keine Adresse angelegt: Sie liest das NAS über deine Verbindung, wie sie jetzt ist, läuft also unter der neuen Adresse weiter und behält ihre Dateien. Sagt die Dateiauswahl, ein Element gehöre zu einer anderen Serveradresse als deine aktuelle Verbindung, beginne noch einmal auf der obersten Ebene.

**Trennen** fragt zuerst nach („WebDAV-Server trennen?“) und entfernt das gespeicherte Passwort. Bereits importierte Dokumente bleiben in Tale, und Synchronisierungen, die diese Verbindung nutzen, stoppen, bis du den Server erneut verbindest; ihre Zeilen zeigen **Neu verbinden**. Ein Durchlauf, der schon läuft, behält das Passwort, mit dem er begonnen hat, bis er endet, höchstens sechs Stunden lang; die Synchronisierung hält bei ihrem nächsten Durchlauf an.

## Wenn eine Synchronisierung stehen bleibt

Kann ein Durchlauf den Server nicht lesen, ersetzt die Zelle **Quelle** der Ordnerzeile die Kreispfeile durch ein rotes Warnzeichen mit dem Hinweis **Sync-Fehler** oder durch einen roten gezogenen Stecker mit dem Hinweis **Neu verbinden**. Das Symbol öffnet die Ursache, den Beginn der Fehlschläge und die Verbindung, über die die Synchronisierung läuft. Die bisher synchronisierten Dateien bleiben erhalten.

- **Neu verbinden** heißt: Der Server hat das gespeicherte Passwort abgelehnt, oder die Verbindung wurde getrennt. Das Mitglied, dem die Verbindung gehört, sieht in diesem Dialog **WebDAV-Server erneut verbinden**: Adresse und Benutzername sind eingetragen, du gibst das Passwort ein, und die Synchronisierung läuft beim nächsten Durchlauf weiter, in etwa 15 Minuten. Andere Mitglieder lesen, wen sie fragen können, oder starten einen neuen Synchronisierungsimport desselben Elements und übernehmen die Synchronisierung über die eigene Verbindung. Die Synchronisierung eines Projekts lässt sich so nicht übernehmen: Ihr Dialog im Tab **Wissen** des Projekts nennt nur, wen du fragen kannst.
- **Sync-Fehler** betrifft, was sich von selbst erledigen kann: Tale versucht es etwa alle 15 Minuten erneut und entfernt den Hinweis, sobald ein Durchlauf gelingt. Die Fehlerdetails nennen die Ursache: ein Server, der aus oder nicht erreichbar ist, ein abgelaufenes Zertifikat, ein Ordner, der zu groß zum Auflisten ist, ein synchronisierter Ordner, der umbenannt oder verschoben wurde oder dessen Freigabe nicht eingebunden ist, ein Ordner, der keine Dateien auflistet, während Tale Dateien aus ihm hält, ein Server, den deine Administration nicht mehr erlaubt (die Meldung nennt den Host; niemand muss sich neu verbinden, und die Dokumente bleiben), eine Synchronisierung für eine Adresse, die du inzwischen ersetzt hast, oder die Synchronisierung eines Projekts, dessen Mitglied die Organisation verlassen hat oder das Projekt nicht mehr ändern darf ([Wenn das Mitglied geht](/de/platform/automations/projects-from-folders#member-leaves)). Die Synchronisierung eines Projekts, die die Automatisierung angelegt hat, folgt einem umbenannten Ordner und einer neuen Adresse; bei ihr ist die Ursache ein Ordner, den sie nicht über dessen ID findet. [Was jeder Fall bewirkt](/de/platform/automations/projects-from-folders#follows) listet sie auf.

Einen Server, der nur nicht erreichbar ist, lastet Tale nie dem Passwort an: Eine Zeitüberschreitung, eine abgelehnte Verbindung oder ein Serverfehler lässt einen Durchlauf scheitern, und der nächste versucht es erneut.

Auch ein Durchlauf, der sein Zeitlimit von sechs Stunden erreicht, ist kein Scheitern: Er hält nach der Datei an, bei der er ist, behält, was er gelesen hat, und zeigt kein Warnzeichen, und der nächste Durchlauf macht weiter. Ein Neustart von Tale hält einen Durchlauf nur dann ebenso an, wenn die Datei, bei der er ist, oder die Auflistung des Ordners innerhalb der 90 Sekunden endet, die ein Worker standardmäßig auf seine Jobs wartet. Ein Neustart mitten in einer längeren Auflistung oder einem längeren Download unterbricht den Durchlauf mittendrin: Auch das zeigt kein Warnzeichen, und die Synchronisierung macht etwa 30 bis 45 Minuten später weiter.

Das Mitglied, dem die Verbindung gehört, wird außerdem über die Glocke und per E-Mail benachrichtigt: sofort, wenn der Server das gespeicherte Passwort ablehnt, sonst sobald die Synchronisierung eine Stunde lang fehlschlägt ([Benachrichtigungen per E-Mail erhalten](/de/platform/member/preferences#notification-email)).

## Jedem Ordner ein eigenes Projekt geben {#project-per-folder}

Statt einen Ordner in die Bibliothek zu importieren, kann eine Automatisierung aus jedem Ordner in einem NAS-Ordner ein Projekt machen, das seinen Namen trägt und nur seine eigenen Dateien enthält. Sie liest das NAS mit der Verbindung des Mitglieds, das du nennst; diese Verbindung muss also bestehen bleiben, und der Server muss seinen Ordnern eine ID geben. [Aus jedem Ordner deines NAS ein Projekt machen](/de/platform/automations/projects-from-folders) führt dich durch die Einrichtung.

Die Synchronisierung eines solchen Projekts kennt ihren Ordner an der ID, die der Server ihm gibt, nicht an seinem Pfad. Ein auf dem NAS umbenannter Ordner wird unter dem neuen Namen wiedergefunden, und die Dateien des Projekts bleiben dieselben Dokumente. Dasselbe gilt, wenn der Ordner darüber umbenannt wird und die Automatisierung den neuen Pfad kennt, und wenn du das NAS unter einer anderen Adresse neu verbindest. [Was eine Umbenennung, eine Verschiebung oder eine neue Adresse bewirkt](/de/platform/automations/projects-from-folders#follows) listet auf, was jede Änderung tut und was eine Synchronisierung sagt, die ihren Ordner nicht findet.

## Alternativen

- Kopiere die Dateien vom NAS auf deinen Computer und nutze **Dokumente hochladen > Von deinem Gerät**. Nichts braucht eine Freigabe, und nichts bleibt synchron.
- Lass das NAS stattdessen pushen. Tale betreibt einen eigenen WebDAV-Server ([Tale-Dokumente über WebDAV öffnen](/de/platform/connectors/webdav)), und Cloud Sync von Synology kann einen freigegebenen Ordner dorthin senden. Dafür braucht es ein App-Passwort, das Inhaber, Admins und Entwickler erzeugen können. Diese Kombination haben wir nicht betrieben; [Stattdessen pushen: Cloud Sync in den WebDAV-Server von Tale](/de/self-hosted/configuration/synology-nas#push-route) sagt, was bekannt ist.
