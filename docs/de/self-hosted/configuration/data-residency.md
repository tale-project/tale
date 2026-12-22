---
title: Datenspeicher wählen und umziehen
description: Unterscheide Bereitstellungsstandards und Organisationsspeicher, richte Verbindungen ein und plane den Umzug vorhandener Daten.
---

Wähle Speicher für drei Datenarten: Anwendungsdatensätze, durchsuchbares Wissen und Originaldateien. Der Umzug einer Art verschiebt die anderen nicht. Speicherorte bestimmen auch nicht, wo ein Modellanbieter oder Connector Anfragen verarbeitet. Beziehe diese Ziele in deine Prüfung der Datenresidenz ein.

## Umfang der Änderung wählen

| Speicher | Bereitstellungsweite Einstellung | Organisationsspezifische Einstellung |
| --- | --- | --- |
| Anwendungsdatenbank: Nutzer, Chats, Läufe und Audit-Daten | `DATABASE_URL` | Auf dieser Seite keine eigene Anwendungsdatenbank pro Organisation. |
| Wissensdatenbank: extrahierter Text, Embeddings, Suchindizes und Webinhalte | `KNOWLEDGE_DATABASE_URL` | **Einstellungen > Datenresidenz > Wissensdatenbank** |
| Originaldateien: Dokumente, Anhänge, Audio und erzeugte Medien | `OBJECT_STORE_*` | **Einstellungen > Datenresidenz > Objektspeicher** |

Der mitgelieferte Stack betreibt `tale_app` und `tale_knowledge` als getrennte Datenbanken in einem Postgres-Dienst. Andere Aufbauten können eigene Dienste verwenden. Die vom Deployment erzeugten Umgebungswerte wählen die Standards. Ein allein gestarteter Anwendungsprozess erfindet keine funktionierenden Objektspeicher-Zugangsdaten.

Organisationsänderungen brauchen Admin- oder Inhaber-Rechte. Ohne eigene Verbindung nutzt Tale den Bereitstellungsstandard und trennt Daten nach Organisation. Eine ungültige konfigurierte Wissensverbindung verursacht einen Fehler, statt unbemerkt eine andere Datenbank zu verwenden.

## Externe Datenbank vorbereiten

Stelle Datenbank und Zugangsdaten vor der Tale-Änderung bereit. Die Anwendungsdatenbank braucht eine Rolle, die ihre Schema-Migrationen anwenden darf. Für Wissen muss `vector` installiert sein; `pg_search` ergänzt den BM25-Teil der Hybridsuche. Mit pgvector allein erhältst du Vektorsuche ohne diesen Stichwortanteil. Tale legt Wissensschemata und Tabellen an, installiert aber keine Erweiterungen auf deiner Datenbank.

Nutze eine direkte oder sitzungskompatible Postgres-Verbindung. Transaction-Pooling verträgt sich nicht mit den verwendeten Sitzungssperren, `LISTEN` und vorbereiteten Anweisungen. Für `sslmode=verify-ca` oder `verify-full` stellst du die nötigen PEM-Stammzertifikate über `POSTGRES_CA_FILE` bereit und mountest die Datei in beiden Backend-Rollen. Prüfe Verbindung und Rechte aus dem Bereitstellungsnetz.

Lege vor der Umschaltung fest, wie vorhandene Anwendungs- oder Wissensdaten ans Ziel kommen, und erstelle abgestimmte Backups. Das Speichern einer Verbindung ändert nur das Ziel nachfolgender Operationen. Alte Zeilen werden nicht kopiert und Dokumente nicht automatisch neu indexiert.

## Bereitstellungsstandards ändern

Ändere `.env` und stelle die betroffenen Backend-Dienste neu bereit oder erstelle sie neu. `docker compose restart` behält die bisherige Umgebung. Ziehen beide Datenbanken aus dem mitgelieferten Dienst aus, bewahre dessen altes Volume bis zur Abnahme der neuen Speicher und des Wiederherstellungsplans auf.

Beim Standard-Objektspeicher gleicht das Backend `default/object-storage/connection.json` und die Geheimnisdatei beim Start mit der Umgebung ab. Das Ergebnis unterscheidet `seeded`, `reconciled`, `skipped` bei fehlenden Zugangsdaten und `ignored` bei einer vom Betreiber verwalteten Datei. Mit `"managedBy": "operator"` übernimmst du die Dateiverwaltung selbst.

