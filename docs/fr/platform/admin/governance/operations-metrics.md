---
title: Exécutions et projets
description: Vois si les agents et les automatisations mènent leurs exécutions à terme, et ce que chaque projet a terminé, en combien de temps et avec combien d’IA.
---

**Paramètres > Métriques** consacre deux pages au travail qui se fait sans chat : **Exécutions** montre comment se sont terminées les exécutions des agents et des automatisations, et **Projets** comment avancent les tâches de tes projets. Les deux sont réservées aux admins et aux propriétaires. [Métriques](/fr/platform/admin/governance/metrics) explique la période, le filtre et le rapport PDF, qui fonctionnent de la même façon sur toutes les pages de métriques.

<Frame caption="Paramètres > Métriques > Exécutions : les exécutions des agents et des automatisations avec leur taux de réussite et leur durée, les exécutions par jour et les chiffres de chaque agent.">

![La page Exécutions sur les 30 derniers jours. Une rangée de cartes montre les exécutions des agents avec leur taux de réussite, les délais dépassés et la durée habituelle, une seconde rangée la même chose pour les automatisations. Le graphique répartit les exécutions de chaque jour selon leur issue, et le tableau en dessous liste les agents.](/images/platform/metrics-runs.webp)

</Frame>

## Suivre les exécutions d’agents {#suivre-les-tours-de-harness}

Une exécution d’agent est une étape de travail qu’un environnement d’agent, comme Claude Code ou Codex, accomplit dans la sandbox : un [agent de projet](/fr/platform/projects/project-agents) qui travaille sur une tâche, ou une étape d’agent dans une automatisation. Elle compte le jour où elle a commencé, une fois terminée. Une exécution qui attend une réponse ou une place dans la sandbox ne compte pas encore.

| Indicateur | Ce qu’il mesure |
| --- | --- |
| **Exécutions** | Les exécutions terminées, et combien d’entre elles Tale a reprises après une interruption. |
| **Taux de réussite** | La part des exécutions qui ont réussi. Celles que quelqu’un a arrêtées ne comptent pas. |
| **Délai dépassé** | Les exécutions qui se sont terminées parce que leur délai était atteint, et combien quelqu’un a arrêtées. |
| **Durée habituelle** | La moitié des exécutions a été plus rapide. La ligne en dessous donne le temps dans lequel 95 % se sont terminées. |

Sous **Derrière les chiffres**, **Agents** montre quel agent échoue, et **Environnements d'agent** si les exécutions d’un environnement dépassent leur délai plus souvent que celles d’un autre. Sélectionne une ligne pour y limiter la page. [Choisir un environnement d’agent](/fr/platform/agents/harnesses) explique comment chacun fonctionne, et [Gérer la capacité des sandboxes](/fr/platform/admin/sandboxes) où leur capacité se règle.

## Suivre les exécutions d’automatisation

La seconde rangée de cartes compte les exécutions réelles de tes automatisations. Les exécutions de test apparaissent dans l’onglet **Exécutions** de chaque automatisation, mais pas ici. Celles qui ne sont pas terminées comptent sous **Exécutions**, mais pas dans le **Taux de réussite**.

Passe le graphique à **Automatisations** pour voir les jours où des exécutions ont échoué. Dans le tableau **Automatisations**, trie par **Échouées**, ouvre une automatisation depuis sa ligne, puis trouve le nœud qui a échoué dans son onglet **Exécutions** ; [Examiner les exécutions et corriger les échecs](/fr/platform/automations/execution-logs) te guide.

L’exécution d’une automatisation n’a elle-même ni environnement d’agent, ni fournisseur d’IA, ni modèle. Si tu filtres par l’un d’eux, les chiffres des automatisations disparaissent. Pour voir ce qu’une automatisation a utilisé chez un fournisseur, limite la page [Utilisation](/fr/platform/admin/governance/usage-analytics) aux deux.

## Examiner l’avancement d’un projet

**Projets** liste chaque projet avec les tâches terminées, le temps qu’elles ont pris et l’IA utilisée. Sélectionne un projet pour voir ses propres chiffres ; **Tous les projets** te ramène à la liste.

<Frame caption="Un projet sous Paramètres > Métriques > Projets : ses tâches, les interventions humaines, ce qu’il a utilisé d’IA et les tâches créées et terminées.">

![Les chiffres d’un projet sur les 30 derniers jours. Huit cartes montrent les tâches terminées et créées, le temps de cycle moyen, les exécutions d’agents, les interventions humaines, les tokens, le coût et le coût aux prix d’OpenRouter. Le graphique en dessous montre les tâches créées et terminées chaque jour.](/images/platform/metrics-project.webp)

</Frame>

| Indicateur | Ce qu’il mesure |
| --- | --- |
| **Tâches terminées** | Les tâches passées à **Terminé** pendant la période, et combien d’entre elles sont assignées à un agent. |
| **Tâches créées** | Les tâches créées pendant la période. |
| **Temps de cycle moyen** | Le temps entre le début du travail sur une tâche et sa fin. Une tâche qui n’est jamais passée par **En cours** n’a pas de temps de cycle. |
| **Exécutions d’agents** | Les exécutions des agents du projet qui ont commencé pendant la période, et combien ont échoué. |
| **Interventions humaines** | Les revues qui ont renvoyé une tâche et les questions posées par un agent, par exécution d’agent. |
| **Tokens**, **Coût**, **Aux prix d’OpenRouter** | Ce que tous les chats, toutes les exécutions d’agents et toutes les automatisations du projet ont utilisé. [Lire les coûts avec les tokens](/fr/platform/admin/governance/usage-analytics#lire-les-couts-avec-les-tokens) explique les deux montants. |

Le graphique montre les tâches créées et terminées ; passe-le à **Tâches ouvertes** pour l’état du tableau à la fin de chaque jour, à **Temps de cycle** ou à **Tokens d’IA**.

Une tâche terminée compte pour les agents selon son assignation actuelle, et non selon la personne qui l’a passée à **Terminé**. Les jours passés changent donc aussi quand quelqu’un assigne plus tard une tâche à un agent. Une tâche créée directement comme **Terminé** compte comme créée, pas comme terminée.

Si les **Interventions humaines** augmentent alors que le nombre d’exécutions reste stable, les personnes renvoient davantage de travail ou les agents posent davantage de questions. Pour le travail renvoyé, lis les tâches en revue avant de modifier les instructions d’un agent dans [Créer et gérer des agents de projet](/fr/platform/projects/project-agents). Pour les questions, lis les exécutions de l’automatisation qui les a posées.

Si l’historique d’un projet dépasse ce que Tale peut additionner en une fois, un avis indique que ses chiffres sont au moins aussi élevés. Choisis alors une période plus courte.
