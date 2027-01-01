---
title: KI-Anbieter
description: Verbinde Anbieter-Zugangsdaten, stelle Modelle bereit und prüfe fehlende Auswahlmöglichkeiten.
---

Verbinde einen KI-Anbieter, bevor Tale Chats oder Agenten ausführen soll. Unter **Einstellungen > KI-Anbieter** verwalten Inhaber, Admins und Entwickler die Zugangsdaten ihrer Organisation. Der Anbieter bestimmt Verbindung und unterstützte Anmeldung; ein Zugangsdaten-Eintrag stellt den Zugriff deiner Organisation darauf bereit.

<Frame caption="Jede Zeile steht für einen Zugangsdaten-Eintrag. Standard kennzeichnet den Eintrag für Aufrufe ohne ausdrückliche Auswahl.">

![Die Seite für KI-Anbieter zeigt einen Zugangsdaten-Eintrag mit Anbieter, Authentifizierungsmethode und Standard-Kennzeichnung.](/images/get-started/settings-providers.webp)

</Frame>

## Die ersten Zugangsdaten hinzufügen

1. Wähle **Zugangsdaten hinzufügen** und den Anbieter. Bereits konfigurierte Anbieter stehen zuerst. Du kannst sie erneut wählen, um weitere Zugangsdaten anzulegen.
2. Wähle eine **Authentifizierungsmethode**, falls der Anbieter mehrere unterstützt.
3. Prüfe das Feld **Name**. Es enthält bereits den Namen des Anbieters. Heißen andere Zugangsdaten dieses Anbieters schon so, hängt Tale eine Zahl an: `OpenRouter`, dann `OpenRouter 2`. Mit einem Namen, der den Zweck erkennen lässt, etwa `Produktionsschlüssel` oder `Finanzteam`, hältst du mehrere Zugangsdaten desselben Anbieters auseinander. Fülle die Pflichtfelder der Methode aus.
4. Prüfe die Liste **Erlaubte Modelle**. Hat der Anbieter einen Katalog, erlaubt eine leere Liste dessen Modelle. Ohne Katalog sind ausdrückliche Modell-IDs erforderlich.
5. Wähle **Hinzufügen**. Prüfe den neuen Eintrag und setze ihn als Standard für den Anbieter, wenn gewöhnliche Anfragen ihn verwenden sollen.

Teste Zugangsdaten vom Typ **API-Schlüssel** oder **Umgebungsvariable** mit einer kurzen Chatnachricht an das gewünschte Modell. Das Modell muss über aktive Zugangsdaten erreichbar und durch die Modellzugriffsregeln der Organisation erlaubt sein. Abonnement-Zugangsdaten prüfst du wie unten beschrieben mit einem Aufgaben- oder Automatisierungsagenten. Gespeicherte Zugangsdaten allein belegen noch keinen funktionierenden Aufruf.

## Die Anmeldemethode wählen

| Methode | Benötigte Angaben | Einsatz |
| --- | --- | --- |
| **API-Schlüssel** | Der geheime Schlüssel des Anbieters | Gewöhnlicher, nutzungsabhängig abgerechneter API-Zugriff. Der gespeicherte Wert ist verschlüsselt und später nur maskiert sichtbar. |
| **Umgebungsvariable** | Der Name einer Bereitstellungsvariable | Ein Betreiber verwaltet das Geheimnis außerhalb der Oberfläche. Der Name muss mit `TALE_PROVIDER_KEY_` beginnen. |
| **Abo-Schlüssel** | Ein unterstütztes Abonnement-Geheimnis des Anbieters | Ausführung über die unterstützte Agent-Laufzeit des Anbieters in Aufgaben und Automatisierungen, nie im Chat. |
| **Abo-Broker** | Broker-Endpunkt und Konfiguration seiner Token-Antwort | Die Bereitstellung bezieht nutzbare Abonnement-Tokens von einem Broker, für die Agent-Laufzeit des Anbieters in Aufgaben und Automatisierungen, nie im Chat. |
| **Anmeldung auf einem Sandbox-Gerät** | Nichts. Die Claude-Code-Anmeldung bleibt auf einem verbundenen Sandbox-Gerät | Läufe nutzen die eigene Anmeldung des Geräts in Aufgaben und Automatisierungen, nie im Chat. |