Ein anderer Standard-Bucket oder Endpunkt kopiert keine vorhandenen Dateien. Übertrage sie mit Speicherwerkzeugen unter Erhalt von Schlüsseln und benötigten Metadaten. Koordiniere die Umschaltung, bevor du den alten Speicher entfernst. Externe Datenbanken und Buckets liegen außerhalb der Datensicherung durch CLI-Volume-Snapshots. Aktualisiere dabei die Verfahren für [Backups und Wiederherstellung](/de/self-hosted/operate/backups-and-restore).

## Wissensdatenbank einer Organisation verbinden

1. Öffne **Einstellungen > Datenresidenz** in der Zielorganisation und trage unter **Wissensdatenbank** Host, Port, Datenbank, Benutzer, SSL-Modus und Passwort ein.
2. Wähle **Verbindung testen**. Der Test prüft die Felder zuerst wie **Speichern** und nennt einen fehlenden Host, eine fehlende Datenbank oder einen fehlenden Benutzer unter dem Feld, statt zu laufen. Prüfe Erreichbarkeit und Erweiterungen. Ein erfolgreicher Verbindungstest belegt keinen abgeschlossenen Korpusumzug.
3. Speichere erst, wenn Ziel und Plan für vorhandene Daten bereit sind. Folgende Anfragen nutzen die gewählte Verbindung ohne Container-Neustart.
4. Indexiere ein Testdokument, suche nach einer bekannten Formulierung und prüfe, ob benötigte ältere Inhalte weiter verfügbar sind.

Die Dateien liegen unter `$TALE_CONFIG_DIR/<orgSlug>/knowledge/`: `connection.json`, `connection.secrets.json` und `embedding.json`. Bei konfiguriertem age-Schlüssel nutzt die Geheimnisdatei SOPS. Das Entfernen der Verbindung leitet wieder auf den Standard um. Externe Daten bleiben bestehen, sind über die entfernte Verbindung aber nicht mehr zugänglich.

### Embedding-Modell auf den Korpus abstimmen {#das-embedding-modell-der-organisation}

