---
title: Ein Synology NAS mit Tale nutzen
description: Lege die Dateien von Tale auf NAS-Speicher oder synchronisiere die Dokumente eines Synology NAS in die Wissensdatenbank. Was jeder Weg braucht und was wir nicht getestet haben.
---

Ein Synology NAS kann ein Tale-Deployment auf zwei Arten bedienen, und für jede gibt es eine eigene Antwort. Als Ablage für die eigenen Daten von Tale funktioniert es nur zum Teil: DSM 7 hat keinen S3-Server, den der Dateispeicher von Tale nutzen könnte. Die Dateien liegen deshalb auf einem Volume, das der Docker-Host vom NAS einbindet. Als Quelle für Dokumente wird das NAS unterstützt: Ein Mitglied verbindet den WebDAV-Server des NAS, und Tale kopiert die gewählten Ordner in die Wissensdatenbank, einmalig oder laufend synchron gehalten.

| Du willst                                                  | Was funktioniert                                                                                                                                                                                                               | Abschnitt                                                                  |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| Die Daten von Tale auf dem NAS halten                      | Den Dateispeicher auf iSCSI- oder NFS-Speicher des NAS oder auf einem S3-kompatiblen Dienst, den du selbst betreibst. Die Datenbanken bleiben auf lokalen Platten oder auf einer iSCSI-LUN. | [Die Daten der Instanz auf dem NAS halten](#keep-data)                     |
| Dateien, die schon auf dem NAS liegen, durchsuchbar machen | Mitglieder verbinden den WebDAV-Server des NAS und importieren Dateien einmalig oder halten einen Ordner synchron.                                                                                                             | [Die Dateien des NAS in die Wissensdatenbank synchronisieren](#sync-files) |
| Aus jedem Ordner auf dem NAS ein Projekt machen | Eine Automatisierung liest einen NAS-Ordner und hält für jeden Ordner darin ein Projekt bereit, wenn das NAS seinen Ordnern eine ID gibt. | [Aus jedem NAS-Ordner ein Projekt machen](#project-per-folder) |

## Bevor du beginnst

An dieser Anleitung sind drei Rollen beteiligt: die DSM-Administration, die das NAS betreibt, der Tale-Betreiber, der Umgebung und Container des Deployments verantwortet, und die Mitglieder, die das NAS unter **Wissen > Dokumente** verbinden. Eine Person kann alle drei Rollen innehaben. Die DSM-Menünamen sind die der englischen DSM-Oberfläche; DSM zeigt sie dir in deiner Sprache an.

Frage nach, welche DSM-Version das NAS betreibt und welche Version des Pakets WebDAV Server installiert ist. Synology veröffentlicht Version 2.4.9 des Pakets für DSM 7.2 und neuer sowie 2.4.8 für DSM 7.0 und 7.1.

Wir hatten keine Synology-Hardware. Alles, was diese Anleitung zu DSM sagt, stammt aus der Dokumentation von Synology; [der letzte Abschnitt](#verified) nennt, was wir auf der Seite von Tale geprüft haben und was nicht.

## Die Daten der Instanz auf dem NAS halten {#keep-data}

Tale hält drei Arten von Daten, und [der Umzug einer Art verschiebt die anderen nicht](/de/self-hosted/configuration/data-residency):

| Daten                                                       | Im mitgelieferten Stack                                   | Einstellung              |
| ----------------------------------------------------------- | --------------------------------------------------------- | ------------------------ |
| Anwendungsdatensätze: Nutzer, Chats, Läufe, Audit-Daten     | Datenbank `tale_app` im Dienst `db`, Volume `db-data`     | `DATABASE_URL`           |
| Wissen: extrahierter Text, Embeddings, Suchindizes          | Datenbank `tale_knowledge`, im selben Dienst und Volume   | `KNOWLEDGE_DATABASE_URL` |
| Originaldateien: Dokumente, Anhänge, Audio, erzeugte Medien | Der Dienst `object-store` (MinIO), Volume `object-store-data` | `OBJECT_STORE_*`         |

Die Originaldateien sind der naheliegende Kandidat für ein NAS: Dafür genügen ein Dateisystem oder ein S3-Endpunkt.

### Was ein Synology NAS bietet und was nicht {#nas-offers}

Der Dateispeicher von Tale spricht S3, und DSM hat dafür keinen S3-Server:

- Im Package Center von DSM 7.x gibt es kein S3-, MinIO- oder Objektspeicher-Paket. Der einzige S3-Server von Synology, [S3 API Server](https://www.synology.com/en-us/releaseNote/S3APIServer), gehört zum Cluster GS3400: DSM Enterprise auf mindestens fünf Nodes.
- Plane nicht damit, MinIO auf dem NAS als Dateispeicher von Tale zu installieren. Synology veröffentlicht kein MinIO-Paket, und das [Community-Repository](https://github.com/minio/minio) von MinIO ist archiviert und wird nur als Quellcode verteilt. Der Stack von Tale betreibt bereits einen MinIO-Container, den Dienst `object-store`; der nächste Abschnitt gibt dessen Volume ein Zuhause auf dem NAS. C2 Object Storage von Synology spricht S3, ist aber ein kostenpflichtiger Cloud-Dienst und keine Software auf deinem NAS.

Ein NAS bietet dagegen Speicher, den ein Linux-Host über das Netzwerk einbindet: iSCSI und NFS. Darauf baut der nächste Abschnitt auf.

### Den Dateispeicher auf NAS-Speicher legen {#blob-on-nas}

Betreibe Tale auf einem eigenen Linux-Docker-Host und gib dem Volume `object-store-data`, in das der mitgelieferte Objektspeicher schreibt, ein Zuhause auf dem NAS. Die Datenbanken (`db-data`) bleiben auf den lokalen Platten des Hosts oder auf einer iSCSI-LUN. Von NFS für die Datenbanken raten wir ab: Postgres verlässt sich darauf, dass jeder per fsync bestätigte Schreibvorgang auf stabilem Speicher liegt, und ein Netzwerkdateisystem kann Schreibvorgänge zwischenspeichern oder die Verbindung verlieren, was bei einer lokalen Platte nicht vorkommt. Das ist unsere Empfehlung, nicht die von Synology.

Der Host erreicht NAS-Speicher auf zwei Wegen:

- **iSCSI.** In DSM stellt das Paket SAN Manager es bereit: Lege eine LUN und ein Target an und erlaube dem Docker-Host als Initiator den Zugriff. iSCSI nutzt Port 3260. Der Host meldet sich am Target an, legt auf der LUN ein Dateisystem an und bindet es ein; das Dateisystem bestimmst du also selbst.
- **NFS.** Schalte NFS unter **Control Panel > File Services > NFS** ein und gib dem Docker-Host unter **Control Panel > Shared Folder > Edit > NFS Permissions > Create** Zugriff auf den freigegebenen Ordner. Die Freigabe wird als `/<volume>/<share>` exportiert, zum Beispiel `/volume1/tale-blobs`. Synology nennt die NFS-Versionen 2, 3, 4 und 4.1, wobei 4.1 nur auf bestimmten Modellen verfügbar ist. NFSv3 braucht die Firewall-Regel „Mac/Linux file server“, bei NFSv4 müssen die ID-Mapping-Domains von NAS und Host übereinstimmen, und Freigaben auf HFS+ oder exFAT lassen sich nicht exportieren.

<Warning>

Wir haben den mitgelieferten Objektspeicher von Tale nicht auf NAS-Speicher betrieben; behandle diesen Aufbau als ungetestet. Eines haben wir geprüft: MinIO braucht keine erweiterten Attribute. Auf einem Dateisystem, das sie mit `Not supported` ablehnte (ein macOS-Bind-Mount unter Docker Desktop), startete das mitgelieferte MinIO-Image, speicherte ein Objekt mit Inhaltstyp und ETag und lieferte dieselben Bytes zurück; die Metadaten eines Objekts legt es in einer Datei neben dem Objekt ab (`xl.meta`). Nicht geprüft haben wir MinIO auf einer NFS-Freigabe oder einer iSCSI-LUN und das, was MinIO selbst für Netzwerkdateisysteme empfiehlt. Lies das, bevor du dich auf NFS verlässt. Der Container läuft als root (das Image meldet `uid=0`); der Export oder das Dateisystem muss root also Schreibzugriff geben.

</Warning>

Binde den Speicher auf dem Docker-Host ein und prüfe dann, ob root darauf schreiben kann, so wie es der Container tun wird. Ersetze `/mnt/tale-blobs` durch deinen Pfad:

```bash
docker run --rm -v /mnt/tale-blobs:/data alpine:3.22 sh -c '
  touch /data/write-test && rm /data/write-test && echo writable'
```

Ein Einhängepunkt, auf den root schreiben kann, gibt `writable` aus. Jeder Fehler bedeutet, dass auch der Objektspeicher dort nicht schreiben kann.

Hänge den Speicher anschließend in einer Compose-Datei, die du selbst pflegst, an das Volume; [Compose selbst betreiben](/de/self-hosted/install/own-compose) beschreibt den mitgelieferten Aufbau. Beide Varianten unten sind Beispiele. Docker Compose akzeptiert sie zusammen mit der `compose.yml` des Repositorys, aber mit keiner von beiden haben wir ein Synology NAS eingebunden.

<Tabs>

<Tab title="iSCSI-LUN oder ein beliebiges eingebundenes Verzeichnis">

```yaml
# compose.override.yml (Beispiel)
volumes:
  object-store-data:
    driver: local
    driver_opts:
      type: none
      o: bind
      device: /mnt/tale-blobs
```

`/mnt/tale-blobs` ist der Ort, an dem der Host das Dateisystem der LUN einbindet. Binde es ein, bevor Docker den Stack startet, und lass den Start von diesem Einhängepunkt abhängen: Fehlt die Einbindung, ist das Verzeichnis leer, und der Objektspeicher würde auf die eigene Platte des Hosts schreiben. Für `db-data` gilt dasselbe Override, aber nur mit einer LUN.

</Tab>

<Tab title="NFS-Export">

```yaml
# compose.override.yml (Beispiel)
volumes:
  object-store-data:
    driver: local
    driver_opts:
      type: nfs
      o: addr=192.168.1.20,nfsvers=4.1,rw,hard
      device: ':/volume1/tale-blobs'
```

`addr` ist das NAS und `device` der Exportpfad. Setze `nfsvers` auf eine Version, die dein NAS anbietet: `4.1` ist die höchste, die Synology nennt, und nur auf bestimmten Modellen. Ein Mount, der sich nicht herstellen lässt, schlägt beim Start des Stacks fehl. Docker bindet die Freigabe vom Docker-Host aus ein, dieser Host braucht also eine NFS-Berechtigung auf der Freigabe.

</Tab>

</Tabs>

Richte das ein, bevor der erste Upload stattfindet. Die Optionen eines Docker-Volumes stehen fest, sobald es angelegt ist: Ein vorhandenes `object-store-data` behält seinen Speicher, und der Umzug der darin liegenden Dateien ist eine eigene Migration; [Datenspeicher wählen und umziehen](/de/self-hosted/configuration/data-residency) beschreibt, wie Dateien zwischen Speichern wandern. `tale deploy` erzeugt seine Compose-Datei selbst und liest `compose.override.yml` nur in `tale dev`, für diesen Aufbau brauchst du also eine eigene Compose-Datei.

### Stattdessen einen S3-kompatiblen Dienst nutzen {#s3-service}

Tale kann Originaldateien in jedem S3-kompatiblen Dienst ablegen, für das ganze Deployment (`OBJECT_STORE_*`) oder für eine einzelne Organisation (**Einstellungen > Datenresidenz > Objektspeicher**). [Datenspeicher wählen und umziehen](/de/self-hosted/configuration/data-residency) enthält die Schritte. Neben einem NAS sind drei Punkte wichtig:

- Die Browser der Mitglieder laden über vorsignierte URLs hoch und herunter. Der Dienst muss daher für die Browser erreichbar sein, nicht nur für das Backend. Beim Deployment-Standard ist das die Adresse in `OBJECT_STORE_PUBLIC_ENDPOINT`, beim Bucket einer Organisation der in der Verbindung gespeicherte Endpunkt. Gib ihm eine https-Adresse mit einem Zertifikat, dem die Browser vertrauen: Ein Browser sendet keine Dateien von einer https-Seite an eine reine http-Adresse.
- Ein Bucket in einem privaten Netz wird mit `PRIVATE_HOST_BLOCKED` abgelehnt, solange der Betreiber nicht `TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1` setzt. Die Einstellung hebt nur die eigene Prüfung von Tale auf. Unter Docker weist auch die Egress-Sperre der Backend-Container private Adressen ab, und diese Einstellung öffnet sie nicht. Einen Bucket im LAN haben wir nicht getestet; [Das NAS in Tale freigeben](#admit-nas) beschreibt, was die Sperre für eine aufgeführte Adresse öffnet.
- Bei einem Dienst, dessen Zertifikat keine öffentliche Zertifizierungsstelle signiert hat, muss das Backend dessen Zertifizierungsstelle kennen: Siehe [Dem NAS ein Zertifikat geben, dem Tale vertraut](#nas-certificate).

<Warning>

`TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1` gilt nicht nur für einen Bucket. Die Variable lässt das Backend Modellanbieter und S3-Endpunkte an allen privaten Adressen aufrufen. Lies die Freigaben privater Netze in [Eine Produktionsinstallation absichern](/de/self-hosted/operate/security/hardening), bevor du sie setzt. Die WebDAV-Dateiquelle braucht sie nicht: `TALE_WEBDAV_SOURCE_HOSTS` lässt das NAS von selbst durch die Sperre.

</Warning>

Einen bestimmten Server empfehlen wir nicht. Keiner davon hält die Dateien auf dem NAS, es sei denn, er legt seine Objekte auf NAS-Speicher ab, und das ist der Aufbau von oben mit einem Dienst dazwischen.

### Tale auf dem NAS selbst betreiben {#tale-on-nas}

Wir haben Tale nicht auf einem NAS betrieben und versprechen nicht, dass es funktioniert. Das sind die Einschränkungen, die Synology für Container Manager dokumentiert ([Release Notes](https://www.synology.com/en-us/releaseNote/ContainerManager)), und die, die Tale ergänzt:

- Compose-Projekte brauchen DSM 7.2 oder neuer. Die Kommandozeile `docker compose` kommt mit Container Manager 24.0.2-1543, also ab DSM 7.2.1; die Builds 1606 und 1706 brauchen DSM 7.3 und 7.4.
- Container Manager ist nicht auf Plus-Modelle beschränkt. Die unterstützten ARM-Modelle sind eine kurze Liste, zum Beispiel DS420j, DS223, DS220j, DS120j und DS423; ältere Modelle wie DS218, DS118 und DS418 stehen nicht darauf.
- Synology dokumentiert keinen RAM-Mindestwert. Auch die Dokumentation von Tale nennt für diese Version keinen, und wir haben nicht gemessen, was ein NAS braucht.
- Die Einstellungen eines Containers lassen sich nach dem Anlegen nicht mehr ändern; laut Synology duplizierst du den Container, um sie zu ändern.
- Tale braucht Docker Engine 24.0 oder neuer mit Compose, den Docker-Socket für den Sandbox-Spawner und `NET_ADMIN` für die Backend-Dienste ([Compose selbst betreiben](/de/self-hosted/install/own-compose)). Ob Container Manager sie bereitstellt, haben wir nicht geprüft.

### Sichern, was auf dem NAS liegt {#nas-backups}

Ein NAS, das Daten von Tale hält, ist ein zweiter Ort, der gesichert werden muss. [Backups und Wiederherstellung](/de/self-hosted/operate/backups-and-restore) nennt, was eine wiederherstellbare Instanz braucht. Mit einer eigenen Compose-Datei deckt dein Sicherungsverfahren diese Speicher ab, und die Kopie von `object-store-data` auf dem NAS ist einer davon.

- Der Snapshot der CLI erfasst das Volume `object-store-data` über seinen Namen. Ob sich die Hyper-Backup-Kopie eines laufenden Speichers sauber wiederherstellen lässt, haben wir nicht geprüft: Stelle eine Testkopie in einem frischen Volume wieder her und lies eine Datei über Tale, bevor du dich darauf verlässt.
- Ein S3-kompatibler Dienst, der Bucket einer Organisation und eine externe Datenbank liegen außerhalb des Snapshots der CLI. Um deren Sicherung musst du dich selbst kümmern.
- Hyper Backup kann eine Freigabe an lokale freigegebene Ordner, ein anderes NAS, rsync-Server, C2, Dropbox, Google Drive, Azure, S3 und andere S3-kompatible Dienste senden. Ein Backup mit mehreren Versionen lässt sich nur mit Hyper Backup, Hyper Backup Explorer oder Hyper Backup Vault lesen; nur lokale freigegebene Ordner und rsync-Server können Backups mit einer Version als gewöhnliche Dateien speichern. Plane die Wiederherstellung entsprechend.
- Hyper Backup versteht kein laufendes Datenbankverzeichnis. Das ist unsere Empfehlung, nicht die von Synology: Lass es keine LUN kopieren, auf der ein laufendes Postgres liegt. Exportiere `tale_app` und `tale_knowledge` regelmäßig mit `pg_dump` aus dem Container `db` in einen freigegebenen Ordner und sichere diesen Ordner. Die dokumentierte Wiederherstellung von Tale ist die des CLI-Snapshots; teste daher die Wiederherstellung eines Dumps, bevor du dich darauf verlässt.

## Die Dateien des NAS in die Wissensdatenbank synchronisieren {#sync-files}

Tale kann ein NAS direkt lesen. Ein Mitglied verbindet den WebDAV-Server des NAS unter **Dokumente hochladen > Von einem WebDAV-Server** in **Wissen > Dokumente**, durchsucht ihn und importiert Dateien einmalig oder hält einen Ordner synchron. Eine Synchronisierung prüft das NAS etwa alle 15 Minuten. Tale liest nur: Es listet Ordner auf und lädt Dateien herunter, schreibt, benennt oder löscht auf dem NAS aber nichts. [Von WebDAV oder einem Synology NAS importieren](/de/platform/knowledge/webdav-import) beschreibt die Seite der Mitglieder. Dieser Abschnitt behandelt, was die DSM-Administration und der Tale-Betreiber vorher einrichten.

### WebDAV Server einschalten und einen Benutzer anlegen {#dsm-webdav}

1. Installiere das Paket **WebDAV Server** aus dem Package Center ([Anleitung von Synology](https://kb.synology.com/en-us/DSM/tutorial/How_to_access_files_on_Synology_NAS_with_WebDAV)). WebDAV ist dieses eigene Paket: Synology dokumentiert keinen WebDAV-Endpunkt in Synology Drive Server.
2. Notiere in den HTTP/HTTPS-Einstellungen des Pakets die Ports: standardmäßig 5005 für HTTP und 5006 für HTTPS ([Hilfe von Synology](https://kb.synology.com/en-us/DSM/help/WebDAVServer/webdav_server?version=7)). Tale verbindet sich mit dem HTTPS-Port.
3. Lege einen DSM-Benutzer nur für Tale an. Setze auf dem Tab **Applications** den Eintrag **WebDAV Server** auf **Allowed**. Gib ihm auf dem Tab **Permissions** **Read** auf die freigegebenen Ordner, die Tale sehen soll, und auf nichts sonst. Die Freigaberechte von DSM gelten auch für WebDAV ([Fehlerbehebung von Synology](https://kb.synology.com/en-us/DSM/tutorial/How_to_fix_WebDAV_connection_issues)).
4. Lass anonymes WebDAV ausgeschaltet.

Ein eigener Benutzer mit reinen Leserechten passt zu Tale, weil Tale nur liest. Er begrenzt außerdem den Schaden eines abgeflossenen Passworts, und das zählt hier: Synology führt WebDAV Server unter den Diensten auf, die keine Zwei-Faktor-Authentifizierung unterstützen ([Liste von Synology](https://kb.synology.com/en-us/DSM/tutorial/OTP_packages_supportability)). Gib dem Benutzer ein langes zufälliges Passwort.

Lege fest, mit wessen DSM-Konto die Mitglieder arbeiten. Jedes Mitglied trägt in seine eigene Verbindung einen Benutzernamen und ein Passwort ein. Bei einem gemeinsamen Konto kann jeder, der das Passwort kennt, alles synchronisieren, was das Konto lesen darf. Bei einem Konto pro Mitglied entscheidet weiterhin DSM, wer was lesen darf, und jedes Konto braucht **WebDAV Server** auf **Allowed**. In beiden Fällen wird das, was eine Synchronisierung bringt, zu einer Kopie in Tale, und für sie gelten die Regeln von Tale, nicht die von DSM: Dokumente sind standardmäßig organisationsweit sichtbar ([Festlegen, wer das Dokument lesen kann](/de/platform/knowledge/documents#festlegen-wer-das-dokument-lesen-kann)).

### Dem NAS ein Zertifikat geben, dem Tale vertraut {#nas-certificate}

Tale prüft das Zertifikat des NAS so, wie es ein Browser tut, und keine Einstellung pro Verbindung schaltet das ab. Ein Zertifikat, das keine öffentliche Zertifizierungsstelle signiert hat, etwa ein selbst signiertes, lässt die Verbindung scheitern: Das Mitglied erfährt, dass Tale dem Sicherheitszertifikat des Servers nicht vertraut. Es gibt zwei Auswege, und der erste braucht nichts in Tale.

**Ein Zertifikat einer öffentlichen Zertifizierungsstelle verwenden.** Öffne in DSM **Control Panel > Security > Certificate**, wähle **Add** und dann **Get a certificate from Let's Encrypt**. Für eine eigene Domain muss Let's Encrypt das NAS aus dem Internet auf Port 80 erreichen (die HTTP-01-Challenge); ein Wildcard-Zertifikat gibt es nur für Namen von Synology DDNS wie `name.synology.me`. Ein solches Zertifikat gilt 90 Tage, und DSM erneuert es. Weise es dann unter **Settings** auf derselben Seite WebDAV Server zu: Der HTTPS-Port des Pakets nutzt das Zertifikat, das DSM ihm zuweist. Mitglieder geben den Namen aus dem Zertifikat ein, zum Beispiel `https://name.synology.me:5006`.

**Dem eigenen Zertifikat des NAS vertrauen.** Nimm diesen Weg, wenn das NAS keinen öffentlichen Namen hat. Ein selbst signiertes Zertifikat, das DSM erstellt, gilt ein Jahr. Läuft es ab, scheitert jede Synchronisierung, bis das NAS wieder ein gültiges Zertifikat hat, und bis Tale dem neuen vertraut, falls sich die Zertifizierungsstelle geändert hat. Vorab zwei Hinweise. Die Adresse muss einen Namen verwenden, den das Zertifikat aufführt: Ein Zertifikat für `nas.lan` deckt `192.168.1.20` nicht ab. Und dem, was du Tale übergibst, vertraut das Backend für jede ausgehende TLS-Verbindung, nicht nur für das NAS: Übergib das eigene Zertifikat des NAS oder eine private Zertifizierungsstelle, die du selbst kontrollierst, niemals ein breites Bündel.

Gib Tale das Zertifikat der Zertifizierungsstelle, die das Zertifikat des NAS signiert hat. Ein Serverzertifikat, das eine Zertifizierungsstelle signiert hat, wird nicht allein akzeptiert; ein selbst signiertes Zertifikat ist seine eigene Zertifizierungsstelle und wird akzeptiert.

<Warning>

Der Zertifikatsexport von DSM enthält den privaten Schlüssel des NAS. Synology beschreibt die exportierte Datei so, dass sie das Zertifikat, den privaten Schlüssel und das selbst signierte Stammzertifikat enthält. Nimm nur die Zertifikatsdateien aus dem Archiv und gib den privaten Schlüssel niemals in die `.env`, in eine Datei, die Tale liest, oder in einen Container. Die erste Zeile eines privaten Schlüssels lautet `-----BEGIN PRIVATE KEY-----` oder `-----BEGIN RSA PRIVATE KEY-----`, die eines Zertifikats `-----BEGIN CERTIFICATE-----`. Als letzte Sicherung lehnt Tale einen Wert ab, der einen privaten Schlüssel enthält.

</Warning>

1. Exportiere das Zertifikat in DSM mit **Action > Export certificate** auf der Zertifikatsseite und behalte das Stammzertifikat, eine PEM-Datei.
2. Wandle die Datei in eine Zeile Base64 um:

   ```bash
   base64 < nas-cert.pem | tr -d '\n'
   ```

3. Trage die Zeile als `TALE_EXTRA_CA_CERTS_B64` in die `.env` des Deployments ein:

   ```dotenv .env
   TALE_EXTRA_CA_CERTS_B64=<die Zeile aus Schritt 2>
   ```

4. Erstelle die Dienste neu, die das Tale-Image betreiben: In einem Workspace führst du `tale deploy` aus, bei einer eigenen Compose-Datei erstellst du `backend-api` und `backend-worker` neu. Beim Start eines Containers dekodiert sein Entrypoint den Wert in eine Datei und richtet `NODE_EXTRA_CA_CERTS`, die Variable von Node, darauf aus. Das Log des Containers sagt dann `Trusting the certificate authority in TALE_EXTRA_CA_CERTS_B64 for outbound TLS`.

Ein Wert, der nicht das Base64 von PEM-Zertifikaten ist oder einen privaten Schlüssel enthält, wird ganz abgelehnt: Das Log sagt `TALE_EXTRA_CA_CERTS_B64 is not the base64 of PEM certificates, or it holds a private key — ignored`, und der Dienst startet ohne ihn. Eine Datei, die du eingebunden und in `NODE_EXTRA_CA_CERTS` genannt hast, hat Vorrang vor dem Wert, und auch das steht im Log. Ein mit `tale deploy` bereitgestellter Workspace gibt die `.env` des Projekts an jeden Dienst weiter, der das Tale-Image betreibt, der Wert erreicht also alle. Unter Kubernetes trägst du den Schlüssel in das Secret `tale-env` ein, das die Backend-Deployments mit `envFrom` lesen.

**Stattdessen die Datei einbinden.** In einer Compose-Datei, die du selbst pflegst, kannst du die PEM-Datei einbinden und `NODE_EXTRA_CA_CERTS`, die eigene Variable von Node, bei `backend-api` und `backend-worker` setzen. Lass die Datei für den Benutzer lesbar, unter dem das Backend läuft (Modus `0644`):

```yaml
# compose.override.yml (Beispiel)
services:
  backend-api:
    environment:
      NODE_EXTRA_CA_CERTS: /etc/tale/nas-ca.pem
    volumes:
      - ./certs/nas-ca.pem:/etc/tale/nas-ca.pem:ro
  backend-worker:
    environment:
      NODE_EXTRA_CA_CERTS: /etc/tale/nas-ca.pem
    volumes:
      - ./certs/nas-ca.pem:/etc/tale/nas-ca.pem:ro
```

Node liest die Variable einmal beim Start des Prozesses. Es bricht nicht ab, wenn die Datei fehlt oder nicht lesbar ist: Es schreibt `Ignoring extra certs from` und den Pfad ins Log und macht ohne sie weiter. Sehen Mitglieder den Zertifikatsfehler weiterhin, suche diese Zeile im Log von `backend-api`.

### Das NAS in Tale freigeben {#admit-nas}

Das Backend von Tale baut die Verbindung zum NAS im Auftrag eines Mitglieds auf, aus deinem Netz heraus; du entscheidest also, welche Server ein Mitglied erreichen darf. Ein Host im öffentlichen Internet wird ohne weitere Einstellung über https erreicht. Ein Host in einem privaten Netz, etwa ein NAS unter `192.168.1.20` oder `nas.lan`, und jede reine `http://`-Adresse werden abgelehnt, bis du den Host in `TALE_WEBDAV_SOURCE_HOSTS` in der Backend-Umgebung einträgst:

```dotenv .env
TALE_WEBDAV_SOURCE_HOSTS=192.168.1.20,nas.lan
```

- Trenne Einträge mit Kommas; Semikolons, Leerzeichen und Zeilenumbrüche funktionieren auch. Jeder ist ein reiner Hostname oder eine IP-Adresse: ohne `https://`, ohne Port, ohne Pfad, ohne Platzhalter und ohne Netzbereich.
- Ein Eintrag passt genau, ohne Beachtung der Groß- und Kleinschreibung. `192.168.1.20` gibt `192.168.1.21` nicht frei, und `nas.lan` gibt `files.nas.lan` nicht frei. Schreibe den Host so, wie ihn die Mitglieder eintippen. Ein Name gilt als privat, wenn er auf eine private Adresse auflöst.
- Ein eingetragener Host ist auch über reines `http://` erreichbar, auf Port 5005. Das Passwort wird dann bei jeder Anfrage unverschlüsselt übertragen; beschränke reines http auf ein Netz, dem du vertraust.
- Adressen von Cloud-Metadatendiensten bleiben abgelehnt, egal was in der Liste steht, ebenso der Rest des Link-Local-Bereichs (`169.254.0.0/16`), `0.0.0.0/8` und die Multicast- und reservierten Bereiche, wenn ein Eintrag selbst eine solche Adresse ist. Eine Loopback-Adresse (`127.0.0.1`, `localhost`) lässt sich eintragen, denn dort läuft ein Testserver; ein NAS braucht sie aber nie, und sie ließe Mitglieder die eigenen Dienste des Backends erreichen: Lass sie weg.
- Die Liste gilt für das ganze Deployment: Jedes Mitglied, das in die Wissensdatenbank schreiben darf, kann Tale in jeder Organisation anweisen, sich mit einem eingetragenen Host zu verbinden, und gibt die Zugangsdaten selbst ein.
- Nimmst du einen Host aus der Liste, scheitern die Synchronisierungen, die ihn nutzten, mit einer Meldung, die den Host nennt. Die Dokumente, die sie gebracht haben, bleiben, und niemand wird aufgefordert, sich neu zu verbinden.

Zwei Stellen lesen die Liste. Das Backend liest sie bei jedem Verbinden eines Mitglieds und bei jedem Synchronisierungslauf. Unter Docker liest der Entrypoint des Containers sie noch einmal, beim Start des Containers, denn die Backend-Container tragen eine eigene Egress-Sperre: eine Firewall, die die privaten IPv4-Bereiche `10.0.0.0/8`, `172.16.0.0/12` und `192.168.0.0/16` abweist, außer den Netzen, an die der Container angeschlossen ist, und dem DNS-Verkehr zu seinen Resolvern, und die Link-Local-Adressen immer abweist, zu denen die Adresse der Cloud-Metadaten gehört. Ein NAS in deinem LAN liegt in einem dieser Bereiche; deshalb legt der Entrypoint für jede IPv4-Adresse der Liste und für die Adressen, auf die jeder Hostname in diesem Moment auflöst, eine Regel an, die sie vor den Abweisungen durchlässt, und schreibt `TALE_WEBDAV_SOURCE_HOSTS: <Host> passes the egress fence` ins Log des Containers (bei einem Hostnamen `<Name> (<Adresse>)`). Vom übrigen privaten Adressraum öffnet sich nichts, und für eine Link-Local-, Loopback- oder `0.0.0.0/8`-Adresse entsteht keine Regel. IPv6-Einträge brauchen keine Regel, denn die Sperre gilt nur für IPv4. `TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1` braucht die WebDAV-Dateiquelle nicht, und die Variable ändert nichts an der Sperre.

Weil der Entrypoint einen Namen nur einmal auflöst, beim Start:

- Ein NAS, dessen Adresse sich ändert, braucht eine feste Adresse, etwa eine DHCP-Reservierung, oder einen Neustart des Containers, damit er den Namen neu auflöst.
- Ein Name, der beim Start nicht auflöst, schreibt `TALE_WEBDAV_SOURCE_HOSTS: <Name> does not resolve — no pass-rule for it` ins Log, und der Dienst startet trotzdem. Mitglieder sehen dann, dass Tale den Server nicht erreicht, bis der Container mit auflösendem Namen neu startet.
- Die Regel öffnet die Adresse, nicht einen Namen oder einen Port: Alles, was auf dieser Adresse antwortet, ist vom Container aus erreichbar.

Übernimm eine Änderung, indem du `backend-api` und `backend-worker` neu erstellst oder in einem Workspace `tale deploy` ausführst. Das Backend und der Entrypoint lesen beide die Umgebung, mit der der Container angelegt wurde, und `docker compose restart` behält die alte. Unter Kubernetes übernimmt die NetworkPolicy die Rolle der Sperre: Erweitere ihre letzte Regel um die Adresse des NAS, wie [Auf Kubernetes bereitstellen](/de/self-hosted/install/kubernetes) es beschreibt.

### Das NAS für Tale erreichbar machen {#reach-nas}

- **Dasselbe Netz.** Ein NAS im Netz des Docker-Hosts oder in einem VPN, das beide teilen, braucht nichts über die Einstellungen oben hinaus.
- **QuickConnect transportiert kein WebDAV**, auch kein SMB, NFS, FTP und keine Apps von Drittanbietern. Eine QuickConnect-Adresse nützt hier nichts.
- **Ein Tale-Host an anderer Stelle**, etwa in einem Rechenzentrum, erreicht das NAS über einen öffentlichen Namen mit Portweiterleitung (Synology DDNS oder deine eigene Domain, Port 5006 zum NAS weitergeleitet) oder über ein VPN zwischen beiden. Der Paketkatalog von DSM 7.4 enthält VPN Server und Tailscale. Eine VPN-Adresse gilt für Tale als privat; trage sie also in `TALE_WEBDAV_SOURCE_HOSTS` ein. Eine Portweiterleitung setzt den WebDAV-Login des NAS dem Internet aus: Beschränke sie auf die Adresse deines Tale-Hosts, wo Router oder Firewall das können.
- **Der Reverse Proxy von DSM** unter **Control Panel > Login Portal > Advanced > Reverse Proxy** kann HTTPS auf Port 443 an die WebDAV-Ports weiterleiten. WebDAV dahinter haben wir nicht getestet.

### Verbinden und prüfen {#connect-check}

Ein Mitglied, das in die Wissensdatenbank schreiben darf, verbindet das NAS: Es öffnet **Wissen > Dokumente**, wählt **Dokumente hochladen > Von einem WebDAV-Server** und gibt Adresse, DSM-Benutzernamen und Passwort ein. Die Adresse lautet `https://<nas>:5006` oder `https://<nas>:5006/<share>`, um in einer einzelnen Freigabe zu beginnen. Tale fragt den Server mit diesen Zugangsdaten nach seinem obersten Ordner, bevor es etwas behält. Ein falsch getipptes Passwort, eine Adresse, die kein WebDAV-Server ist, oder ein Zertifikat, das Tale nicht prüfen kann, speichert daher nichts.

Die Verbindung gehört dem Mitglied: eine pro Mitglied und Organisation. Der Dialog zeigt Adresse und Benutzernamen und nie das Passwort, das Tale mit `ENCRYPTION_SECRET_HEX` verschlüsselt speichert. Ersetzt du diesen Schlüssel, werden alle gespeicherten Verbindungen unlesbar, und die Mitglieder verbinden sich neu; halte ihn also stabil ([Umgebungsvariablen-Referenz](/de/self-hosted/configuration/environment-reference)).

Prüfe den ganzen Weg mit einer kleinen Datei, die du einmalig importierst, und dann mit einem kleinen Ordner, den du synchron hältst. Der erste Lauf wird sofort eingeplant, spätere Änderungen folgen etwa alle 15 Minuten. Tale überspringt, was eine Freigabe für sich selbst anlegt und was Editoren hinterlassen: `@eaDir`, `#recycle`, `#snapshot` und ähnliche Ordner, `.DS_Store`, `Thumbs.db`, `desktop.ini`, `~$`-Sperrdateien und temporäre Downloads.

Sagt Tale, die Adresse antworte, aber nicht als WebDAV-Server, nimm den Namen einer Freigabe in die Adresse auf: `https://<nas>:5006/<share>`. Eine WebDAV-App eines Drittanbieters meldet, dass der WebDAV Server von DSM an seinem Stamm mit 405 antwortet. Das konnten wir nicht prüfen.

### Wenn das Verbinden scheitert {#connect-fails}

| Was das Mitglied sieht                                       | Was es meist bedeutet                                                                                                                                                                                                                                                                                                                              | Was zu tun ist                                                                                                                                                                                                                                           |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| „Diese Tale-Installation erlaubt diese Adresse nicht.“       | Der Host steht nicht in `TALE_WEBDAV_SOURCE_HOSTS` oder ist anders geschrieben als die eingegebene Adresse.                                                                                                                                                                                                                                        | Trage den Host genau so ein, wie er eingegeben wird, ohne Port, und erstelle die Backend-Dienste neu.                                                                                                                                                    |
| „Tale erreicht den Server nicht.“                            | Eine falsche Adresse oder ein falscher Port, ein ausgeschaltetes NAS, ein nicht laufender WebDAV Server, eine QuickConnect-Adresse, ein `.local`-Name, den Container meist nicht auflösen können, oder unter Docker ein eingetragener Name, der beim Start des Containers nicht aufgelöst wurde, oder eine Adresse, die sich seitdem geändert hat. | Teste aus dem Backend-Container, wie unten. Nimm eine IP-Adresse oder einen DNS-Namen, den dein Resolver kennt. Suche im Log des Backends nach `does not resolve`, gib dem NAS eine feste Adresse und starte den Container neu, sobald der Name auflöst. |
| „Tale vertraut dem Sicherheitszertifikat des Servers nicht.“ | Ein selbst oder privat signiertes Zertifikat, ein abgelaufenes oder ein Name in der Adresse, den das Zertifikat nicht aufführt.                                                                                                                                                                                                                    | Siehe [Dem NAS ein Zertifikat geben, dem Tale vertraut](#nas-certificate).                                                                                                                                                                               |
| „Die Adresse antwortet, aber nicht als WebDAV-Server.“       | Es wurde die DSM-Adresse statt des Ports von WebDAV Server benutzt, WebDAV Server ist nicht installiert oder läuft nicht, oder der Stamm wird nicht ausgeliefert.                                                                                                                                                                                  | Nimm Port 5006, prüfe das Paket und nimm eine Freigabe in die Adresse auf.                                                                                                                                                                               |
| „Der Server hat Benutzername oder Passwort abgelehnt.“       | Ein falsch getippter Benutzername oder ein falsches Passwort.                                                                                                                                                                                                                                                                                      | Prüfe beides. Hat sich ein Passwort auf dem NAS geändert, verbindet sich das Mitglied neu.                                                                                                                                                               |
| „Der Server hat den Zugriff verweigert.“                     | Der Benutzer kann diesen Ordner nicht lesen oder darf WebDAV Server nicht nutzen.                                                                                                                                                                                                                                                                  | Prüfe die Tabs **Permissions** und **Applications** des DSM-Benutzers.                                                                                                                                                                                   |
| **Neu verbinden** an einem synchronisierten Ordner           | Das NAS hat das gespeicherte Passwort abgelehnt, weil es sich geändert hat oder `ENCRYPTION_SECRET_HEX` ersetzt wurde.                                                                                                                                                                                                                             | Das Mitglied verbindet den Server neu; seine Dokumente bleiben.                                                                                                                                                                                          |
| **Sync-Fehler** an einem synchronisierten Ordner             | Das NAS war nicht erreichbar, ein Zertifikat ist abgelaufen, der Host wurde aus der Liste genommen oder ein Ordner ist zu groß zum Auflisten.                                                                                                                                                                                                      | Wähle das Symbol, um die Ursache zu lesen. Ein NAS, das nur nicht erreichbar ist, wird beim nächsten Lauf erneut versucht und nie dem Passwort angelastet.                                                                                               |

Um den Weg von dort aus zu testen, wo Tale sich verbindet, führe `curl` im Backend-Container aus. Jeder HTTP-Status, etwa 401, zeigt, dass der Name aufgelöst wird und die Verbindung zustande kommt. `-k` überspringt die Zertifikatsprüfung, weil `curl` `NODE_EXTRA_CA_CERTS` nicht liest; das Zertifikat ist eine eigene Frage, die oben beantwortet ist. Der `curl`-Fehlercode 6 bedeutet, dass der Name nicht aufgelöst wurde, 7, dass die Verbindung scheiterte, und 28, dass sie in eine Zeitüberschreitung lief. In einem mit `tale deploy` bereitgestellten Workspace führst du dasselbe `curl` mit `docker exec` im Container aus, der das Backend betreibt:

```bash
docker compose exec backend-api \
  curl -ksS -o /dev/null -w '%{http_code}\n' https://nas.lan:5006/
```

Wenn du um Hilfe bittest, nenne die DSM-Version, die Version des Pakets WebDAV Server und den Satz, den der Dialog gezeigt hat. Sende niemals das Passwort.

### Aus jedem NAS-Ordner ein Projekt machen {#project-per-folder}

Eine Automatisierung kann die Ordner in einem NAS-Ordner zu Projekten machen und sie im Gleichschritt halten: Ein neuer Ordner bekommt ein Projekt, ein umbenannter Ordner benennt sein Projekt um, und jedes Projekt erhält nur die Dateien seines eigenen Ordners. [Aus jedem Ordner deines NAS ein Projekt machen](/de/platform/automations/projects-from-folders) behandelt die Seite des Mitglieds. Die Automatisierung liest das NAS mit der Verbindung eines Mitglieds; alles oben Gesagte gilt also für diese Verbindung: die Adresse in `TALE_WEBDAV_SOURCE_HOSTS`, ein Zertifikat, dem Tale vertraut, und ein DSM-Benutzer, der die Ordner lesen darf. Hinzu kommt, dass das NAS jedem Ordner eine ID geben muss, denn Tale folgt einem Ordner durch eine Umbenennung über diese ID und nie über seinen Pfad. Die Synchronisierung jedes Projekts folgt ihrem Ordner ebenso: Ein umbenannter Ordner, ein umbenannter Basisordner und ein NAS, das du unter einer anderen Adresse neu verbindest, etwa unter seinem Hostnamen, sobald es ein Zertifikat hat, behalten ihre Dateien, und ihre Projekte auch, wenn das NAS dem Basisordner eine ID gibt ([was jede Änderung bewirkt](/de/platform/automations/projects-from-folders#follows)). Synchronisierungen der Bibliothek, die für die alte Adresse angelegt wurden, scheitern weiterhin, bis du sie erneut verbindest. Die Synchronisierung jedes Projekts durchsucht ihren Ordner etwa alle 15 Minuten wie jede WebDAV-Synchronisierung; bei 40 Ordnern im Basisordner sind das jedes Mal 40 Durchläufe.

### Prüfen, ob das NAS Ordnern eine ID gibt {#folder-id-check}

Tale sucht in der Antwort auf ein `PROPFIND` nach `oc:fileid`, `DAV:resource-id` oder `oc:id`. Synology dokumentiert keines davon für WebDAV Server, und wir hatten kein Synology-Gerät, das wir fragen konnten. Um zu sehen, was deines antwortet, frage es mit `curl` nach einem Ordner, nachdem du `DSM_USER` auf den Namen des DSM-Benutzers gesetzt hast. `--user` ohne Passwort lässt `curl` danach fragen, sodass das Passwort nicht in deinem Shell-Verlauf landet, und `-k` überspringt die Zertifikatsprüfung nur für diesen Test:

```bash
DSM_USER=tale-reader
curl -k --user "$DSM_USER" -X PROPFIND \
  -H 'Depth: 0' -H 'Content-Type: application/xml' \
  --data '<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><d:resource-id/><oc:fileid/><oc:id/></d:prop></d:propfind>' \
  'https://nas.lan:5006/Projects/Acme/'
```

Eine Eigenschaft, die unter `200 OK` mit einem Wert zurückkommt, ist eine ID, die das NAS gibt; eine unter `404 Not Found` wird nicht angeboten. Benenne den Ordner in DSM um, frage mit seiner neuen Adresse erneut und vergleiche: Eine ID, die gleich bleibt, kann Tale verfolgen. Fehlt jede Eigenschaft, lehnt die Automatisierung das NAS mit **Der Server gibt seinen Ordnern keine ID** ab und ändert nichts. Eine ID, die sich mit dem Namen des Ordners ändert, erkennt sie nicht von einer, die bleibt: Hat sich der Wert nach der Umbenennung geändert, nutze dieses NAS nicht für die Automatisierung, denn Tale würde für den umbenannten Ordner ein zweites Projekt anlegen und, wenn du das gewählt hast, das erste archivieren.

Prüfe noch etwas, das eine Umbenennung nicht zeigt: dass keine ID zweimal vergeben wird. Lösche in DSM einen Testordner, lege einen anderen Ordner mit demselben Namen an und frage erneut: Die ID muss eine andere sein. Tale vertraut einer ID vollständig; gibt ein Server einem neuen Ordner die ID eines gelöschten (das kann bei einer ID passieren, die eine wiederverwendete Dateisystemnummer ist), nähme das Projekt des gelöschten Ordners die Dateien des neuen auf, ohne dass etwas darauf hinweist.

### Stattdessen pushen: Cloud Sync in den WebDAV-Server von Tale {#push-route}

Kann Tale das NAS nicht erreichen, kann das NAS Tale erreichen. Tale betreibt einen eigenen WebDAV-Server, und Cloud Sync von Synology unterstützt WebDAV-kompatible Dienste als Ziel. Ein Cloud-Sync-Task kann damit eine Freigabe in die Dokumentenzentrale schieben. Synology dokumentiert die einzelnen Teile; diese Kombination haben wir nicht betrieben.

Erzeuge in Tale mit einem Konto, das auf die Entwicklereinstellungen zugreifen darf, unter **Einstellungen > API > WebDAV** ein App-Passwort. Nutze die Adresse der Organisation `https://<dein-tale-host>/dav/<org-slug>/documents/`, die E-Mail-Adresse des Kontos als Benutzernamen und das App-Passwort ([Tale-Dokumente über WebDAV öffnen](/de/platform/connectors/webdav)). Lege auf dem NAS einen Cloud-Sync-Task für einen WebDAV-kompatiblen Dienst an. Ein Cloud-Sync-Task arbeitet laut Synology bidirektional, nur herunterladend oder nur hochladend; der nur hochladende schiebt die Änderungen des NAS nach Tale. Cloud Sync nutzt HTTP auf Port 80, solange die URL nicht https oder einen Port nennt; schreibe also `https://` in die Adresse.

Was Synology zu Cloud Sync und WebDAV dokumentiert ([Hilfe von Synology](https://kb.synology.com/en-us/DSM/help/CloudSync/cloudsync_working_with_different_cloud?version=7)): Änderungszeiten von Dateien werden nicht synchronisiert, Pfade über 2.048 Zeichen und Namen über 255 werden übersprungen, der Pfad darf `/./` und `/../` nicht enthalten, es gibt keine inkrementellen Updates, und der längste Abfragezeitraum beträgt einen Tag. Der WebDAV-Server von Tale weist `Depth: infinity` ab und verlangt bei Uploads `Content-Length` ([WebDAV-API](/de/develop/webdav-api)); ob die Anfragen von Cloud Sync das erfüllen, wissen wir nicht.

| Aspekt                       | Pull: Mitglieder verbinden das NAS                                                                                                            | Push: Cloud Sync in Tale                                                                              |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Wer eine Übertragung anstößt | Tale, etwa alle 15 Minuten                                                                                                                    | Das NAS nach dem Zeitplan von Cloud Sync, höchstens einen Tag Abstand                                 |
| Richtung im Netz             | Tale erreicht das NAS                                                                                                                         | Das NAS erreicht Tale; kein eingehender Port am NAS                                                   |
| Was als geändert gilt        | Größe und Änderungszeit einer Datei auf dem NAS                                                                                               | Was Cloud Sync entscheidet: Es überträgt keine Inkremente und behält bei WebDAV keine Änderungszeiten |
| Zugangsdaten                 | Ein DSM-Benutzer mit Leserechten, in der verschlüsselten Verbindung jedes Mitglieds                                                           | Ein App-Passwort von Tale, auf dem NAS gespeichert und einzeln widerrufbar                            |
| Wo Dateien landen            | Im Ordner, den ein Mitglied synchronisiert, laufend nachgeführt; eine Datei, die das NAS als gelöscht meldet, verschwindet aus der Spiegelung | In der Dokumentenzentrale, wie der Upload jedes WebDAV-Clients; Löschungen ungetestet                 |
| Betreibereinstellungen       | `TALE_WEBDAV_SOURCE_HOSTS`, ein vertrauenswürdiges Zertifikat (`TALE_EXTRA_CA_CERTS_B64`)                                                     | Keine in Tale; die Adresse von Tale muss https sein und vom NAS erreichbar                            |
| Von uns getestet             | Gegen das WebDAV-Modul von Apache und den WebDAV-Server von Tale, nicht gegen DSM                                                             | Nein                                                                                                  |

## Was wir geprüft haben und was nicht {#verified}

Wir hatten keine Synology-Hardware. Auf der Seite von Tale geprüft:

- Der WebDAV-Client von Tale gegen `mod_dav` von Apache und gegen den eigenen WebDAV-Server von Tale, darunter eine 27 MB große Datei, die vom Server gestreamt wurde, und Namen mit Unicode-Zeichen.
- Tale liest nur Größe und Änderungszeit einer Datei, um zu entscheiden, ob sie sich geändert hat. Es sendet nie `Depth: infinity` und nutzt keine Sperren.
- Die Verwaltungsordner von Synology werden übersprungen, und ein privater Host, den der Betreiber nicht genannt hat, wird abgelehnt.
- In einem Container mit den echten iptables-Regeln wies die Egress-Sperre eine LAN-Adresse ab. Mit der Adresse in `TALE_WEBDAV_SOURCE_HOSTS` antwortete das NAS, während die Nachbaradresse abgewiesen blieb; mit dem Hostnamen antwortete es ebenfalls.
- Der Client von Tale gegen einen Apache-HTTPS-Server mit einem selbst signierten Zertifikat, wie DSM es selbst erstellen kann, scheiterte mit einem Zertifikatsfehler und gelang, sobald `NODE_EXTRA_CA_CERTS` auf dieses Zertifikat zeigte. Mit Node 22 wurde eine für den Test erstellte private Zertifizierungsstelle ohne die Variable abgelehnt und mit ihr akzeptiert, und eine fehlende Datei erzeugte nur eine Warnung im Log.
- Der Entrypoint machte aus `TALE_EXTRA_CA_CERTS_B64` eine Datei, der Node vertraute, für eine Zertifizierungsstelle und für ein selbst signiertes Zertifikat. Er lehnte einen Wert ab, der einen privaten Schlüssel enthielt, ignorierte einen Wert, der nicht das Base64 von PEM war, und ließ eine eingebundene Datei in `NODE_EXTRA_CA_CERTS` in Ruhe.
- Das mitgelieferte MinIO-Image startete auf einem Dateisystem, das erweiterte Attribute mit `Not supported` ablehnt (ein macOS-Bind-Mount unter Docker Desktop), speicherte ein Objekt mit Inhaltstyp und ETag und lieferte dieselben Bytes zurück. Die Compose-Beispiele lassen sich mit der `compose.yml` des Repositorys zusammenführen.
- Arbeitsspeicher. In diesem Release liest Tale eine Datei vollständig ein, bevor es sie speichert, wie bei jedem Import, bis zum Upload-Limit von 512 MiB. Beim Synchronisieren einer 400 MB großen Datei stieg der residente Speicher des Backends von etwa 0,4 GB auf 1,7 GB, solange die Datei gelesen wurde. Eine Datei über dem Limit wurde abgelehnt, bevor ein Byte gelesen war, und der Speicher stieg nicht. Eine Organisation hat über alle Worker hinweg bis zu vier Synchronisierungen, die gleichzeitig lesen, während ein Worker höchstens `WORKER_CONCURRENCY` davon ausführt (standardmäßig 5). Gib dem Backend deshalb Speicher für die größten Dateien deiner Freigaben, oder halte solche Dateien aus den Ordnern heraus, die du synchronisierst.

Nicht geprüft:

- Synology-Hardware und jede DSM-Version sowie das Verhalten des WebDAV Server von DSM über das hinaus, was Synology dokumentiert: wie er an seinem Stamm antwortet, wie er Änderungszeiten und ETags meldet, wie er Sperren, `Depth: infinity` und sehr große Dateien behandelt und welches Zertifikat er ausstellt.
- Ein laufender `tale deploy`-Workspace mit diesen Variablen. Wir haben die Compose-Datei gelesen, die er erzeugt und die die `.env` des Projekts an jeden Dienst weitergibt, der das Tale-Image betreibt, aber keinen bereitgestellt.
- `object-store-data` auf NFS- oder iSCSI-Speicher, die Empfehlungen von MinIO selbst für Netzwerkdateisysteme und die Sicherung des Speichers mit Hyper Backup.
- Tale auf Container Manager.
- Cloud Sync in den WebDAV-Server von Tale.
- WebDAV Server hinter dem Reverse Proxy von DSM.
- Ob WebDAV Server von DSM Ordnern eine ID gibt, sie bei einer Umbenennung behält und die ID eines gelöschten Ordners nie an einen neuen vergibt. Die Automatisierung, die aus jedem Ordner ein Projekt macht, braucht eine; [Prüfen, ob das NAS Ordnern eine ID gibt](#folder-id-check) zeigt, wie du fragst.