Es erscheinen nur Methoden, die der ausgewählte Anbieter unterstützt. Ein Variablenverweis legt die Variable nicht an. Der Betreiber muss sie gemäß der [Anbieterkonfiguration](/de/self-hosted/configuration/providers) bereitstellen.

## Abos in Aufgaben nutzen, nicht im Chat

Zugangsdaten vom Typ **Abo-Schlüssel** oder **Abo-Broker** funktionieren nur in der Agent-Laufzeit, an die sie gebunden sind: Claude Code für ein Anthropic-Abonnement und für die Coding-Pläne von Moonshot und Z.ai, Codex für ein ChatGPT-Abonnement, Gemini CLI für Gemini und Hermes für Nous Portal. Die Anbieter erlauben Abo-Tokens nicht in anderen Anwendungen, und Anthropic weist sie bei jedem Client außer Claude Code ab. Der Chat ruft die API des Anbieters direkt aus Tale auf und kann deshalb keine Abo-Zugangsdaten verwenden.

Tale führt ein Abo deshalb in Aufgaben und Automatisierungen aus, wo seine Laufzeit in einer Sandbox arbeitet. Der Chat bietet nur Modelle an, die Zugangsdaten vom Typ **API-Schlüssel** oder **Umgebungsvariable** bereitstellen. Die App weist an drei Stellen darauf hin: Das Formular zum Hinzufügen zeigt **Nur für Aufgaben und Automatisierungen**, sobald du eine Abo-Methode wählst, jede Abo-Zeile in der Tabelle der Zugangsdaten trägt denselben Hinweis, und die Modellliste im Chat nennt die Abos, die sie auslässt.

