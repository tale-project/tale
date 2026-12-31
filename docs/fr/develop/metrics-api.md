---
title: Lire les métriques par l’API
description: Obtiens l’utilisation, le coût, les chats, les exécutions et les chiffres des projets en données brutes, pour les jours de ton choix, limités à une équipe, un projet, une source ou un fournisseur d’IA, et télécharge le rapport PDF.
---

L’API REST renvoie en données brutes ce que montre [Paramètres > Métriques](/fr/platform/admin/governance/metrics). Sers-t’en pour remplir une feuille de calcul, refacturer des services ou alimenter ton propre tableau de bord. Pour les mêmes jours et les mêmes filtres, les chiffres sont ceux des pages.

Il te faut la clé API d’un propriétaire ou d’un admin, ou une clé de l’organisation ou d’une équipe qui agit comme admin. Les métriques d’un seul projet sont lisibles avec toute clé qui peut lire ce projet. Définis `TALE_URL`, `TALE_API_KEY` et `TALE_ORG_SLUG` comme dans [Une première requête](/fr/develop/api-reference#une-premiere-requete).

## Obtenir l’utilisation d’une équipe pour un mois

Lis l’identifiant de l’équipe avec `GET /api/v1/teams`, place-le dans `TEAM_ID`, puis demande son utilisation par fournisseur d’IA et par modèle :

```bash
curl --fail-with-body --compressed --get "$TALE_URL/api/v1/metrics/usage" \
  --header "Authorization: Bearer $TALE_API_KEY" \
  --header "X-Organization-Slug: $TALE_ORG_SLUG" \
  --data-urlencode "from=2026-11-01" \
  --data-urlencode "to=2026-11-30" \
  --data-urlencode "team=$TEAM_ID" \
  --data-urlencode "groupBy=provider,model"
```

La réponse donne les jours, le total et une ligne par fournisseur et par modèle. Cet extrait laisse de côté deux des trois lignes :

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

Les coûts sont en cents de dollar US, avec des fractions. `costCents` est ce que le travail a coûté à ton organisation, et `listCostCents` ce que coûtent les mêmes tokens aux prix d’OpenRouter ; [Lire les coûts avec les tokens](/fr/platform/admin/governance/usage-analytics#lire-les-couts-avec-les-tokens) explique la différence. `inputTokens` comprend les tokens venus du cache, et `unpricedTokens` compte ceux que `listCostCents` laisse de côté parce qu’OpenRouter n’a pas de prix pour eux.

## Choisir les jours et le filtre

`from` et `to` sont des jours UTC entiers, tous deux compris. Une période couvre 366 jours au plus. Sans aucun des deux, tu obtiens les 30 derniers jours ; l’un sans l’autre est refusé. Si `to` est dans le futur, la réponse s’arrête à aujourd’hui, et son `range` indique les jours qu’elle couvre.

Chaque filtre prend une ou plusieurs valeurs, séparées par des virgules. Plusieurs valeurs d’un même filtre s’additionnent, et des filtres différents se limitent entre eux :

| Paramètre | Valeur |
| --- | --- |
| `team`, `project`, `person` | Des identifiants. Lis ceux des équipes avec `GET /api/v1/teams` et ceux des projets avec `GET /api/v1/projects`. |
| `source` | La partie de Tale qui a demandé l’IA : `chat`, `agent`, `automation`, `api`, `knowledge`, `voice` ou `inbox`. |
| `runtime` | L’environnement d’agent, comme `claude-code` ou `codex`. |
| `provider`, `model` | Le slug du fournisseur, comme `anthropic`, et l’identifiant du modèle tel que le fournisseur le nomme. |
| `agent` | `assistant` pour l’assistant de chat propre à Tale, l’identifiant d’un agent de projet ou le nom d’une automatisation. |
| `billing` | `metered` pour ce que tu paies à l’usage, `subscription` pour le travail sur un forfait ou avec la connexion propre à un appareil. |

Un paramètre mal écrit est refusé : tu n’obtiens donc jamais par erreur des chiffres non filtrés.

## Répartir l’utilisation

`groupBy` indique ce que représentent les lignes : jusqu’à cinq valeurs parmi `day`, `week`, `month`, `team`, `project`, `person`, `source`, `runtime`, `provider`, `model`, `agent` et `billing`, dont une seule des trois unités de temps. Sans `groupBy`, tu obtiens une ligne par jour. Un identifiant est accompagné du nom que les gens connaissent, comme `teamName` à côté de `team`.

Une page contient 100 lignes, ou jusqu’à 1 000 avec `limit`. Tant que `isDone` vaut `false`, renvoie `continueCursor` comme `cursor` et laisse tous les autres paramètres inchangés. `total` couvre toujours toute la période, quelle que soit la page. Utilise-le au lieu d’additionner des lignes par équipe ou par projet : une requête compte pour chaque équipe dont sa personne faisait partie, et la somme de ces lignes peut donc être plus élevée.

Cette commande utilise `jq` pour écrire l’utilisation de toutes les équipes en novembre dans un fichier CSV, avec le coût en dollars US :

```bash
curl --fail-with-body --compressed --get "$TALE_URL/api/v1/metrics/usage" \
  --header "Authorization: Bearer $TALE_API_KEY" \
  --header "X-Organization-Slug: $TALE_ORG_SLUG" \
  --data-urlencode "from=2026-11-01" \
  --data-urlencode "to=2026-11-30" \
  --data-urlencode "groupBy=team" \
  | jq -r '["team", "tokens", "cost_usd"], (.page[] | [.teamName // "Sans équipe", .tokens, .costCents / 100]) | @csv' \
  > utilisation-par-equipe.csv
```

## Lire les chats, les exécutions et les projets

| Requête | Ce qu’elle renvoie | Filtres |
| --- | --- | --- |
| `GET /api/v1/metrics/usage` | Les tokens, les requêtes et le coût, en lignes. | Tous |
| `GET /api/v1/metrics/chats` | Les réponses, les échecs, les évaluations, les événements des garde-fous et les comparaisons de modèles. | `team`, `project`, `person`, `provider`, `model`, `agent` |
| `GET /api/v1/metrics/runs` | L’issue et la durée des exécutions d’agents et d’automatisations. | Les mêmes, et `runtime` |
| `GET /api/v1/metrics/projects` | L’avancement et l’utilisation de l’IA de chaque projet. | `project` |
| `GET /api/v1/projects/{id}/metrics` | Un projet, jour par jour. | Aucun |

Toutes ces réponses sauf la première contiennent `summary` pour les jours demandés, `previous` pour autant de jours juste avant, et une `series` quotidienne. Pour les exécutions, `agents` et `automations` ont chacun les leurs ; `automations` vaut `null` si tu filtres par quelque chose que ses exécutions n’ont pas, comme un fournisseur. Une requête refuse un filtre qu’elle ne connaît pas. Tous les champs figurent dans le schéma OpenAPI de ton instance, sous `/docs`.

## Télécharger le rapport PDF

`GET /api/v1/metrics/report` renvoie le rapport que **Télécharger le PDF** enregistre dans l’application :

```bash
curl --fail-with-body --get "$TALE_URL/api/v1/metrics/report" \
  --header "Authorization: Bearer $TALE_API_KEY" \
  --header "X-Organization-Slug: $TALE_ORG_SLUG" \
  --data-urlencode "from=2026-11-01" \
  --data-urlencode "to=2026-11-30" \
  --data-urlencode "team=$TEAM_ID" \
  --data-urlencode "locale=fr" \
  --output metriques-novembre.pdf
```

Il accepte les jours et tous les filtres. `sections` choisit les parties, parmi `usage`, `chats`, `runs` et `projects` ; sans ce paramètre, le rapport les contient toutes, sauf celles que le filtre ne peut pas limiter. `locale` est la langue du rapport : `en`, `de`, `de-CH` ou `fr`, l’anglais par défaut. Un détenteur de clé peut obtenir dix rapports par minute, ceux téléchargés dans l’application compris.

## Corriger un refus

| Réponse | Que faire |
| --- | --- |
| `400 INVALID_QUERY` | Corrige le paramètre que nomme `data.issues`. |
| `403 ROLE_FORBIDDEN` | Utilise une clé qui agit comme propriétaire ou admin, ou lis plutôt les métriques d’un seul projet. |
| `403 API_KEY_SCOPE_FORBIDDEN` | La clé appartient à un projet. Elle lit `GET /api/v1/projects/{id}/metrics` de son propre projet. |
| `404 PROJECT_NOT_FOUND` | Le projet n’existe pas, ou la clé ne peut pas le voir. |
| `429 RATE_LIMITED` | Attends aussi longtemps que l’indique `Retry-After`. [Gérer les limites de requêtes](/fr/develop/rate-limits) explique les budgets. |
