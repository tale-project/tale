---
title: Administration
description: Configure les accès, les services IA, la sécurité et les paramètres de ton organisation.
---

Les paramètres de l’organisation servent à donner accès à Tale, à connecter les services utiles et à définir les règles de traitement du travail et des données. Commence par la tâche dont tu as besoin : tous les paramètres ne sont pas nécessaires pour que ton équipe puisse démarrer.

<Video src="/videos/fr/tutorials/ep9-governance/ep9-governance.fr.mp4" poster="/videos/fr/tutorials/ep9-governance/ep9-governance.fr.webp" captions="/videos/fr/tutorials/ep9-governance/ep9-governance.fr.vtt" lang="fr" title="Épisode 9 — Gouvernance, coûts & confiance" caption="Épisode 9 — Gouvernance, coûts & confiance (2:48)">

</Video>

## Préparer une organisation

1. [Ajoute les membres et choisis leurs rôles](/fr/platform/admin/members-and-roles), en fonction du travail de chacun.
2. [Crée des équipes](/fr/platform/admin/teams) lorsque plusieurs personnes ont besoin des mêmes accès aux projets ou aux conversations.
3. [Connecte un fournisseur IA](/fr/platform/admin/providers) pour rendre des modèles disponibles dans les chats et les agents.
4. [Ajoute les identifiants des connectors](/fr/platform/admin/connectors) utilisés par tes workflows.

Les propriétaires et les admins gèrent les paramètres de l’organisation. Les développeurs ont accès aux paramètres techniques des intégrations, mais ne peuvent ni gérer les membres ni ouvrir toute la partie gouvernance. Les paramètres personnels du compte restent distincts.

## Trouver le bon réglage

| Tu veux… | Ouvre… |
| --- | --- |
| Choisir les modèles par défaut ou limiter les modèles proposés | [Modèles](/fr/platform/admin/governance/content-models) |
| Limiter l’utilisation, les fichiers ou la conservation | [Politiques et limites](/fr/platform/admin/governance/policies-and-limits) |
| Filtrer les messages et définir les instructions de l’organisation | [Garde-fous](/fr/platform/admin/governance/guardrails) |
| Examiner des actions ou des dépenses | [Journaux d’audit](/fr/platform/admin/governance/audit-logs) ou [métriques d’utilisation](/fr/platform/admin/governance/usage-analytics) |
| Repérer les réponses de chat, les exécutions d’agents ou d’automatisations qui échouent | [Métriques des chats](/fr/platform/admin/governance/chat-metrics) ou [exécutions et projets](/fr/platform/admin/governance/operations-metrics) |
| Rendre compte de l’utilisation, du coût et des résultats d’un mois ou d’une autre période | [Métriques](/fr/platform/admin/governance/metrics) |
| Récupérer des données conservées ou empêcher leur suppression | [Corbeille](/fr/platform/admin/governance/trash) ou [conservation légale](/fr/platform/admin/governance/legal-hold) |
| Traiter une demande d’effacement | [Demandes des personnes concernées](/fr/platform/admin/governance/data-subject-requests) |
| Renommer l’organisation, définir la langue par défaut de ses agents ou la supprimer | [Paramètres de l’organisation](/fr/platform/admin/organization) |

## Connexion, intégrations et apparence

Configure [le SSO d’entreprise](/fr/platform/admin/enterprise-sso) pour ton fournisseur d’identité et [l’authentification à double facteur](/fr/platform/admin/two-factor-authentication) pour protéger les comptes. Les [clés API](/fr/platform/admin/api-keys) permettent à un logiciel d’appeler Tale ; un agent de code peut aussi se connecter lui-même, et [Agents connectés](/fr/platform/admin/connected-agents) montre ces connexions. Un agent de code connecté de l’une ou l’autre façon peut modifier lui-même bon nombre de ces paramètres, dans les limites du rôle de la personne à qui appartient la clé ou qui l’a connecté ; [Paramètres par MCP](/fr/develop/mcp-settings) indique lesquels.

La page [Personnalisation visuelle](/fr/platform/admin/branding) sert à modifier le logo et les couleurs. [Sandboxes](/fr/platform/admin/sandboxes) présente la capacité d’exécution et les limites par type de tâche ; avec les [appareils de sandbox](/fr/platform/admin/sandbox-devices), les sandboxes de ton organisation tournent sur tes propres machines. Pour les accès d’un agent de projet à ces ressources, consulte [Agents côté administration](/fr/platform/admin/agents).

Après une mise à jour, [les nouveautés](/fr/platform/admin/changelog) t’aident à repérer les changements qui concernent ton équipe.