Diese Läufe kosten pro Aufruf nichts. Tale zählt ihre Tokens trotzdem, und die [Nutzungsmetriken](/de/platform/admin/governance/usage-analytics#kosten-zusammen-mit-tokens-lesen) zeigen, was sie zu OpenRouter-Preisen gekostet hätten.

Um mit einem Modell zu chatten, das du über ein Abo erreichst, füge für denselben Anbieter Zugangsdaten per API-Schlüssel oder Umgebungsvariable hinzu oder verbinde einen Anbieter wie OpenRouter, der das Modell bereitstellt.

## Anmeldung auf einem Sandbox-Gerät

**Anmeldung auf einem Sandbox-Gerät** führt Anthropic-Modelle mit der Claude-Code-Anmeldung aus, die ein verbundenes Sandbox-Gerät hält. Tale speichert für diese Methode kein Geheimnis, und das Token verlässt das Gerät nie. Wie ein Abo dient sie nur Aufgaben und Automatisierungen, nie dem Chat.

So fügst du die Anmeldung einem Gerät hinzu:

1. Führe auf dem Gerät `claude setup-token` aus und folge der Anmeldung, die sich öffnet. Claude gibt ein langlebiges OAuth-Token aus.
2. Führe auf dem Gerät `tale sandbox login claude-code` aus und füge das Token ein. Auf einem isolierten Raw-Gerät, das du [mit `sudo` verbunden hast](/de/platform/admin/sandbox-devices#raw-devices), führst du den Befehl ebenfalls mit `sudo` aus, damit das Token im eigenen Konto des Geräts gespeichert wird.
3. Lege unter **Einstellungen > KI-Anbieter** einen **Anthropic**-Zugang mit der Methode **Anmeldung auf einem Sandbox-Gerät** an und speichere ihn. Der Zugang nennt kein Token, du musst also nichts weiter eingeben.

Läufe warten auf ein verbundenes Gerät, das eine Anmeldung hält. Erreicht die Anmeldung eines Geräts ihr Nutzungslimit, wechselt der Lauf auf ein anderes verbundenes Gerät mit einer solchen Anmeldung. Sind die Anmeldungen aller Geräte am Limit, warten die Läufe, bis die früheste zurückgesetzt wird. Die Geräte stehen auf der [Seite der verbundenen Geräte](/de/platform/admin/sandbox-devices).

## Ein Claude-OAuth-Token einfügen

Um ein Anthropic-Abonnement ohne Broker zu nutzen, wähle **Abo-Schlüssel** und füge ein Claude-OAuth-Token ein, etwa eines aus `claude setup-token`. Tale übergibt das Token in Aufgaben und Automatisierungen als `CLAUDE_CODE_OAUTH_TOKEN` an Claude Code.

Tale erneuert ein eingefügtes Token nicht. Läuft es ab oder wechselst du zu einem anderen Claude-Konto, füge über die Ersetzen-Aktion der Zeile ein neues ein und starte die Aufgabe danach erneut. [Zugangsdaten rotieren oder stilllegen](#zugangsdaten-rotieren-oder-stilllegen) beschreibt diese Aktion.

## Einen OpenAI-ChatGPT-Abonnement-Token einfügen

Wähle **Abo-Schlüssel**, füge den Zugriffstoken ein und trage die **ChatGPT-Konto-ID** aus dem Anspruch `chatgpt_account_id` ein. Codex verwendet beide Werte. Beschränke die Modelle auf dein ChatGPT-Abo; die Zugangsdaten funktionieren nur in Aufgaben und Automatisierungen.

Läuft der Zugriffstoken ab, füge über die Ersetzen-Aktion der Zeile einen neuen ein. Lass die **ChatGPT-Konto-ID** leer, um die gespeicherte zu behalten, oder trage die ID des anderen Kontos ein, wenn der neue Token zu einem anderen ChatGPT-Konto gehört.

## Einen Abo-Broker verbinden

Abo-Broker unterstützen Anthropic-Abonnements über Claude Code und OpenAI-ChatGPT-Abonnements über Codex. Diese Zugangsdaten dienen Agenten für Aufgaben und Automatisierungen. Chats benötigen Zugangsdaten für den direkten API-Zugriff, aus den [oben genannten Gründen](#abos-in-aufgaben-nutzen-nicht-im-chat).

| Anbieter und Laufzeit | Zielvariable |
| --- | --- |
| Anthropic · Claude Code | `CLAUDE_CODE_OAUTH_TOKEN` |
| OpenAI · Codex | `TALE_SUBSCRIPTION_TOKEN` |

Wähle beim Hinzufügen der Zugangsdaten **Abo-Broker** und lass dir Endpunkt und Anmeldeangaben vom Betreiber geben. Der Endpunkt muss ausschließlich Tokens des gewählten Anbieters liefern. Bei deinem Broker ist das zum Beispiel `/api/tokens/anthropic` oder `/api/tokens/openai`.

Trage unter **Pfad zum Token-Array** den Wert `$.tokens` ein, unter **Token-Feld** den Wert `access_token` und unter **Ziel-Umgebungsvariable** den Wert aus der Tabelle. Verwende unter **Erweitert** das **Status-Feld** `status`, den **Wert für aktiv** `active` und das **Ablauf-Feld** `expires_at`, und lass **Sicherheitsabstand zum Ablauf (ms)** beim Standardwert. Ein Broker kann ein Konto, dessen Token bald erneuert wird, selbst zurückhalten (`hold: "refresh"`), solange ein anderes Konto die Arbeit übernehmen kann; Tale nutzt es trotzdem, wenn kein anderes verfügbares Konto den Durchlauf übernehmen kann, etwa während die anderen nach Erreichen eines Rate-Limits pausieren. Bei deinem Broker können die Pfade abweichen. OpenAI-Pools müssen zusätzlich für jedes nutzbare Token die `account_id` des Anbieters liefern. Die brokerinterne `id` ist eine separate Kontokennung.

Begrenze bei OpenAI **Erlaubte Modelle** auf Modell-IDs, die dein ChatGPT-Abonnement unterstützt. Der OpenAI-API-Katalog kann Modelle enthalten, die dieses Abonnement nicht nutzen kann.

Um ein GPT-6-Modell über das ChatGPT-Abonnement zu nutzen, speicherst du zuerst die OpenAI-Broker-Zugangsdaten. Wähle dann bei einem [Projektagenten](/de/platform/projects/project-agents) unter **Agent-Laufzeit** den Eintrag **Codex**. Suche unter **Modell** nach der Modell-ID, etwa `gpt-6.1-sol`, und wähle den Eintrag mit **OpenAI · Abo**. [Die GPT-6-Modelle nutzen](#die-gpt-6-modelle-nutzen) erklärt, wo jedes Modell sonst läuft.

Mit **Token-Auswahl** bestimmst du, wie neue Agentendurchläufe verteilt werden:

- **Zufällig** ist vorausgewählt. Bei jeder Auswahl haben alle nutzbaren Konten die gleiche Wahrscheinlichkeit.
- **Erstes nutzbares** nimmt immer das erste nutzbare Konto in der Reihenfolge des Brokers. Damit legst du eine bevorzugte Reihenfolge fest; die Arbeit wird dadurch nicht verteilt.
- **Round-Robin** wählt das nutzbare Konto, dessen letzte Auswahl am längsten zurückliegt. Alle Backend-Prozesse teilen sich den Auswahlverlauf für diese Organisation und diese Zugangsdaten, auch bei gleichzeitigen Anfragen. Eine andere Antwortreihenfolge und Backend-Neustarts erhalten diesen Verlauf. Stabile Kontokennungen des Brokers erhalten ihn auch bei Tokenwechseln. So werden Auswahlen verteilt, nicht zwingend der Tokenverbrauch oder die Anzahl laufender Agenten.

Speichere die Zugangsdaten und starte eine kurze Aufgabe oder Automatisierung mit dem passenden Anbieter und der passenden Agent-Laufzeit. Prüfe, ob der Agent eine Antwort abschließt. Ist kein Konto nutzbar, sollte der Betreiber Autorisierung, Token-Ablauf und geplante Token-Erneuerungen sowie das gemeldete Kontingent prüfen. Die [Broker-Konfigurationsreferenz](/de/self-hosted/configuration/providers#einen-abo-broker-verbinden) erklärt optionale Kontometadaten, Standardwerte und Abhilfe.

## Die GPT-6-Modelle nutzen

Der OpenAI-Katalog enthält GPT-6 Astra (`gpt-6-astra`), GPT-6 Sol (`gpt-6-sol`), GPT-6 Luna (`gpt-6-luna`) und GPT-6.1 Sol (`gpt-6.1-sol`).

- Der **Chat** bietet alle vier über OpenAI-Zugangsdaten vom Typ **API-Schlüssel** oder **Umgebungsvariable** an, auch in der automatischen Modellauswahl. Astra und GPT-6.1 Sol rufen Tools nur über die Responses-API von OpenAI auf, deshalb spricht Tale sie über diese API an. GPT-6 Sol und Luna nehmen die Tools des Chats nur mit ausgeschaltetem Reasoning an, deshalb bietet die Auswahl für sie keine Stufen für **Denkaufwand** an.
- **Projektagenten und Automatisierungen** führen Astra und GPT-6.1 Sol nur auf **Codex** aus, der Laufzeit, die die Responses-API spricht, mit Zugangsdaten per API-Schlüssel, Umgebungsvariable oder ChatGPT-Abo. Für andere Laufzeiten bietet die Modellauswahl sie nicht an.

## Azure oder einen eigenen Endpunkt einrichten

Azure OpenAI benötigt eine **Endpoint-URL**, gewöhnlich `https://<resource>.openai.azure.com/openai/v1`. Jeder Zugangsdaten-Eintrag gehört zu dieser Ressource. Azure verwendet die dort konfigurierten Bereitstellungsnamen als Modell-IDs. Trage diese Namen in die Liste **Erlaubte Modelle** ein. Ohne Katalog stellt eine leere Liste keine Modelle bereit.

Verwende dokumentierte Endpunkte und Modellkennungen des Anbieters. Ein Anzeigename auf einer Produktseite muss nicht der von der API akzeptierten Kennung entsprechen.

## Einen eigenen Anbieter definieren

Eine Organisation kann einen Endpunkt anbinden, den der mitgelieferte Katalog nicht kennt: einen eigenen Modellserver wie vLLM oder Ollama oder ein internes Gateway, das die OpenAI- oder Anthropic-API spricht. Wähle **Zugangsdaten hinzufügen** und dann **Eigener Anbieter**, den Eintrag unterhalb des Katalogs:

1. Gib einen **Anbietername** ein. Er benennt den Anbieter und diese Zugangsdaten; die Kennung des Anbieters wird daraus abgeleitet.
2. Wähle das **API-Format**, das der Endpunkt spricht, und trage seine **Basis-URL** ein, also die API-Wurzel, an die die Plattform ihre Pfade anhängt. Ein öffentlicher Host braucht `https`. Bei einem Gateway wie Bifrost oder LiteLLM endet die API-Wurzel meist auf `/v1` (`https://gateway.example.com/v1`); die Adresse seines Dashboards ist eine Webseite, nicht die API.
3. Behalte unter **Modelle** die Option **Vom Endpunkt ermitteln**, damit die `/models`-Liste des Servers mit diesem Schlüssel gelesen wird, oder wähle **Modell-IDs eingeben** und trage die genauen IDs unter **Erlaubte Modelle** ein, wenn der Endpunkt seine Modelle nicht auflisten kann.
4. Trage den **API-Schlüssel** (oder die Umgebungsvariable) ein und wähle **Hinzufügen**.

Noch vor dem Hinzufügen liest **Modelle abrufen** die `/models`-Liste des Endpunkts mit dem eingegebenen API-Schlüssel, ohne etwas zu speichern, und bietet die gelisteten Modelle unter **Erlaubte Modelle** an. Ein Gateway, das seine Modelle nur für einen Schlüssel auflistet, etwa Bifrost mit virtuellen Schlüsseln, antwortet hier mit den Modellen, die dieser Schlüssel nutzen darf. Wird die Abfrage abgelehnt, sagt der Dialog, ob ein Schlüssel gesendet wurde: ohne Schlüssel braucht der Endpunkt einen, mit Schlüssel hat er diesen abgelehnt. Sobald Basis-URL und Schlüssel eingegeben sind, lädt die Liste von selbst, wenn du aufhörst zu tippen, einmal je Adresse und Schlüssel; **Modelle abrufen** liest sie erneut. Beim Hinzufügen des Anbieters laden seine Modelle mit dem neuen Schlüssel, sodass die Zeile und die Modellauswahlen sie ohne **Modelle prüfen** anbieten.

Die Zeile der Zugangsdaten zeigt den Anbieter jetzt mit der Kennzeichnung **Eigener**, und der Anbieter erscheint mit derselben Kennzeichnung im Katalog von **Zugangsdaten hinzufügen**; wählst du ihn dort, legst du weitere Zugangsdaten für ihn an. Eine private oder Loopback-Adresse braucht zusätzlich die Freigabe privater Hosts in der Bereitstellung; die setzt ein Betreiber, das Speichern der Zugangsdaten allein gibt sie nicht frei. Lass den Betreiber Erreichbarkeit und Netzwerkrichtlinie vorbereiten und folge dann [Einen lokalen Modellserver verbinden](/de/tutorials/admin/connect-local-provider). Sollen Coding-Agenten den Anbieter nutzen, prüfe zusätzlich eine Agentensitzung: Deren Modellverkehr läuft über ein eigenes Gateway, das ebenfalls Netzwerkzugriff und Zertifikatsvertrauen braucht.

Ein Gateway listet die Modelle der Anbieter, die es weiterleitet, oft ohne anzugeben, was jedes davon kann. Für ein solches Modell übernimmt Tale, was der eigene Modellkatalog darüber weiß: ob es Bilder liest, Tools nutzt und einen einstellbaren Denkaufwand hat. Auch sein Kontextfenster und seine längste Antwort stammen von dort, wenn die Liste sie nicht nennt. Bei Modell-IDs, die du selbst eingegeben hast, übernimmt Tale aus seinem Katalog nur diese beiden Größen. Ein Kontextfenster, das niemand angibt, nimmt Tale mit 128.000 Token an. Ein Modell, das Tale nicht kennt, wird mit Tools und ohne Bildeingabe angeboten: Es erfährt, dass ein Bild angehängt ist, sieht es aber nicht. Ein Modell, dessen Name sagt, dass es Bilder erstellt, etwa `gemini-3.1-flash-image`, gilt auch dann als Bildmodell, wenn Tale es nicht kennt. Ein Embedding-, Sprach- oder Bildmodell, das Tale erkennt, erscheint nicht im Chat. Ein Embedding-Modell steht stattdessen für die Wissenssuche unter **Einstellungen > Datenresidenz > Embedding-Modell** zur Wahl, ein Bildmodell für die [Bildgenerierung](/de/platform/admin/governance/content-models#let-agents-generate-images) unter **Einstellungen > Richtlinien > Modelle**. Aus der Modellliste eines Gateways liest Tale keine Vektorbreite. Wählst du dort ein Embedding-Modell, füllt Tale die Breite deshalb nur aus, wenn der eigene Katalog sie für dieses Modell nennt, etwa 1536 für `openrouter/qwen/qwen3-embedding-8b`.

Für ein OpenAI-Modell, dessen Tools OpenAI mit Reasoning nur über die eigene Responses-API bereitstellt, etwa GPT-5.6 Luna, nutzt der Chat die Responses-API des Gateways (`/responses` unter der Basis-URL). Ein Gateway, das die Antwort eines solchen Modells in Chat Completions zurückübersetzt, kann die Eingabe eines Tool-Aufrufs verlieren; ein Schritt wie das Lesen einer Webseite scheitert dann, weil die Adresse fehlt. Hat das Gateway keine Responses-API oder lässt es den Schlüssel nicht darauf zu, nutzt der Chat stattdessen Chat Completions. Kommt ein Tool-Aufruf eines anderen Modells auf dem Gateway ohne seine Eingabe an, schickt der Chat die weiteren Anfragen an dieses Modell über die Responses-API.

Ein Gateway kann sich auch weigern, über seine Bild-API Bilder für ein Modell zu erstellen, das es nur über den Chat erreicht; Bifrost tut das bei den Bildmodellen, die es an OpenRouter weiterleitet. Tale bittet dasselbe Modell dann über Chat Completions um das Bild, ebenso wenn die Bild-API ganz ohne Bild antwortet; berechnet der Anbieter beide Antworten, werden beide gebucht. Hat Chat Completions das Modell bedient, fragt Tale bis zu einen Tag lang zuerst dort an. Bifrost reicht ein solches Bild ab Version 2.4.0 weiter; ein älteres Bifrost verwirft es, und die Bildanfrage scheitert mit dem Hinweis, dass das Modell ohne Bild geantwortet hat. **Automatisch** wählt nie das Bildmodell eines Gateways; um eines zu nutzen, wähle es unter Bildgenerierung aus.

Im Menü der Zeile liest **Modelle prüfen** die Modellliste des Endpunkts erneut mit dem Schlüssel dieser Zugangsdaten, ob sie Standard oder aktiviert sind oder nicht; unter **Zugangsdaten bearbeiten** tut **Modelle abrufen** dasselbe vor dem Speichern, **Zugangsdaten bearbeiten** ändert neben dem Namen auch Basis-URL, API-Format und Modellquelle, und **Löschen** entfernt die Zugangsdaten. Beim Bearbeiten ändert **Speichern** Anbieter und Zugangsdaten gemeinsam: Ein bereits vergebener Name oder ein veralteter Stand wird abgelehnt, bevor sich eines davon ändert. Hat jemand den Anbieter oder diese Zugangsdaten gespeichert, nachdem du den Dialog geöffnet hast, wird dein Speichern abgelehnt, statt die andere Änderung zu überschreiben; öffne den Dialog erneut, um den aktuellen Stand zu laden. Mit den letzten Zugangsdaten eines Anbieters verschwindet auch der Anbieter selbst; der Dialog sagt das vorher. Jede gespeicherte Version der Definition bleibt im Konfigurationsverlauf der Organisation erhalten. Was das Formular nicht abdeckt, etwa ein Endpunkt für Coding-Agenten, wird in der Definitionsdatei gesetzt, die der [Leitfaden zur Anbieterkonfiguration](/de/self-hosted/configuration/providers) beschreibt.

Bricht die Verbindung beim **Speichern** ab, kann das Ergebnis unklar sein. Lade die Seite neu und prüfe Anbieter und Zugangsdaten, bevor du es erneut versuchst. Ein Verbindungsfehler bedeutet nicht, dass die Änderungen zurückgenommen wurden.

## Standard und Modellzugriff festlegen

Wähle **Zum Standard machen** im Zeilenmenü. Pro Anbieter gibt es einen Standard. Die Auswahl eines anderen Eintrags verschiebt die Kennzeichnung. Deaktivierte Zugangsdaten können kein Standard sein. Ohne Standard muss ein Aufrufer den gewünschten Eintrag ausdrücklich benennen.

Die Liste **Erlaubte Modelle** eines Eintrags begrenzt nur diese Zugangsdaten. Unter [Modelle](/de/platform/admin/governance/content-models) legst du anbieterübergreifend Standardmodelle und Zugriffsregeln für Personen, Teams und Rollen fest. Beide Einschränkungen gelten. Eine erweiterte Liste umgeht die andere nicht.

**Agent-Laufzeiten** unter der Tabelle ist schreibgeschützt. Dort siehst du verfügbare Modelle und Abonnements je Laufzeit. Um diese Konfiguration zu ändern, bearbeitest du die Zugangsdaten darüber. Eine Laufzeit ist als **Zuletzt fehlerhaft** markiert, wenn in den letzten 30 Minuten mindestens die Hälfte ihrer Läufe fehlgeschlagen ist, ab drei Läufen. Kann Tale das nicht prüfen, weist ein Hinweis über der Liste darauf hin, mit **Erneut versuchen**.

## Fehlende oder nicht funktionierende Modelle prüfen

- Fehlt ein Anbieterstandard, wähle die vorgesehenen aktiven Zugangsdaten und setze sie als Standard.
- Konnte der Katalog nicht geladen werden, nutze **Kataloge aktualisieren** und prüfe das Ergebnis für den Anbieter. Live-Kataloge werden zwischengespeichert; mitgelieferte Kataloge ändern sich mit der Plattform, außer ihren Preisen, die Tale [einmal täglich von OpenRouter liest](/de/platform/admin/governance/usage-analytics#openrouter-prices).
- Steht auf der Seite **Die Anbieter konnten nicht geladen werden.** oder zeigt die Zugangsdaten-Tabelle statt ihrer Zeilen einen Fehler, konnte Tale sie nicht lesen; gelöscht wurde nichts. Wähle **Erneut versuchen**. Solange die Anbieter nicht lesbar sind, zeigt **Zugangsdaten hinzufügen** denselben Hinweis statt des Katalogs.
- Zeigt die Zeile eines eigenen Anbieters **Modellkatalog nicht verfügbar**, weil die Basis-URL mit einer Webseite geantwortet hat oder keine Modell-Liste bietet, ist die Basis-URL nicht die API-Wurzel. Korrigiere sie mit **Zugangsdaten bearbeiten**; bei den meisten Gateways endet sie auf `/v1`.
- Meldet die Zeile oder das Ergebnis von **Kataloge aktualisieren**, dass der Endpunkt nicht erreichbar war, einen API-Schlüssel braucht, den API-Schlüssel abgelehnt oder mit einem Serverfehler geantwortet hat, folgen in Klammern die Angaben des Servers, etwa der HTTP-Status, ob die Abfrage einen Schlüssel gesendet hat, oder der Verbindungsfehler. Prüfe, ob der Endpunkt läuft und ob diese Bereitstellung ihn erreicht; braucht der Endpunkt einen Schlüssel und wurde keiner gesendet, hinterlege für den Anbieter Standard-Zugangsdaten mit seinem Schlüssel; hat er den Schlüssel abgelehnt, ersetze den Schlüssel der Standard-Zugangsdaten des Anbieters; oder aktualisiere nach einem Serverfehler später erneut. Jeder andere Fehler meldet nur, dass die Modell-Liste des Endpunkts nicht verfügbar ist; das Backend-Protokoll nennt die Ursache in einer Zeile, die mit `[catalog]` beginnt.
- Steht in der Zeile, dass du die mit Tale gelieferte oder die zuletzt geladene Liste siehst, konnte die aktuelle Liste des Anbieters nicht geladen werden. Die angezeigten Modelle bleiben verfügbar, neuere können aber fehlen. Behebe die Ursache, die in der Zeile steht, und wähle dann **Kataloge aktualisieren**.
- Fehlt ein Modell, prüfe die Allowlist und die Modellzugriffsregeln der Organisation. Ohne Katalog müssen die Modell-IDs exakt stimmen.
- Wird eine Anfrage abgelehnt, prüfe Aktivierung, Anbieterzugriff, Endpunkt und Kontingent beim Anbieter, bevor du Modellregeln änderst.

## Zugangsdaten rotieren oder stilllegen

Nutze die Ersetzen-Aktion im Zeilenmenü, um ein Geheimnis zu rotieren und Namen sowie Verweise zu behalten. **Deaktivieren** pausiert den Eintrag, ohne seine Konfiguration zu entfernen; **Aktivieren** schaltet ihn wieder frei. Prüfe den Ersatz mit dem vorgesehenen Modell.

<Warning>

Das Löschen eines Eintrags entzieht abhängigen Aufrufern den Zugriff. Stelle sie vorher um. Wenn du den Standard löschst, wähle einen neuen, damit Aufrufe ohne ausdrückliche Auswahl weiterhin Zugangsdaten finden. Zugangsdaten, die das Embedding-Modell der Wissenssuche verwendet — die unter **Einstellungen > Datenresidenz > Embedding-Modell** gewählten oder der letzte aktive Standard dieses Anbieters — lassen sich nicht löschen: Der Löschdialog nennt die Abhängigkeit, und Tale lehnt das Löschen ab. Wähle zuerst andere Zugangsdaten für das Embedding-Modell.

Löschst du die letzten aktiven Zugangsdaten eines Anbieters, werden auch seine Modelle nicht mehr angeboten. Nennen Einstellungen sie noch — Standardmodelle, Modellzugriff, das Modell für Bilder, das Modell für Audiotranskription, die Bildgenerierung, der Standard-Agent oder Projekt-Agenten —, listet der Löschdialog sie auf. Das Löschen geht trotzdem durch und lässt diese Einstellungen unverändert; wähle danach andere Modelle für sie (siehe [Modelle](/de/platform/admin/governance/content-models)).

</Warning>
