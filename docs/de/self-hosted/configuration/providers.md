---
title: Anbieter
description: Konfiguriere eigene KI-Endpunkte, verstehe Anbieterdefinitionen und übergib Zugangsdaten aus der Bereitstellungsumgebung.
---

Unterscheide bei einem KI-Anbieter drei Dinge: Connector-Definition, Zugangsdaten der Organisation und Modellserver. Der Connector beschreibt Endpunkt und Protokoll, Zugangsdaten steuern den Zugriff, und der Endpunktbetreiber betreibt den Modelldienst.

Diese Seite behandelt eigene Anbieterdefinitionen und Geheimnisse aus der Umgebung. Zugangsdaten und Standardmodelle in der App beschreibt [KI-Anbieter](/de/platform/admin/providers).

## Lokale Anbieterendpunkte

Ein lokaler Inferenzserver braucht eine Anbieterdefinition und die Erlaubnis für das Backend, seinen Host zu erreichen. Die Definition installiert keinen Server und lädt kein Modell.

1. Mache den Inferenzserver für jede Backend-Rolle erreichbar, die ihn aufruft. `localhost` bezeichnet im Container diesen Container, nicht den Hostrechner. Prüfe Namensauflösung, Netzwerkzugriff und gegebenenfalls das TLS-Zertifikat aus dem tatsächlichen Laufzeitnetz.
2. Setze für einen privaten oder Loopback-Endpunkt `TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1` in der Backend-Bereitstellungsumgebung. Die Einstellung erlaubt private Anbieterhosts für die gesamte Installation; sie ist keine Freigabeliste einzelner Anbieter. Cloud-Metadatenendpunkte bleiben gesperrt. Erstelle die betroffenen Container neu, um die Änderung zu übernehmen. Ein Neustart behält ihre bestehende Compose-Umgebung.
3. Lege die Anbieterdefinition unter `TALE_CONFIG_DIR/<orgSlug>/providers/local-models.yml` ab oder nutze den [verwalteten Konfigurationsablauf](/de/self-hosted/configuration/config-releases). Halte das native Anbieterschema ein und wähle einen Namen, der nicht mit einer mitgelieferten Definition kollidiert. Ein Organisationsadmin kann dieselbe Datei auch in der App anlegen: **Zugangsdaten hinzufügen** > **Eigener Anbieter** unter **Einstellungen > KI-Anbieter**; siehe [Einen eigenen Anbieter definieren](/de/platform/admin/providers#einen-eigenen-anbieter-definieren).

Ersetze im Beispiel private IP und Port durch deinen erreichbaren Server. HTTP ist nur für als privat oder Loopback erkannte Hosts zulässig; öffentliche Endpunkte brauchen HTTPS. Ein interner DNS-Name umgeht die Prüfung privater Hosts zur Anfragezeit nicht.

```yaml
name: local-models
displayName: Local models
apiFormat: openai
baseUrl: http://192.168.1.20:8000/v1
catalog:
  source: models-endpoint
auth:
  - method: api-key
  - method: env
```

Die Definition verwendet eine OpenAI-kompatible Chat-API und liest Modelle aus `/v1/models`. Prüfe die tatsächliche Kompatibilität des Servers. Eine Modellliste beweist noch nicht, dass Generierung, Werkzeugaufrufe oder Streaming funktionieren. Kann der Server keine Modelle auflisten, verwende `catalog.source: none`, trage die genauen Modellbezeichner in die Freigabeliste der Zugangsdaten ein und [beschreibe jedes Modell](#describe-models-without-a-listing) in der Definition. Eigene Anbieter laden keine statische Modelldatei aus dem Organisationsverzeichnis.

Lass anschließend einen Organisationsadmin unter [KI-Anbieter](/de/platform/admin/providers) Zugangsdaten hinzufügen, den Katalog aktualisieren und ein bestimmtes Modell für einen kurzen Chat auswählen. Prüfe die abgeschlossene Anfrage im Protokoll des vorgesehenen Inferenzservers. Für Embeddings, Sprache und Werkzeugverkehr musst du die Ziele getrennt prüfen; ein lokaler Chatendpunkt hält sie nicht automatisch lokal.

## Modelle ohne Modellliste beschreiben {#describe-models-without-a-listing}

Ein Anbieter mit `catalog.source: none` listet keine Modelle auf. Tale erfährt also nicht, was die Modelle in der Freigabeliste von Zugangsdaten verarbeiten können, und nimmt für jedes 128.000 Token und keine Bildeingabe an. Stellt ein Endpunkt mehr bereit, deklariere die tatsächlichen Werte unter `catalog.models`. Ein Beispiel ist ein internes Gateway, das Claude-Modelle im Anthropic-Format bereitstellt:

```yaml
name: claude-gateway
displayName: Claude gateway
apiFormat: anthropic
baseUrl: https://llm.example.com
catalog:
  source: none
  models:
    - id: claude-sonnet-gw
      contextWindow: 1000000
      supportsVision: true
    - id: claude-haiku-gw
      contextWindow: 200000
auth:
  - method: api-key
  - method: env
```

| Feld | Bedeutung |
| --- | --- |
| `id` | Der Modellbezeichner, genau wie ihn die Freigabeliste der Zugangsdaten nennt. |
| `contextWindow` | Das Kontextfenster, das der Endpunkt für das Modell bereitstellt, in Token. Ohne Angabe 128.000. |
| `supportsVision` | `true`, wenn das Modell Bilder liest. Ohne Angabe behandelt Tale das Modell als reines Textmodell. |

Eine Deklaration beschreibt ein Modell, sie macht es nicht verfügbar. Angeboten werden nur die Bezeichner in der Freigabeliste von Zugangsdaten; die Deklaration eines anderen Bezeichners bewirkt nichts. Nach dem Kontextfenster bemisst der Chat den Gesprächsverlauf, den er mitschickt, und Coding-Agenten fassen ihre Konversation innerhalb dieses Fensters zusammen, wie [Modellzugriff aus der Sandbox prüfen](#modellzugriff-aus-der-sandbox-pruefen) beschreibt. Ein Organisationsadmin kann dieselben Angaben in der App eintragen, unter **Modelldetails** bei den Zugangsdaten des Anbieters; siehe [Einen eigenen Anbieter definieren](/de/platform/admin/providers#einen-eigenen-anbieter-definieren). Mitgelieferte Connectors ohne Modellliste wie Azure OpenAI lassen sich so nicht beschreiben, weil ihre Definitionen zum Image gehören.

## Audiotranskription konfigurieren

Die Organisationsrichtlinie liegt unter `TALE_CONFIG_DIR/<org>/governance/transcription-model.yml` und hat den Richtlinientyp `transcription_model`. Die Seite [Modelle](/de/platform/admin/governance/content-models) bearbeitet dieselbe Auswahl. Eine fehlende Datei oder ein leeres Objekt bedeutet automatische Auswahl:

```yaml
{}
```

Um ein Modell festzulegen, gib beide Felder an. Dieses Beispiel verwendet das mitgelieferte OpenAI-Whisper-Modell und benötigt weiterhin einen aktiven, nutzbaren Zugang der Organisation:

```yaml
providerSlug: openai
modelId: whisper-1
```

Eine unvollständige Festlegung ist ungültig. Ist das festgelegte Modell nicht verfügbar, wechselt Tale nie zu einem anderen Modell. Stelle den Zugang oder die dafür erlaubten Modelle wieder her oder wechsle ausdrücklich zur automatischen Auswahl. Auch Lese- oder Validierungsfehler der Konfiguration verhindern die serverseitige Transkription. Die Richtlinie gilt für Audio- und Videodateien, Videolinks mit Audiotranskription und Serverdiktate. Die Spracherkennung des Browsers bleibt davon unabhängig.

Mit einem aktiven Standardzugang für OpenRouter findet Tale auch die Modelle zur Spracherkennung unter `/models?output_modalities=transcription`. Dafür gelten derselbe Zugang und dessen erlaubte Modelle. Übernimm beim Festlegen eines Modells die genaue Kennung aus diesem Katalog oder behalte die automatische Auswahl bei. Die Schnittstelle beschreibt [OpenRouters Anleitung zur Spracherkennung](https://openrouter.ai/docs/guides/overview/multimodal/stt).

Für einen eigenen OpenAI-kompatiblen Endpunkt verwende `catalog.source: models-endpoint`. Seine Antwort auf `/models` muss das Audiomodell mit einer genauen `id` und entweder `type: transcription` oder `architecture.output_modalities: [transcription]` ausweisen. Bei einem reinen Transkriptionsmodell darf `context_window` fehlen oder `0` sein; andere Modelle brauchen weiterhin einen positiven Wert. Ein Chatmodell mit Audioeingabe oder ein Sprachsynthesemodell gilt nicht automatisch als Transkriptionsmodell.

Tale sendet die Multipart-Felder `file` und `model` mit Bearer-Authentifizierung an `POST <baseUrl>/audio/transcriptions`. Bei OpenRouter fordert Tale `response_format: json` an, weil einige der dort verfügbaren Modelle `verbose_json` ablehnen. Andere kompatible Endpunkte müssen `response_format: verbose_json` unterstützen. Die JSON-Antwort liefert das Transkript als `text`. Tale verwendet zuerst eine gültige `duration`, ersatzweise eine gültige `usage.seconds`. Ist keiner der Werte nutzbar, verwendet Tale eine lokal gemessene Dauer, soweit verfügbar. Zeitangaben in `segments` können Videozeitstempel liefern; ohne sie bleibt das Transkript reiner Text. Ein Katalogeintrag beweist nicht, dass diese API funktioniert. Aktualisiere den Katalog, wähle das Modell, teste eine kurze Aufnahme und prüfe die Anfrage in den Logs dieses Endpunkts.

## Bildgenerierung konfigurieren {#configure-image-generation}

Die Organisationsrichtlinie liegt unter `TALE_CONFIG_DIR/<org>/governance/image-generation.yml` und hat den Richtlinientyp `image_generation`. Die Seite [Modelle](/de/platform/admin/governance/content-models#let-agents-generate-images) bearbeitet dieselben Einstellungen. Eine neue Organisation startet mit ausgeschalteter Bildgenerierung, und auch eine fehlende Datei bedeutet aus:

```yaml
enabled: false
```

Setze `enabled: true` für die automatische Auswahl, oder lege ein Modell fest, indem du beide Felder angibst:

```yaml
enabled: true
providerSlug: openai
modelId: gpt-image-2.5-flare
```

Eine unvollständige Festlegung oder ein unbekanntes Feld ist ungültig. Bei einer ungültigen oder nicht lesbaren Datei bleibt die Bildgenerierung aus, und die Seite Modelle nennt das Problem. Die automatische Auswahl versucht `google/gemini-2.5-flash-image`, `gpt-image-2.5-flare`, `gpt-image-1-mini` bis zur Abschaltung durch OpenAI am 1. Dezember 2026 und `black-forest-labs/flux.2-pro` in dieser Reihenfolge, jeweils über einen Standardzugang für OpenRouter oder OpenAI. Ist das festgelegte Modell nicht verfügbar, wechselt Tale nie zu einem anderen Modell. Eine Festlegung darf in der Datei bleiben, während `enabled` auf `false` steht.

Das Backend ruft das Bildmodell mit dem Zugang der Organisation auf; kein Schlüssel gelangt in die Sandbox. Bei OpenRouter sendet es `POST <baseUrl>/images` mit dem Seitenverhältnis `1:1`, `3:2` oder `2:3`, oder dem nächstliegenden, das das Modell zeichnet, an OpenRouters Image-API, fragt ein GPT-Bildmodell in der Qualität `medium` an und erfasst die Kosten, die die Antwort meldet. Bei jedem anderen Anbieter nutzt es die Bild-API von OpenAI: `POST <baseUrl>/images/generations`, oder `POST <baseUrl>/images/edits` als Multipart-Formular, wenn der Agent Referenzbilder mitgibt; ein GPT-Bildmodell fragt es dabei in der Qualität `medium` an. Die gemeldeten Tokens bewertet Tale dann mit den Preisen aus dem Katalogeintrag des Modells. Ist dieser Anbieter nicht OpenAI selbst, etwa ein KI-Gateway, und lehnt er die Anfrage mit HTTP 400, 401, 403, 404, 405, 415, 422 oder 501 ab, fragt Tale dasselbe Modell stattdessen über `POST <baseUrl>/chat/completions` an: mit `modalities: ["image"]`, bei einem Modell, dessen Katalogeintrag auch ein Chatmodell ist, mit `["image", "text"]`, mit dem Seitenverhältnis als Text im Prompt und mit Referenzbildern als `image_url`-Teilen. Das Bild liest Tale als `data:`-URL aus `message.images` oder `message.content` der Antwort; ein Bild hinter einem Link lädt es nie herunter. Bifrost reicht `message.images` der Bildmodelle von OpenRouter ab Version 2.4.0 weiter und verwirft sie in älteren Versionen. Tale erfasst die Kosten, die die Antwort unter `usage.cost` meldet, als Zahl oder als `total_cost` von Bifrost, und bewertet sonst die gemeldeten Tokens. Nennt die Modellliste keinen Preis und meldet die Antwort keine Kosten, bucht Tale das Bild mit 0, denn einen Preis rät es nicht. Hat Chat Completions ein Modell bedient, fragt Tale es für diese Organisation bis zu 24 Stunden lang zuerst dort an. Eine Anfrage, die an einem Limit oder einem Ausfall scheitert (429 oder ein anderer 5xx-Status als 501) oder deren Inhalt der Anbieter nach seinen Richtlinien ablehnt (`moderation_blocked`, `content_policy_violation`, `content_filter`), geht nicht an die andere API, ebenso wenig eine, die ohne verwendbares Bild beantwortet wurde: Die hat der Anbieter bereits berechnet. Die Bildmodelle von OpenRouter findet Tale unter `/models?output_modalities=image`; welche Seitenverhältnisse, Referenzbilder und Dateiformate jedes davon annimmt, liest es unter `/images/models`, und schlägt diese Liste fehl, behält es die zuletzt gelesenen Angaben. Modelle, die nur SVG liefern, lässt es weg. Einen Aufruf mit mehr Referenzbildern, als das Modell annimmt, oder den Aufruf eines Bearbeitungsmodells ohne Referenzbild lehnt es ab, bevor etwas berechnet wird. Der mitgelieferte OpenAI-Katalog enthält `gpt-image-2.5-flare`, `gpt-image-2.5-sunburst` und `gpt-image-2` sowie `gpt-image-1-mini`, bis OpenAI dieses Modell am 1. Dezember 2026 abschaltet.

Die Antwort eines eigenen OpenAI-kompatiblen Endpunkts auf `/models` weist ein Bildmodell mit `image` unter `architecture.output_modalities` oder `modalities.output` aus. Auch eine Zeile, die nur ID, Kontextfenster oder Preis des Modells nennt, wie es bei Gateways oft vorkommt, gilt als Bildmodell: wenn die mitgelieferten Kataloge von Tale das Modell als Bildmodell führen, etwa `openai/gpt-image-2.5-flare`, oder, bei einem Modell, das sie nicht führen, wenn der letzte Abschnitt seiner ID das Wort `image` oder `imagen` enthält, etwa `antigravity/gemini-3.1-flash-image`. Eine ID, bei der das Bild die Eingabe des Modells ist, etwa `image-to-video`, oder die zudem ein Wort enthält, das mit `embed` oder `caption` beginnt, etwa `amazon.titan-embed-image-v1`, zählt nicht. Ein solches Modell steht für die Bildgenerierung zur Wahl und nicht im Chat; Referenzbilder nimmt es nur an, wenn die Kataloge von Tale angeben, dass es Bilder liest. Tale speichert nur Rasterbilder (PNG, JPEG, WebP, GIF) und lehnt SVG-Ausgaben eines Modells ab; ein Referenzbild, das ein Agent mitgibt, muss eine PNG-, JPEG- oder WebP-Datei von höchstens 4 MB sein. Ein Katalogeintrag beweist nicht, dass der Endpunkt funktioniert: Schalte die Bildgenerierung ein, lege das Modell fest, lass einen Agenten ein Testbild erstellen und prüfe die Anfrage in den Logs des Endpunkts.

Ein Zug eines Agenten erstellt höchstens 16 Bilder und führt jeweils nur eine Generierung aus. Vor jedem Aufruf hält Tale 0,25 USD pro Bild gegen den Rahmen des Zugs und die Budgetgrenzen fest und bucht nach dem Aufruf die gemeldeten Kosten an ihrer Stelle. Der Schlüssel des Zugs gibt denselben Betrag von dem Rahmen ab, an den das Modell-Relay seine Modellaufrufe hält, sodass Modell und Bilder zusammen in einem Rahmen bleiben; lässt sich dieser Rahmen nicht senken, wird das Bild abgelehnt. Ein Zug über ein Anbieter-Abonnement hat keinen solchen Schlüssel; seine Bilder werden an dem Rahmen gemessen, den die Installation einem Zug standardmäßig gibt.

## Den Standard-Agenten konfigurieren {#configure-the-standard-agent}

Die Richtlinie der Organisation liegt unter `TALE_CONFIG_DIR/<org>/governance/standard-agent.yml`, mit dem Richtlinientyp `standard_agent`. Die [Seite Modelle](/de/platform/admin/governance/content-models#standard-agent) bearbeitet dieselben Einstellungen. Eine neue Organisation erhält den Standard-Agenten eingeschaltet, und eine fehlende Datei bedeutet ebenfalls eingeschaltet:

```yaml
enabled: true
```

Lege die Laufzeit, das Modell oder beides fest und ersetze die eingebauten Anweisungen:

```yaml
enabled: true
harness: claude-code
providerSlug: anthropic
modelId: claude-sonnet-5
instructions: |
  Schreibe im Stil unseres Hauses. Liefere jedes Dokument als Word-Datei.
```

`harness` nimmt den Slug einer Laufzeit, die ein Projektagent nutzen kann, etwa `claude-code` oder `codex`; eine andere lehnt die Seite Modelle ab. Lässt du es weg, arbeitet ein Lauf, den eine Person startet, mit den Werkzeugen des Chats und übergibt nur dann, wenn eine Aufgabe einen vollständigen Arbeitsbereich braucht, an die voreingestellte Laufzeit OpenCode, oder an die Laufzeit, an die ein Abo gebunden ist, sofern nur dieses Abo das Modell bereitstellt. Setzt du es, etwa `harness: claude-code`, um bei Claude Code zu bleiben, nutzt jeder Lauf von Anfang an diese Laufzeit. Ein festgelegtes Modell braucht `providerSlug` und `modelId`. Ungültig sind eine halbe Festlegung, ein unbekanntes Feld und Anweisungen mit mehr als 20.000 Zeichen. Eine ungültige oder unlesbare Datei hält jeden Standard-Agenten vom Start ab, und die Seite Modelle nennt das Problem; als eingeschaltet gilt sie nie. Ein nicht verfügbares Modell weicht nie auf ein anderes aus, ebenso wenig eines, das der Modellzugriff einer Person nicht erlaubt. Tale liest die Richtlinie bei jedem Start eines Laufs, eine Änderung gilt also ab dem nächsten Lauf. Mit `enabled: false` bleiben die schon eingerichteten Standard-Agenten in ihren Projekten, aber keiner von ihnen startet.

## Modellzugriff aus der Sandbox prüfen

Chats rufen einen Anbieter aus dem Backend auf, und ebenso das [Modell-Relay](/de/self-hosted/configuration/environment-reference#model-relay), über das Coding-Agenten in Sandbox-Sitzungen ihre Modelle aufrufen, an dem Endpunkt, den die Definition des Anbieters nennt. Ein erfolgreicher Chat belegt den Agentenpfad trotzdem nicht: Die Sitzung muss das Relay erreichen, und die Agent-Laufzeit muss mit dem Modell funktionieren. Der Endpunkt muss aus den Backend-Rollen auflösbar und erreichbar sein, und sie müssen seinem Zertifikat vertrauen. Auch ein Name wie `https://models.internal/v1` braucht die Freigabe privater Anbieter, wenn DNS ihn zu einer privaten Adresse auflöst. HTTP bleibt auf die vom Anbieterschema akzeptierten Hostformen begrenzt, etwa private IP-Adressen, `localhost` und `.local`.

Bevor das Relay einen Aufruf sendet, prüft es die URL des Anbieters und beim Verbinden jede Adresse, in die der Name des Anbieters aufgelöst wird: Eine Cloud-Metadaten-Adresse wird abgelehnt, und eine private, Loopback- oder Link-Local-Adresse erfordert `TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1`. Es verbindet sich nur mit den Adressen, die es geprüft hat. Die Egress-Sperre des Backends weist außerdem die privaten Adressbereiche ab, solange diese Variable nicht gesetzt ist, und Cloud-Metadaten- und Link-Local-Adressen immer. Anbieterdefinitionen und DNS müssen deshalb unter der Kontrolle vertrauenswürdiger Betreiber bleiben.

Erstelle die betroffenen Backend-Prozesse mit der aktualisierten Umgebung neu. Starte dann eine neue Sandbox-Sitzung mit dem vorgesehenen Anbieter und Modell sowie einer kompatiblen Agent-Laufzeit. Prüfe mit einer harmlosen Anfrage die vollständige Antwort und den passenden Eintrag im Inferenzserver-Protokoll. Funktioniert der Chat, aber der Agent erreicht sein Modell nicht, prüfe die Zeilen `[llm-relay]` des Modell-Relays im Log von `backend-api`. `SANDBOX_EGRESS_ALLOWLIST` steuert allgemeine Webzugriffe der Sandbox, nicht diese separate Modellverbindung.

Coding-Agenten richten sich außerdem nach dem Kontextfenster, das der Katalog für das Modell meldet: nach `context_length` oder `context_window` in der Modellliste deines Servers unter `/v1/models`, und nach 128.000 Token, wenn die Liste keines von beiden nennt. Ein Anbieter mit `catalog.source: none` meldet das Fenster, das [seine Definition](#describe-models-without-a-listing) für das Modell deklariert, sonst 128.000 Token. Sorge dafür, dass die Liste oder die Deklaration den Kontext nennt, den dein Server tatsächlich bereitstellt. Liegt dieses Fenster oder ein niedrigeres [Kontextlimit](/de/platform/admin/governance/policies-and-limits) der Person, die den Lauf gestartet hat, unter 200.000 Token, fasst eine verwaltete Claude-Code-Sitzung ihre Konversation zusammen, bevor der Prompt darüber hinauswächst. Ab 200.000 Token bemisst Claude Code das selbst: nach dem Fenster, das es für das Modell kennt, oder nach 200.000 Token für ein Modell, das es nicht kennt. Claude Code behandelt jeden Wert unter 100.000 Token wie 100.000. Ein Modell mit weniger Kontext kann also längere Prompts erhalten, als es aufnehmen kann. Setze Claude Code deshalb nur mit Modellen ein, die mindestens so viel Kontext bereitstellen. Eine verwaltete Pi-Sitzung übernimmt dieses Fenster oder das niedrigere Limit in jeder Größe und fasst ihre Konversation zusammen, bevor der Prompt darüber hinauswächst. Außerdem übernimmt sie das Ausgabelimit, das der Katalog für das Modell meldet, begrenzt auf ihr Fenster, und fordert in keiner Anfrage mehr Ausgabetokens an. Dieses Limit ist der Wert von `max_output_tokens`, `max_tokens` oder `top_provider.max_completion_tokens` in der Modellliste deines Servers unter `/v1/models`, sofern er unter dem Fenster des Modells liegt. Meldet der Katalog keines, wie bei jedem Anbieter mit `catalog.source: none`, fordert Pi pro Anfrage höchstens 16.384 Ausgabetokens an. Bilder, die eine verwaltete Pi-Sitzung liest, etwa eine Bilddatei oder den Screenshot eines Tools, schickt sie dem Modell nur, wenn der Katalog meldet, dass das Modell Bilder liest (`supportsVision`); ein reines Textmodell erhält an ihrer Stelle einen Hinweis. Ein Modell, dessen Katalogeintrag eine Steuerung für das Nachdenken nennt, bittet sie, auf Pis Stufe `high` nachzudenken, und auf eine langsame Antwort wartet sie so lange wie das [Modell-Relay](/de/self-hosted/configuration/environment-reference#model-relay). Eine verwaltete OpenCode-Sitzung übernimmt dasselbe Fenster oder das niedrigere Limit und fasst ihre Konversation zusammen, bevor der Prompt das Fenster abzüglich des Platzes überschreitet, den sie für eine Antwort freihält. Dieser Platz ist das Ausgabelimit, das der Katalog meldet, höchstens 32.000 Token, oder 32.000 Token, wenn der Katalog keines meldet; mehr Ausgabetokens fordert OpenCode in keiner Anfrage an. Ein Fenster, das nicht größer ist als dieser Platz, lässt OpenCode keinen Raum für die Konversation. Setze OpenCode deshalb mit Modellen ein, deren Katalogeintrag ihr Ausgabelimit meldet. Wie Pi schickt OpenCode dem Modell die Bilder, die es liest, nur, wenn der Katalog meldet, dass das Modell Bilder liest, bittet ein Modell, dessen Katalogeintrag eine Steuerung für das Nachdenken nennt, auf der Stufe `high` nachzudenken, und wartet auf eine langsame Antwort so lange wie das Modell-Relay. Ein Modell, das Tools nur annimmt, wenn es nicht nachdenken soll, etwa GPT-6 Sol über die Chat-Completions-API von OpenAI, wird nicht zum Nachdenken aufgefordert: Das Relay weist es bei jedem Aufruf mit Tools an, nicht nachzudenken, gleich welche Agent-Laufzeit den Aufruf stellt.

Auf einem Modell, das nicht Claude ist, lässt eine verwaltete Claude-Code-Sitzung außerdem die Zuordnungszeile weg, die Claude Code sonst an den Anfang jedes Systemprompts stellt. Diese Zeile ändert sich mit jeder Anfrage, und ein Server, der Prompt-Anfänge zwischenspeichert, müsste sonst bei jedem Schritt die ganze Konversation neu berechnen.

## Wo die Connectors liegen {#wo-die-connectoren-liegen}

Mitgelieferte Definitionen liegen unter `configs/platform/system/providers/<slug>/provider.yml`, ihre statischen Kataloge unter `configs/platform/system/models/<slug>/models.yml`. Anthropic verwendet beispielsweise `providers/anthropic/provider.yml` und `models/anthropic/models.yml`. Die Dateien gehören zum Image und ändern sich mit dessen Version.

<Warning>

Mitgelieferte Dateien sind schreibgeschützte Image-Eingaben und werden beim Upgrade ersetzt. Nutze für externe Anbieter die geprüfte Deployment-Deklaration `configuration` aus [CLI-Installation](/de/self-hosted/install/cli-install#plattform-konfigurieren). Sie erstellt mit dem nativen Schema einen organisationsgebundenen Connector unter `TALE_CONFIG_DIR/<org>/providers/`; Änderungen an Zugangsdaten und Richtlinien nutzen native APIs. Der Eintrag **Eigener Anbieter** unter **Zugangsdaten hinzufügen** in der App schreibt dieselbe organisationsgebundene Datei und bewahrt jede gespeicherte Version unter `.history/` auf.

</Warning>

## Was ein Connector deklariert

Eine Definition beschreibt Protokoll, Endpunkt, Katalog und erlaubte Authentifizierungsmethoden. Sie enthält keine Zugangsdaten einer Organisation. Diese beiden Ausschnitte zeigen das Format:

<CodeGroup>

```yaml anthropic.yml
name: anthropic
displayName: Anthropic
apiFormat: anthropic
baseUrl: https://api.anthropic.com
catalog:
  source: static
auth:
  - method: api-key
  - method: env
  - method: subscription-broker
    constraints:
      execution: sandbox
      harness: claude-code
```

```yaml openrouter.yml
name: openrouter
displayName: OpenRouter
apiFormat: openai
baseUrl: https://openrouter.ai/api/v1
catalog:
  source: openrouter-api
auth:
  - method: api-key
  - method: env
```

</CodeGroup>

| Feld | Bedeutung |
| --- | --- |
| `apiFormat` | Anfrageformat: `openai` oder `anthropic`. |
| `wireDialect: openai-modern` | Für Endpunkte im OpenAI-Format: verwendet `max_completion_tokens` und lässt eigene Temperaturwerte bei Reasoning-Modellen weg. Für Endpunkte mit klassischen Feldern bleibt es ungesetzt. |
| `baseUrl` | Fester Endpunkt für alle zugehörigen Zugangsdaten. |
| `endpointMode: per-credential` | Verwendet statt `baseUrl` einen Endpunkt je Zugangsdaten-Eintrag, etwa bei Azure OpenAI. |
| `catalog.source` | `static`, `openrouter-api`, `models-endpoint` oder `none`. Statische Einträge stammen aus dem oben beschriebenen Modellkatalog. |
| `catalog.models` | Nur mit `none`: Kontextfenster und Bildeingabe der Modelle, die die Freigabelisten der Zugangsdaten nennen; siehe [Modelle ohne Modellliste beschreiben](#describe-models-without-a-listing). |
| `embedding` | Ob der Anbieter Embeddings bedient: `supported`, wenn sein Katalog eine kuratierte Vektorbreite mitliefert; `unsupported`, wenn der Anbieter kein Embedding-Modell anbietet, sodass **Einstellungen > Datenresidenz > Embedding-Modell** ihn ablehnt; oder `unknown`, der Standard, wenn Admins Modell und Vektorbreite selbst eingeben. Deklariere `unsupported` nur, wenn die Dokumentation des Anbieters selbst das sagt. |
| `auth` und `constraints` | Erlaubte Zugangsmethoden und Ausführungsbedingungen, etwa eine bestimmte Agent-Laufzeit in der Sandbox. |

## Umgebungsvariable als Schlüsselquelle {#umgebungsvariable-als-schlusselquelle}

Bei der Authentifizierungsmethode **Umgebungsvariable** speichern die Zugangsdaten einen Variablennamen. Das Backend liest dessen Wert bei der Anfrage aus seiner Prozessumgebung. Übergib ihn über die Geheimnisverwaltung deiner Bereitstellung. Bei dieser Methode wird der API-Schlüssel nicht in der Anwendungsdatenbank gespeichert.

Zulässig sind nur Namen mit dem Präfix `TALE_PROVIDER_KEY_`. Der vollständige Name darf höchstens 40 Zeichen haben; im Suffix sind Buchstaben, Ziffern und Unterstriche erlaubt. Das Formular ergänzt das Präfix automatisch.

```bash
TALE_PROVIDER_KEY_OPENROUTER=sk-or-...
TALE_PROVIDER_KEY_OPENAI_PROD=sk-...
```

<Note>

Das reservierte Präfix verhindert, dass Zugangsdaten auf fremde Geheimnisse wie `SOPS_AGE_KEY` oder `BETTER_AUTH_SECRET` verweisen. Die Validierung lehnt ungültige Namen vor dem Speichern ab.

</Note>

Erstelle nach dem Hinzufügen oder Rotieren des Werts sowohl `backend-api` als auch `backend-worker` mit der aktualisierten Umgebung neu. Ein Compose-Neustart behält alte Werte. Leerraum am Anfang und Ende wird vor der Verwendung entfernt. Prüfe nach dem Ausrollen eine echte Anfrage.

## Einen Abo-Broker verbinden

Ein Abo-Broker liefert einen Pool von OAuth-Zugriffstokens. Tale wählt daraus für jeden Agentendurchlauf ein nutzbares Konto. Mitgeliefert sind die Anbindungen für Anthropic mit Claude Code und OpenAI ChatGPT mit Codex, jeweils für Aufgaben- und Automatisierungsagenten. Chats und andere direkte Modellaufrufe benötigen weiterhin API-Zugangsdaten. Ein OAuth-Token ist kein Anbieter-API-Schlüssel.

Verwende für jeden Anbieter einen eigenen Endpunkt. Das folgende Beispiel verwendet `/api/tokens/anthropic` und `/api/tokens/openai`; zur Anmeldung dient der API-Schlüssel des Brokers als Bearer-Token. Ein gemeinsamer Endpunkt, der mehrere Anbieter mischt, eignet sich nicht als Quelle für Zugangsdaten eines einzelnen Anbieters. Das Backend muss den Broker unter derselben Host-Richtlinie erreichen können, die oben für Anbieter-Endpunkte beschrieben ist.

Das folgende Beispiel zeigt das Broker-Dokument, das das [Formular für KI-Anbieter](/de/platform/admin/providers#einen-abo-broker-verbinden) erstellt. Es ist keine Anbieter-Definitionsdatei. Ersetze den Hostnamen durch deinen Broker und stelle dessen API-Schlüssel in beiden Backend-Prozessen als `TALE_TOKEN_SOURCE_BROKER` bereit. Die zugeordneten Feldnamen sind die des Brokers in diesem Beispiel; passe sie an die Antwort deines Brokers an.

```json
{
  "endpoint": "https://broker.example.com/api/tokens/anthropic",
  "httpMethod": "GET",
  "auth": {
    "method": "bearer",
    "secretEnv": "TALE_TOKEN_SOURCE_BROKER"
  },
  "responseMapping": {
    "tokensPath": "$.tokens",
    "tokenField": "access_token",
    "statusField": "status",
    "activeValue": "active",
    "expiresField": "expires_at"
  },
  "targetEnvVar": "CLAUDE_CODE_OAUTH_TOKEN",
  "selection": "round-robin"
}
```

Ändere für OpenAI das Ende des Endpunkts auf `/api/tokens/openai` und `targetEnvVar` auf `TALE_SUBSCRIPTION_TOKEN`. Jeder nutzbare OpenAI-Eintrag muss außerdem die `account_id` des Anbieters enthalten. Tale übergibt sie neben dem Token als `TALE_SUBSCRIPTION_ACCOUNT_ID` an die ChatGPT-Anbindung von Codex. Verwende dafür weder die `id` des Brokers noch `CODEX_ACCESS_TOKEN`. Beschränke die erlaubten Modelle der Zugangsdaten auf Modell-IDs, die das ChatGPT-Abonnement unterstützt. Der OpenAI-API-Katalog kann Modelle enthalten, die mit Abonnements nicht nutzbar sind.

Verwende für Anthropic OAuth die Variable `CLAUDE_CODE_OAUTH_TOKEN`. Das bisherige Ziel `ANTHROPIC_AUTH_TOKEN` bleibt bei ausdrücklicher Konfiguration unterstützt und nutzt die allgemeine Bearer-Authentifizierung von Claude Code. Tale entfernt konkurrierende Anbieter-Zugangsdaten aus der Umgebung, bevor es das ausgewählte Token übergibt. Eine Zielvariable, die die gewählte Laufzeit nicht unterstützt, wird abgelehnt.

### Kontoidentität und Kontingent

Neben den zugeordneten Token-, Status- und Ablauffeldern kann jeder Token-Eintrag die folgenden Standardfelder enthalten. Die Feldnamen sind festgelegt; eine zusätzliche Zuordnung ist nicht nötig.

| Feld | Zweck |
| --- | --- |
| `id` | Broker-Kontokennung |
| `provider` | Anbieterkennung |
| `account_id` | Anbieter-Kontokennung |
| `available` | Verfügbarkeit für neue Arbeit |
| `available_at` | Zeitpunkt, ab dem es wieder verfügbar ist |
| `hold` | Grund, aus dem ein nicht verfügbares Konto zurückgehalten wird |
| `usage` | Nutzungsstand |

Die `id` muss bei einem Tokenwechsel gleich bleiben, damit Tale das Konto bei Wiederholungsversuchen erkennt. Sie ist unabhängig von der `account_id` des Anbieters, die OpenAI benötigt. Nennt `provider` einen anderen Anbieter als den der Zugangsdaten, wird der Eintrag ausgeschlossen.

`available: false` schließt das Konto bis zum ISO-Zeitstempel in `available_at` aus. Ist kein Zeitpunkt bekannt, lasse das Feld weg oder verwende `null`. Das Konto bleibt dann ausgeschlossen, bis der Broker es wieder als verfügbar meldet. Status und Token-Ablauf werden separat geprüft. Ein Broker kann die Verfügbarkeit aus dem Nutzungsstand `usage` berechnen, mit `checked_at` und `windows`. Jedes Zeitfenster enthält Art, Auslastung und Erneuerungszeitpunkt.

Ältere Broker können die optionalen Metadaten weglassen. Ohne `id` verwendet Tale bei Wiederholungsversuchen einen Hash des Tokens. Nach einem Tokenwechsel lässt sich das Konto damit nicht wiedererkennen. Fehlen Kontingentdaten, bleibt das Konto auswählbar. Daraus folgt nicht, dass es noch freies Kontingent hat.

Die Verfügbarkeit bestimmt der Broker selbst, und Tale übernimmt, was er meldet: Ein Konto mit `available: false` bleibt bis `available_at` aus dem Pool, gleich aus welchem Grund. Ein Broker, der die Nutzung verfolgt, schließt ein Konto typischerweise aus, wenn ein aktueller Nutzungsstand ein globales Sitzungs- oder Wochenfenster mit 100 % Auslastung meldet und dessen Erneuerungszeitpunkt noch nicht erreicht ist, oder wenn der Anbieter ausdrücklich eine erreichte Grenze meldet (`usage.limited: true`), auch wenn der angezeigte Auslastungswert niedriger ist oder fehlt. Modellspezifische Grenzen sollten nicht das ganze Konto sperren. Unbekannte oder veraltete Werte lassen das Konto auswählbar, und zwischen den Aktualisierungen kann der Anbieter weiterhin eine Anfrage ablehnen. Ein Broker kann ein Konto außerdem bis zur geplanten Token-Erneuerung (`refresh_at`) als nicht verfügbar melden, wenn diese nahe ist und ein anderes Konto die Arbeit übernehmen kann. Ein solches Konto trägt `hold: "refresh"`, ein ausgeschöpftes Kontingent dagegen `hold: "quota"`. Ob ein anderes Konto die Arbeit übernehmen kann, entscheidet der Broker, ohne Tales eigene Regeln zu kennen: die unten beschriebene Wartezeit nach HTTP 429 und die `account_id`, die OpenAI verlangt. Bleibt deshalb kein verfügbares Konto übrig, nimmt Tale unter den wegen ihrer Erneuerung zurückgehaltenen Konten dasjenige, dessen Erneuerung am weitesten entfernt ist, statt die Arbeit abzulehnen. Ein Durchlauf beginnt also nur dann mit einem Token, das kurz darauf widerrufen wird, wenn der Pool nichts Besseres hat; ein Pool mit nur einem Konto wird auf diese Weise nie zurückgehalten. Sendet ein Broker kein Feld `hold`, bleiben alle nicht verfügbaren Konten ausgeschlossen.

### Auswahl und Fehlerbehebung

`random` ist im Formular vorausgewählt; `first` folgt der Reihenfolge des Brokers. `round-robin` wählt das nutzbare Konto, dessen letzte Auswahl am längsten zurückliegt, und speichert den Verlauf je Organisation und Zugangsdaten-Eintrag. Gleichzeitige Anfragen verschiedener Backend-Prozesse aktualisieren ihn atomar. Eine andere Antwortreihenfolge und Backend-Neustarts setzen ihn nicht zurück. Damit der Verlauf eines Kontos auch nach einem Tokenwechsel erhalten bleibt, braucht es eine stabile `id`. Diese Verfahren verteilen Kontoauswahlen, nicht den Tokenverbrauch oder die Kapazität laufender Agenten. Bestehende Zugangsdaten behalten ihre gespeicherte Strategie.

Antwortet ein Konto mit HTTP 429, schließt Tale es für diese Organisation und diese Zugangsdaten 60 Sekunden lang von neuen Auswahlen aus. Bei Wiederholungsversuchen werden Konten bevorzugt, die während der aktuellen Fehlerfolge des Durchlaufs noch nicht versucht wurden. Wurden alle ansonsten nutzbaren Konten versucht, darf ein Konto erneut gewählt werden. Kontingentsperren und die Wartezeit gelten weiterhin. Befinden sich alle Konten in der Wartezeit, wird eine automatische Wiederholung einer Aufgabe oder Automatisierung sofort eingereiht, startet aber erst, sobald das erste Konto wieder verfügbar ist. Dieses Warten verbraucht keinen automatischen Wiederholungsversuch, wenn der abgelehnte Durchlauf selbst einen Fehler mit HTTP 429 wiederholte.

Ein HTTP 401 während eines Durchlaufs mit Broker-Token kann bedeuten, dass das Token während der Arbeit erneuert wurde. Tale fragt die Zugangsdaten erneut beim Broker ab und setzt die Konversation fort, sofern ihre Kennung und die Sandbox-Sitzung noch vorhanden sind. Andernfalls beginnt ein neuer Durchgang. Die ersten beiden solchen Unterbrechungen in Folge verbrauchen keinen automatischen Wiederholungsversuch und schließen das Konto nicht aus, damit ein Ersatz-Token desselben Kontos genutzt werden kann. Die dritte zählt wie jeder andere Fehler. Diese Grenze greift auch, wenn der 401 durch eine ungültige Autorisierung statt durch einen Tokenwechsel entsteht. Nach mindestens fünfzehn Minuten Arbeit beginnt die Zählung von vorn.

Ohne andere Vorgabe beträgt das Zeitlimit einer Pool-Anfrage 10 Sekunden, die maximale Antwortgröße 262.144 Bytes. Ein zugeordnetes Ablaufdatum muss weiter in der Zukunft liegen als der Sicherheitsabstand `expirySkewMs`, standardmäßig fünf Minuten. Behalte die Status- und Ablaufzuordnung bei, damit inaktive oder bald ablaufende Tokens übersprungen werden. Ein Broker, der Tokens selbst erneuert, kann ein Feld `refresh_at` bereitstellen: den Zeitpunkt, zu dem seine Erneuerung ein Token beendet, früher als das `expires_at` des Anbieters. Ordnest du `refresh_at` als Ablauffeld zu und erhöhst `expirySkewMs` (höchstens 3.600.000 ms), wird diese Regel streng: Dann beginnt kein Durchlauf mit einem Token, das kürzer als der Sicherheitsabstand gilt. Solange aber alle Konten ihrer Erneuerung so nahe sind, nimmt der Pool keine neue Arbeit an, und ein Pool mit nur einem Konto tut das vor jeder Erneuerung. Ablaufwerte dürfen ISO-Zeitstempel oder Unix-Zeitstempel in Sekunden oder Millisekunden sein.

Die Mindestrestlaufzeit schützt den Start eines Durchlaufs, nicht seine gesamte Dauer. Lange Aufgaben- oder Automatisierungsdurchläufe können ein Token überdauern und die oben beschriebene, begrenzte Wiederholung benötigen. Eine erneute Broker-Anfrage garantiert keine funktionierenden Zugangsdaten.

Ist kein Konto nutzbar, prüfe Broker-Anmeldung, Kontostatus, Token-Ablauf und geplante Token-Erneuerungen, Kontingent-Erneuerungen und die Feldzuordnung. Erneuere gegebenenfalls die Kontoautorisierung oder warte, bis das Kontingent frei oder das Token erneuert ist. Prüfe anschließend eine abgeschlossene Aufgaben- oder Automatisierungsantwort mit dem vorgesehenen Anbieter und der passenden Laufzeit. Eine erfolgreiche Broker-Anfrage allein prüft die Verbindung zum Anbieter nicht.

## Broker-Geheimnisse aus der Umgebung

Zugangsdaten vom Typ **Abo-Broker** können das Broker-Geheimnis aus der Bereitstellungsumgebung lesen. Verwende im Feld **Secret aus Umgebungsvariable** das eigene Präfix `TALE_TOKEN_SOURCE_` und lasse **Broker-Secret** leer. Andere Namen werden abgelehnt. Gibst du beides an, hat das gespeicherte Broker-Geheimnis Vorrang. Erstelle die verwendenden Prozesse nach der Rotation eines Umgebungswerts neu.

Wenn die neue Broker-Konfiguration weiterhin eine Authentifizierung nutzt und du beide Geheimnisfelder leer lässt, bleibt das bisher gespeicherte Geheimnis erhalten. Ein Umgebungsverweis ohne neues Broker-Geheimnis stellt auf die Umgebungsquelle um. Wählst du bei der Broker-Authentifizierung **Keine**, wird das gespeicherte Geheimnis aus der ersetzenden Konfiguration entfernt.

## Organisationseinstellungen bei der Organisation verwalten

Namen von Zugangsdaten, erlaubte Modelle, Standards und Aktivierungszustand bleiben Organisationsdaten. Normalerweise verwaltest du sie unter [KI-Anbieter](/de/platform/admin/providers). Eine verwaltete Konfigurationsversion kann nach Prüfung von Organisation und Betreiber genaue umgebungsgebundene Zugangsdaten über native APIs anlegen. Sie installiert keinen Inferenzserver und belegt kein Modellverhalten. Prüfe nach der Bereitstellung den lokalen Endpunkt wie oben beschrieben.