Wähle unter **Embedding-Modell** Anbieter und gespeicherte Zugangsdaten und dann das Modell. **Modell** führt die Embedding-Modelle aus dem Katalog des Anbieters auf und füllt die Vektorbreite aus dem Katalog aus. Aus einer Modellliste, die Tale direkt beim Endpunkt abruft, etwa bei einem Gateway, liest Tale keine Vektorbreite. Tale füllt sie für ein gelistetes Modell nur aus, wenn der eigene Katalog sie für genau dieses Modell nennt, unter demselben Namen oder, wie bei Gateways üblich, mit dem Anbieternamen des Katalogs davor: `openrouter/qwen/qwen3-embedding-8b` und `openai/text-embedding-3-small` erhalten 1536. Für jedes andere gelistete Modell trägst du die Breite ein, die das Modell erzeugt. Ein Anbieter, der überhaupt kein Embedding-Modell anbietet, etwa Anthropic, lässt sich nicht wählen: In der Zeile steht **Bietet keine Embeddings**, und du wählst einen anderen Anbieter. Kennt Tale für den Anbieter keine Vektorbreite, trägst du das Modell-Tag (bei Azure OpenAI den Namen deines Deployments) und die Vektorbreite ein, die dieses Modell erzeugt. Das gilt für einen mitgelieferten Anbieter, dessen Katalog kein Embedding-Modell führt, für einen von deiner Organisation selbst definierten Anbieter, dessen Modellliste keines führt, und für Azure OpenAI, dessen Deployments deine eigenen Namen tragen. Welcher der beiden Fälle vorliegt, entscheidet die [`embedding`-Angabe](/de/self-hosted/configuration/providers#was-ein-connector-deklariert) des Anbieters, und das Speichern lehnt einen Anbieter ohne Embeddings ab, egal auf welchem Weg die Anfrage kommt. Kann Tale die Angaben nicht prüfen, sagt der Abschnitt das und bietet **Erneut versuchen** an; bis die Prüfung antwortet, lässt sich kein Modell wählen. Eine optionale Basis-URL wählt einen OpenAI-kompatiblen Endpunkt. Ohne konfiguriertes Embedding-Modell können Wissensindexierung und Suche nicht regulär arbeiten.

Eine Wissensdatenbank speichert Vektoren der Breiten 256, 384, 512, 768, 1024, 1536, 2048, 3072 und 4096 und hält jede Breite von den anderen getrennt. Organisationen auf derselben Datenbank können deshalb Modelle unterschiedlicher Breite verwenden. Eine Breite außerhalb dieser Liste lässt sich nicht speichern. Oberhalb von 2000 steht der Vektorsuche kein Index zur Verfügung; sie wird mit wachsendem Korpus langsamer.

Speicherst du ein anderes Modell, stellt Tale die bereits indexierten Dokumente und E-Mails wieder in die Warteschlange, und jedes erhält neue Vektoren vom neuen Modell. Dafür wird der Embedding-Anbieter für jedes davon erneut aufgerufen. Tale merkt sich, welches Modell die Vektoren eines Dokuments erzeugt hat, und vergleicht Name und Vektorbreite des Modells: Ein Modell anderer Breite zählt ebenso als Wechsel wie ein anderes Modell gleicher Breite. Namen zählen so, wie sie gespeichert sind: `text-embedding-3-small` und `openai/text-embedding-3-small` sind zwei Modelle. Speicherst du dasselbe Modell unter demselben Namen über einen anderen Anbieter, etwa ein zweites Gateway, bleiben die Dokumente, wie sie sind. Solange ein Dokument in der Warteschlange wartet, findet die Suche es weiterhin über seine Wörter, und die Suche nach Bedeutung findet es wieder, sobald es seine neuen Vektoren hat. Ein anderes Modell lässt sich nur speichern, wenn die Wissensdatenbank antwortet: Antwortet sie nicht, wird das Speichern abgelehnt, und du speicherst erneut, sobald sie wieder antwortet. Tale scannt außerdem die Websites der Organisation erneut, wodurch ihre Seiten Vektoren in einer neuen Breite erhalten. In derselben Breite behält eine Seite ihre Vektoren, bis sich ihr Text ändert. Nach dem Wechsel zu einem anderen Modell gleicher Breite behält sie also die Vektoren des alten Modells, und die Suche nach Bedeutung kann sie bis dahin verfehlen.

`embedding.json` kann `minSimilarity` als Untergrenze für den Vektoranteil der Assistentensuche setzen; der Standard ist `0.45`. Das Einstellungsformular erhält diesen Dateiwert, bietet aber kein Feld dafür. Stimme ihn anhand repräsentativer Suchanfragen ab. Die REST-Wissenssuche verwendet eine Grenze nur, wenn die Anfrage sie angibt. Es ist kein allgemeiner Schwellenwert für alle Suchen.

### Anfragen an einen selbst betriebenen Embedding-Server dosieren {#kapazitaet-des-embedding-servers}

Zwei weitere optionale Einstellungen in `embedding.json` beschreiben, wie viel Arbeit der Embedding-Server verkraftet. Setze sie, wenn du den Server selbst betreibst, etwa einen Modellserver auf eigener Hardware, der eine Anfrage nach der anderen berechnet und die übrigen in eine Warteschlange stellt. Wie `minSimilarity` gibt es sie nur in der Datei: Das Einstellungsformular behält sie beim Speichern bei, und die CLI deklariert sie in der Ressource `knowledge-embedding`.

- `maxConcurrentRequests` (1 bis 64, Standard 3) legt fest, wie viele Embedding-Anfragen an dieses Modell Tale für die Organisation gleichzeitig offen hält. Dokumentindexierung, die Indexierung eingehender E-Mails, Website-Scans und Suchen teilen sich dieses Limit. Weitere Anfragen warten in der Reihenfolge ihres Eintreffens; nur eine Suchanfrage zieht an wartenden Indexierungs-Batches vorbei. Jeder Tale-Prozess zählt für sich, sodass die API und jedes Worker-Replikat das Limit jeweils ausschöpfen können. Ein niedrigerer Wert gilt sofort, ein höherer erst, wenn die unter dem alten Wert gestarteten Anfragen abgeschlossen sind. Berechnet der Server eine Anfrage nach der anderen, erzeugt ein höherer Wert keine zusätzliche Last; jede Anfrage wartet nur länger.
- `minTokensPerSecond` (eine beliebige positive Zahl) ist die niedrigste Rate, mit der der Server unter seiner üblichen Last Embeddings für dieses Modell berechnet. Miss sie, während auf derselben Hardware andere Arbeit läuft, etwa ein Chat-Modell, aber zähle die Zeit nicht mit, die eine Anfrage hinter anderen Anfragen wartet. Diese Wartezeit rechnet Tale selbst hinzu.
- `maxTokensPerMinute` und `maxRequestsPerMinute` (ganze Zahlen) dosieren, was Tale diesem Modell innerhalb einer Minute schickt, für die Organisation in jedem Tale-Prozess. Setze sie auf die Minutenlimits eines gehosteten Anbieters, die pro Anbieterkonto über alle Deployments gezählt werden, die sich den Schlüssel teilen: Ein Indexierungs-Batch, der ein Limit überschreiten würde, wartet, bis genug von der letzten Minute verstrichen ist, sodass ein Crawl über Hunderte Seiten dosiert wird statt mit `429` abgewiesen zu werden. Tale schätzt Tokens anhand der Zeichen, eher zu hoch, hält zusätzlich ein Sechzigstel jedes Limits innerhalb jeder einzelnen Sekunde ein – ein Anbieter setzt seinen Minutenwert auch pro Sekunde durch – und bemisst jede Anfrage so, dass sie in diese Sekunde passt. Ein `429`, das der Anbieter trotzdem schickt, hält jede Anfrage der Organisation an dieses Modell an und wird im Minutentakt wiederholt; eine Suchanfrage wird von beidem nicht gebremst. Alibaba Cloud Model Studio erlaubt für text-embedding-v4 zum Beispiel 1.800 Anfragen und 1.000.000 Tokens pro Minute.

```json
{
  "providerSlug": "local-embedding",
  "model": "example-embedding",
  "dimensions": 1024,
  "baseUrl": "https://embeddings.example.internal/v1",
  "maxConcurrentRequests": 2,
  "minTokensPerSecond": 800,
  "maxTokensPerMinute": 1000000,
  "maxRequestsPerMinute": 1800
}
```

Jede Embedding-Anfrage hat eine Obergrenze: 15 Minuten für die Indexierung und 5 Minuten für eine Suchanfrage, auf die eine Chat-Antwort wartet. Ohne `minTokensPerSecond` weiß Tale nicht, wie lange die Warteschlange des Servers dauern kann, und lässt eine Anfrage ihre ganze Obergrenze ausschöpfen. Mit dieser Einstellung gibt Tale jeder Anfrage Zeit für die Arbeit, die auf dem Server vor oder neben ihr liegen kann, und für ihre eigene. Dazu zählen die Tokens der Anfrage selbst, großzügig aus ihren Zeichen geschätzt, die übrigen Anfragen, die dieser Tale-Prozess gleichzeitig offen haben kann, und `maxConcurrentRequests` weitere von anderen Clients. Jede dieser Anfragen rechnet Tale mindestens als vollen Batch aus 64 Texten mit je 1.024 Tokens. Die Summe teilt Tale durch `minTokensPerSecond` und schlägt 50 % auf, gibt aber nie weniger als 60 Sekunden und nie mehr als die Obergrenze. Mit dem Beispiel oben bekommt ein voller Batch mit gewöhnlichem Text rund acht Minuten und eine Suchanfrage ihre Obergrenze von fünf Minuten. Eine Suchanfrage endet außerdem nach insgesamt fünf Minuten, einschließlich der Wartezeit auf einen freien Platz. Teilen sich mehr Clients den Server als ein weiterer Tale-Prozess mit demselben Limit, gib eine niedrigere Rate an.

Eine Anfrage, deren Zeit abgelaufen ist, sendet Tale nicht sofort erneut: Der Server hatte sie die ganze Zeit, und eine Wiederholung würde seine Warteschlange nur verlängern. Eine abgelehnte Verbindung, eine Ratenbegrenzung oder ein Serverfehler wird nach einer Pause wiederholt, die mit jedem Versuch wächst, oder nach der Pause, die ein ausgelasteter Server mit `Retry-After` verlangt, höchstens einer Minute. Verlangt ein Server eine längere Pause, lässt Tale ihn in Ruhe. Schlägt bei einer Anfrage aus mehreren Batches einer fehl, etwa bei einer langen Webseite, bricht Tale die übrigen Batches ab, ob sie laufen oder noch warten, sodass der Server nicht weiter an ihnen rechnet.

Für die Indexierung eines Dokuments bleiben pro Versuch höchstens 15 Minuten. Braucht ein großes Dokument oder eine lange Warteschlange mehr, endet der Versuch an dieser Grenze und bricht seine offene Anfrage ab; eine Anfrage, deren Zeit abläuft, beendet den Versuch ebenfalls. Der nächste Versuch beginnt nach einer Pause, die mit jedem Versuch wächst, und macht nach den bereits gespeicherten Chunks weiter. Ist ein Dokument nach sechs Versuchen noch nicht fertig, erscheint es als fehlgeschlagen. **Indexierung erneut versuchen** macht dann bei den gespeicherten Chunks weiter.

## Bucket einer Organisation verbinden

1. Stelle einen S3-kompatiblen Bucket mit den benötigten Objektrechten bereit. Konfiguriere CORS für die tatsächlichen Browser-Ursprünge und benötigten Methoden `GET`, `PUT` und `HEAD`.
2. Trage unter **Objektspeicher** Region, bei Bedarf Endpunkt, Bucket, optionales Schlüsselpräfix und Zugangsdaten ein. Nutze Path-Style, wenn dein Speicher es verlangt.
3. Wähle **Verbindung testen** und speichere danach. Eine fehlende Region, ein fehlender Bucket oder ein Wert über der Längengrenze eines Felds wird unter dem Feld genannt, bevor etwas gesendet wird. Der Servertest schreibt, liest und löscht ein Testobjekt; Browser-CORS prüft er nicht.
4. Lade im Browser eine Testdatei hoch und wieder herunter, bevor du dich auf die Verbindung verlässt.

Neue Uploads verwenden den Organisations-Bucket. Ältere Dateien im Standardspeicher können über gemischte Referenzen lesbar bleiben. Die Verbindung allein erfüllt daher keine Pflicht, auch den bisherigen Bestand umzuziehen. Die Konfiguration liegt unter `$TALE_CONFIG_DIR/<orgSlug>/object-storage/connection.json` und `connection.secrets.json`.

Entfernst du die Verbindung, gehen neue Uploads an den Standardspeicher. Vorhandene Objekte bleiben im Organisations-Bucket. Tale kann sie erst nach Wiederherstellen der Verbindung wieder lesen.

Ein Endpunkt in einem privaten Netz, etwa ein NAS unter `192.168.1.20`, wird beim Testen oder Speichern der Verbindung mit `PRIVATE_HOST_BLOCKED` abgelehnt, solange der Betreiber nicht `TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1` in der Backend-Umgebung setzt und die Backend-Dienste neu erstellt. Die Prüfung liest die Adresse so, wie sie geschrieben ist: Ein Name, der nur auf eine private Adresse auflöst, besteht sie, und unter Docker weist die Egress-Sperre des Backends die Verbindung dann ab; auch das hebt die Einstellung auf. Bei einem Speicher, dessen Zertifikat keine öffentliche Zertifizierungsstelle signiert hat, muss das Backend dem Zertifikat vertrauen: Trage dessen Base64 in `TALE_EXTRA_CA_CERTS_B64` ein oder binde die PEM-Datei ein und nenne sie in `NODE_EXTRA_CA_CERTS`. Das Backend vertraut ihm dann für jede ausgehende TLS-Verbindung; nimm also das eigene Zertifikat des Speichers oder eine private Zertifizierungsstelle, niemals ein breites Bündel ([Ein Synology NAS mit Tale nutzen](/de/self-hosted/configuration/synology-nas#nas-certificate) nennt die Schritte). Browser laden über vorsignierte URLs hoch und herunter; der Speicher muss für sie daher auch unter dem Endpunkt erreichbar sein, für den Tale signiert: dem Endpunkt, den du für den Bucket einer Organisation speicherst, und `OBJECT_STORE_PUBLIC_ENDPOINT` beim Deployment-Standard (siehe die [Umgebungsvariablen-Referenz](/de/self-hosted/configuration/environment-reference#object-store)). Für ein Synology NAS sagt [Ein Synology NAS mit Tale nutzen](/de/self-hosted/configuration/synology-nas), was DSM leisten kann und was nicht.

### Vorhandene Dateien gezielt verschieben

Nutze nach dem Speichern des Buckets **Bestehende Dateien verschieben** im selben Abschnitt. Prüfe eine angebotene Vorschau, bestätige den Umzug und verfolge den Fortschritt. Halte die Verbindung bis zum Abschluss stabil.

Der Nachzug durchläuft referenzierte Dokumente samt Verlauf, hochgeladene Dateien, erzeugtes Audio und Videotranskripte dieser Organisation. Er kopiert jedes Objekt mit Inhaltstyp, prüft die Zielgröße und löscht danach die Quelle. Objektschlüssel bleiben erhalten. Bereits verifizierte Kopien lassen sich nach einer Unterbrechung abschließen. Das ist ein Umzug, kein zusätzliches Backup oder kryptografischer Inhaltsnachweis.

Das Ziel muss sich vom Standardspeicher unterscheiden. Prüfe bei einem Fehlschlag letzten Fehler und Fortschritt vor einem neuen Lauf. Bewahre beide Speicher auf, bis Ergebnis und Downloads beispielhafter alter Dateien bestätigt sind. [Geheimnisse mit SOPS](/de/self-hosted/configuration/secrets-with-sops) erklärt den Schutz der Verbindungsdateien.

## Prompts auf EU-Endpunkten halten {#eu-processing}

Wo du Tale betreibst, entscheidet nicht darüber, wo ein Modell einen Prompt verarbeitet. Das entscheidet der Endpunkt, den jeder Anbieter aufruft. Ist **Prompts nur in der EU/im EWR verarbeiten** aktiv, sendet Tale einen Modellaufruf nur an den EU-Endpunkt eines Anbieters oder an einen Host, den du bestätigt hast. [Prompts nur in der EU/im EWR verarbeiten](/de/platform/admin/governance/content-models#eu-processing) beschreibt den Schalter, und [Prompts auf EU-Endpunkten halten](/de/cloud/data-residency#eu-processing) zeigt, wo jede Art von Endpunkt einen Prompt verarbeitet und wo eine Ablehnung erscheint.

Ein Modellserver, den du betreibst, verarbeitet einen Prompt dort, wo er läuft: Bestätige seinen Host nur, wenn er in der EU/im EWR läuft. Ein Proxy oder Router reicht den Prompt weiter. Bestätige ihn deshalb nur, wenn er in der EU/im EWR läuft und auch jedes Ziel, an das er weiterleitet, dort verarbeitet.

Die Organisationsrichtlinie liegt unter `$TALE_CONFIG_DIR/<orgSlug>/governance/model-access.yml` und hat den Richtlinientyp `model_access`. Die Seite Modelle bearbeitet dieselbe Datei. Ohne die Datei oder ohne `euProcessing` darin ist der Schalter aus:

```yaml
enabled: false
mode: blocklist
rules: []
euProcessing:
  enabled: true
  hosts:
    - llm.example.internal
    - my-resource.openai.azure.com
```

- `euProcessing.enabled` schaltet die Regel ein, unabhängig vom eigenen `enabled` der Richtlinie, das die Regeln zum Erlauben und Sperren von Modellen steuert.
- `hosts` listet bis zu 100 bestätigte Hosts, jeden so, wie er in der Basis-URL seines Anbieters steht: als Hostnamen in Kleinbuchstaben, als IPv4-Adresse oder als IPv6-Adresse in eckigen Klammern, ohne Schema, Port, Pfad oder Platzhalter.
- Ein Host von OpenRouter, OpenAI oder Mistral außer seinem EU-Endpunkt bleibt abgelehnt, auch wenn er eingetragen ist, und die Seite Modelle speichert ihn nicht.
- Tale liest die Datei bei jedem Modellaufruf, eine Änderung gilt also ab dem nächsten Aufruf, ohne Neustart. Solange die Datei nicht gelesen werden kann oder nicht zu ihrem Schema passt, wird jeder Modellaufruf der Organisation abgelehnt, ob der Schalter aktiv ist oder nicht, die Modellauswahlen bieten kein Modell an, und das Backend protokolliert, dass die Modellzugriffsrichtlinie nicht gelesen werden kann.

Eine Ablehnung erscheint in den [Audit-Logs](/de/platform/admin/governance/audit-logs) als **Modellzugriff abgelehnt**. Die Auswahl des Modells, das Bilder liest, deckt der Schalter noch nicht ab. Wo eine Antwort verarbeitet wurde, zeigt **Region** in **Nachrichteninformation**, die du unter der Antwort mit **Info anzeigen** öffnest. [Sehen, wie eine Antwort entstanden ist](/de/platform/chat/basics#reply-details) erklärt die Zeile.
