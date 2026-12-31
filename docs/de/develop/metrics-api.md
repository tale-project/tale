---
title: Metriken über die API lesen
description: Hol dir Nutzung, Kosten, Chats, Läufe und Projektzahlen als reine Daten für beliebige Tage, eingegrenzt nach Team, Projekt, Quelle oder KI-Anbieter, und lade den PDF-Bericht herunter.
---

Die REST-API liefert das, was [Einstellungen > Metriken](/de/platform/admin/governance/metrics) zeigt, als reine Daten. Damit füllst du eine Tabelle, rechnest mit Abteilungen ab oder versorgst ein eigenes Dashboard. Für dieselben Tage und Filter bekommst du dieselben Zahlen wie auf den Seiten.

Du brauchst den API-Schlüssel eines Inhabers oder Admins oder einen Schlüssel der Organisation oder eines Teams, der als Admin handelt. Die Metriken eines einzelnen Projekts liest jeder Schlüssel, der das Projekt lesen darf. Setze `TALE_URL`, `TALE_API_KEY` und `TALE_ORG_SLUG` wie unter [Eine erste Anfrage](/de/develop/api-reference#eine-erste-anfrage).

## Die Nutzung eines Teams für einen Monat abrufen

Lies die ID des Teams aus `GET /api/v1/teams`, setze sie in `TEAM_ID` und frage dann seine Nutzung nach KI-Anbieter und Modell ab:

```bash
curl --fail-with-body --compressed --get "$TALE_URL/api/v1/metrics/usage" \
  --header "Authorization: Bearer $TALE_API_KEY" \
  --header "X-Organization-Slug: $TALE_ORG_SLUG" \
  --data-urlencode "from=2026-11-01" \
  --data-urlencode "to=2026-11-30" \
  --data-urlencode "team=$TEAM_ID" \
  --data-urlencode "groupBy=provider,model"
```

Die Antwort nennt die Tage, die Gesamtzahl und eine Zeile pro Anbieter und Modell. In diesem Ausschnitt fehlen zwei der drei Zeilen:

```json
{
  "range": { "from": "2026-11-01", "to": "2026-11-30" },
  "groupBy": ["provider", "model"],
  "total": {
    "requests": 295,
    "inputTokens": 2106974,
    "cachedInputTokens": 1011346,
    "cacheWriteTokens": 0,
    "outputTokens": 224744,
    "reasoningTokens": 0,
    "tokens": 2331718,
    "costCents": 848.98188,
    "listCostCents": 848.98188,
    "unpricedTokens": 0,
    "estimatedTokens": 0
  },
  "page": [
    {
      "provider": "anthropic",
      "providerName": "Anthropic",
      "model": "claude-sonnet-5-5",
      "requests": 124,
      "inputTokens": 842789,
      "cachedInputTokens": 280928,
      "cacheWriteTokens": 0,
      "outputTokens": 126418,
      "reasoningTokens": 0,
      "tokens": 969207,
      "costCents": 241.59948,
      "listCostCents": 241.59948,
      "unpricedTokens": 0,
      "estimatedTokens": 0
    }
  ],
  "isDone": true,
  "continueCursor": ""
}
```

Kosten sind in US-Cent angegeben, mit Bruchteilen. `costCents` ist, was die Arbeit deine Organisation gekostet hat, `listCostCents`, was dieselben Tokens zu den Preisen von OpenRouter kosten; [Kosten zusammen mit Tokens lesen](/de/platform/admin/governance/usage-analytics#kosten-zusammen-mit-tokens-lesen) erklärt den Unterschied. `inputTokens` enthält die Tokens aus dem Cache, und `unpricedTokens` zählt die, die in `listCostCents` fehlen, weil OpenRouter keinen Preis für sie hat.

## Die Tage und den Filter wählen

`from` und `to` sind ganze UTC-Tage, beide zählen mit. Ein Zeitraum umfasst höchstens 366 Tage. Ohne beide Angaben bekommst du die letzten 30 Tage; eine ohne die andere wird abgelehnt. Liegt `to` in der Zukunft, endet die Antwort heute, und ihr `range` nennt die Tage, die sie umfasst.

Jeder Filter nimmt einen Wert oder mehrere, durch Kommas getrennt. Mehrere Werte eines Filters kommen zusammen, verschiedene Filter grenzen einander ein:

| Parameter | Wert |
| --- | --- |
| `team`, `project`, `person` | IDs. Die der Teams liest du aus `GET /api/v1/teams`, die der Projekte aus `GET /api/v1/projects`. |
| `source` | Der Teil von Tale, der die KI gebraucht hat: `chat`, `agent`, `automation`, `api`, `knowledge`, `voice` oder `inbox`. |
| `runtime` | Die Agent-Laufzeit, etwa `claude-code` oder `codex`. |
| `provider`, `model` | Der Slug des Anbieters, etwa `anthropic`, und die Modell-ID, wie der Anbieter sie nennt. |
| `agent` | `assistant` für Tales eigenen Chat-Assistenten, die ID eines Projektagenten oder der Name einer Automatisierung. |
| `billing` | `metered` für das, was du nach Verbrauch bezahlst, `subscription` für Arbeit über einen Tarif oder die eigene Anmeldung eines Geräts. |

Ein falsch geschriebener Parameter wird abgelehnt. So bekommst du nie aus Versehen ungefilterte Zahlen.

## Die Nutzung aufschlüsseln

`groupBy` legt fest, wofür die Zeilen stehen: bis zu fünf von `day`, `week`, `month`, `team`, `project`, `person`, `source`, `runtime`, `provider`, `model`, `agent` und `billing`, darunter höchstens eine der drei Zeitangaben. Ohne `groupBy` bekommst du eine Zeile pro Tag. Neben einer ID steht der Name, unter dem Menschen sie kennen, etwa `teamName` neben `team`.

Eine Seite umfasst 100 Zeilen, mit `limit` bis zu 1.000. Solange `isDone` den Wert `false` hat, schicke `continueCursor` als `cursor` zurück und lass alle anderen Parameter unverändert. `total` umfasst immer den ganzen Zeitraum, egal auf welcher Seite. Nimm diesen Wert, statt Zeilen nach Team oder Projekt zusammenzuzählen: Eine Anfrage zählt für jedes Team, in dem ihre Person war, deshalb können diese Zeilen zusammen mehr ergeben.

Dieser Befehl schreibt mit `jq` die Nutzung aller Teams im November in eine CSV-Datei, mit den Kosten in US-Dollar:

```bash
curl --fail-with-body --compressed --get "$TALE_URL/api/v1/metrics/usage" \
  --header "Authorization: Bearer $TALE_API_KEY" \
  --header "X-Organization-Slug: $TALE_ORG_SLUG" \
  --data-urlencode "from=2026-11-01" \
  --data-urlencode "to=2026-11-30" \
  --data-urlencode "groupBy=team" \
  | jq -r '["team", "tokens", "cost_usd"], (.page[] | [.teamName // "Kein Team", .tokens, .costCents / 100]) | @csv' \
  > nutzung-pro-team.csv
```

## Chats, Läufe und Projekte lesen

| Anfrage | Was sie liefert | Filter |
| --- | --- | --- |
| `GET /api/v1/metrics/usage` | Tokens, Anfragen und Kosten in Zeilen. | Alle |
| `GET /api/v1/metrics/chats` | Antworten, Fehlschläge, Bewertungen, Guardrail-Ereignisse und Modellvergleiche. | `team`, `project`, `person`, `provider`, `model`, `agent` |
| `GET /api/v1/metrics/runs` | Wie die Läufe von Agenten und Automatisierungen ausgegangen sind und wie lange sie gedauert haben. | Dieselben und `runtime` |
| `GET /api/v1/metrics/projects` | Den Fortschritt und die KI-Nutzung jedes Projekts. | `project` |
| `GET /api/v1/projects/{id}/metrics` | Ein Projekt, Tag für Tag. | Keine |

Außer der ersten enthält jede Antwort `summary` für die gewählten Tage, `previous` für ebenso viele Tage davor und eine tägliche `series`. Bei den Läufen haben `agents` und `automations` jeweils ihre eigenen drei; `automations` ist `null`, wenn du nach etwas filterst, das deren Läufe nicht haben, etwa nach einem Anbieter. Einen Filter, den eine Anfrage nicht kennt, lehnt sie ab. Alle Felder stehen im OpenAPI-Schema deiner Instanz unter `/docs`.

## Den PDF-Bericht herunterladen

`GET /api/v1/metrics/report` liefert den Bericht, den **PDF herunterladen** in der App speichert:

```bash
curl --fail-with-body --get "$TALE_URL/api/v1/metrics/report" \
  --header "Authorization: Bearer $TALE_API_KEY" \
  --header "X-Organization-Slug: $TALE_ORG_SLUG" \
  --data-urlencode "from=2026-11-01" \
  --data-urlencode "to=2026-11-30" \
  --data-urlencode "team=$TEAM_ID" \
  --data-urlencode "locale=de" \
  --output metriken-november.pdf
```

Er nimmt die Tage und jeden Filter an. `sections` wählt die Teile, beliebige von `usage`, `chats`, `runs` und `projects`; ohne diese Angabe hat der Bericht alle und lässt die weg, die der Filter nicht eingrenzen kann. `locale` ist die Sprache des Berichts: `en`, `de`, `de-CH` oder `fr`, sonst Englisch. Pro Schlüsselinhaber sind zehn Berichte pro Minute möglich, die in der App heruntergeladenen eingeschlossen.

## Eine Ablehnung beheben

| Antwort | Was du tun kannst |
| --- | --- |
| `400 INVALID_QUERY` | Korrigiere den Parameter, den `data.issues` nennt. |
| `403 ROLE_FORBIDDEN` | Nimm einen Schlüssel, der als Inhaber oder Admin handelt, oder lies stattdessen die Metriken eines einzelnen Projekts. |
| `403 API_KEY_SCOPE_FORBIDDEN` | Der Schlüssel gehört einem Projekt. Er liest `GET /api/v1/projects/{id}/metrics` seines eigenen Projekts. |
| `404 PROJECT_NOT_FOUND` | Das Projekt gibt es nicht, oder der Schlüssel darf es nicht sehen. |
| `429 RATE_LIMITED` | Warte so lange, wie `Retry-After` angibt. [Anfragelimits berücksichtigen](/de/develop/rate-limits) erklärt die Budgets. |
