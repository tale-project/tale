---
title: Métriques
description: Choisis les jours, limite chaque chiffre à une équipe, un projet, une source ou un fournisseur d’IA, et enregistre le résultat en rapport PDF.
---

En tant qu’admin ou propriétaire, ouvre **Paramètres > Métriques** pour voir ce que le travail de l’IA a consommé et coûté dans ton organisation, comment se sont passés les chats et les exécutions, et ce que les projets ont terminé. Les cinq pages partagent une période et un filtre : une fois choisis, ils restent en place quand tu passes d’une page à l’autre.

<Frame caption="Paramètres > Métriques > Vue d’ensemble : les principaux chiffres des 30 derniers jours à côté de ceux des 30 jours précédents, les tokens par jour, et qui et quoi a le plus utilisé l’IA.">

![La vue d’ensemble des 30 derniers jours. Huit cartes montrent les tokens, le coût, les réponses en chat, les réponses jugées utiles, les exécutions d’agents, les exécutions d’automatisations, les tâches terminées et les personnes actives, chacune avec son évolution par rapport aux 30 jours précédents. En dessous, un graphique à barres montre les tokens de chaque jour, puis des listes classent les équipes, les projets et les fournisseurs d’IA et nomment ce qui a échoué.](/images/platform/metrics-overview.webp)

</Frame>

| Page | Ce qu’elle t’apprend |
| --- | --- |
| **Vue d’ensemble** | Ce qui s’est passé sur ces jours, qui et quoi a le plus utilisé l’IA, et ce qui demande ton attention. |
| **Utilisation** | Combien de tokens et de requêtes ont été utilisés et ce qu’ils ont coûté, par équipe, projet, personne, fournisseur d’IA, modèle et source. [Utilisation et coût](/fr/platform/admin/governance/usage-analytics) explique les chiffres. |
| **Chats** | Quelles réponses ont échoué ou ont été retenues, comment elles ont été évaluées et ce que les garde-fous ont détecté. [Métriques des chats](/fr/platform/admin/governance/chat-metrics) t’aide à trouver la cause. |
| **Exécutions** | Si les agents et les automatisations sont allés au bout, et combien de temps ils ont pris. [Exécutions et projets](/fr/platform/admin/governance/operations-metrics) montre comment remonter à un échec. |
| **Projets** | Ce que chaque projet a terminé, le temps qu’ont pris ses tâches et l’IA qu’il a utilisée. [Examiner l’avancement d’un projet](/fr/platform/admin/governance/operations-metrics#examiner-lavancement-dun-projet) explique chaque chiffre. |

## Choisir les jours {#period}

Le bouton en haut à gauche indique la période, d’abord **30 derniers jours**. Ouvre-le, puis choisis une période prédéfinie comme **Ce mois-ci** ou **Mois dernier**, ou choisis sous **Autres jours** le premier et le dernier jour dans le calendrier. Une période couvre un an au plus.

<Frame caption="Le menu de la période : les périodes prédéfinies, et Autres jours pour choisir toi-même le premier et le dernier jour.">

![Le menu de la période ouvert sur la page Utilisation. Il propose la journée en cours, les 7, 30 et 90 derniers jours, le mois en cours et le mois dernier, l’année en cours et les 12 derniers mois, avec une coche à côté des 30 derniers jours, ainsi qu’un calendrier pour d’autres jours.](/images/platform/metrics-period.webp)

</Frame>

Chaque page compte des jours entiers, de minuit à minuit UTC, le premier et le dernier jour compris. La ligne sous la période indique les jours qui servent de comparaison : autant de jours, juste avant ceux que tu as choisis. **Mois dernier** compare donc un mois de 31 jours aux 31 jours qui le précèdent, et non au mois civil précédent.

Une évolution n’est verte ou rouge que là où un sens est clairement meilleur, par exemple moins de réponses échouées ou un coût plus bas. Plus de tokens ou plus de chats ne sont ni bons ni mauvais : leur évolution reste grise.

L’adresse de la page garde la période et le filtre. Tu peux donc enregistrer une vue dans tes favoris ou l’envoyer à un autre admin. Une période prédéfinie avance avec le temps : un lien vers **Mois dernier** ouvert en mars montre février. Les jours que tu as choisis toi-même restent les mêmes.

## Limiter les chiffres {#filter}

Ouvre **Filtre** pour ne voir qu’une partie du travail :

| Filtrer par | Ce qui reste |
| --- | --- |
| **Équipe**, **Projet**, **Personne** | Le travail d’une équipe, dans un projet ou pour une personne. |
| **Source** | La partie de Tale qui a demandé l’IA : **Chat**, **Agents sur des tâches**, **Automatisations**, **API**, **Connaissances**, **Voix** ou **Boîte de réception**. |
| **Environnement d'agent** | Ce qui a tourné dans un environnement d’agent, comme Claude Code ou Codex. |
| **Fournisseur d’IA**, **Modèle** | Ce qu’un fournisseur ou un modèle a traité. |
| **Assistant ou agent** | Le travail d’un assistant de chat, d’un agent de projet ou d’une automatisation. |
| **Facturation** | Ce que tu paies à l’usage, ou ce qui a tourné sur un abonnement ou avec la connexion propre à un appareil. |

Plusieurs valeurs d’un même type s’additionnent, et des types différents se limitent entre eux : les fournisseurs d’IA OpenAI et Anthropic avec l’équipe Growth montrent ce que Growth a utilisé chez l’un ou l’autre. La ligne que tu sélectionnes dans un tableau s’ajoute aussi au filtre. Chaque filtre a sa pastille au-dessus des chiffres ; retire-le à cet endroit, ou choisis **Réinitialiser les filtres**.

Sous **Utilisation**, une équipe représente ce que ses membres ont utilisé pendant qu’ils en faisaient partie. **Chats** et **Exécutions** ne notent pas l’équipe ; elle y représente donc les personnes qui en font partie aujourd’hui.

Certaines pages ne peuvent pas appliquer tous les filtres : un chat n’a pas de facturation, par exemple, et une tâche n’a pas de fournisseur d’IA. La page te le dit, et ses chiffres couvrent alors tout. La **Vue d’ensemble** laisse plutôt ces chiffres de côté.

## Enregistrer un rapport PDF {#pdf-report}

**Télécharger le PDF** enregistre ce que tu vois sous forme de rapport : les mêmes jours, le même filtre, les cartes avec leur évolution, les graphiques et les tableaux. Dans la **Vue d’ensemble**, le rapport couvre toutes les pages ; ailleurs, seulement la page ouverte. Il est rédigé dans la langue dans laquelle tu utilises Tale.

Pour un rapport mensuel sur une équipe, choisis **Mois dernier** dans la **Vue d’ensemble**, puis l’équipe sous **Filtre**, et enfin **Télécharger le PDF**. La première page nomme ton organisation, les jours et le filtre, et indique les parties absentes parce que le filtre ne s’y applique pas. Chaque tableau imprime ses 25 premières lignes et précise combien il en reste.

## Obtenir les chiffres par l’API {#api}

L’API REST renvoie les mêmes chiffres sous forme de données brutes, pour les mêmes jours et les mêmes filtres, ainsi que le rapport PDF. Sers-t’en pour remplir une feuille de calcul, refacturer des services ou alimenter ton propre tableau de bord ; [Lire les métriques par l’API](/fr/develop/metrics-api) montre comment faire.

## Retrouver des chiffres manquants {#missing-figures}

Les métriques viennent des enregistrements que Tale conserve encore. Les [règles de conservation](/fr/platform/admin/governance/policies-and-limits) et les suppressions raccourcissent l’historique : une période vide peut signifier que ses enregistrements ont disparu, et non qu’il ne s’est rien passé. Une exécution d’agent apparaît environ une minute après sa fin.

Si une page ne peut pas charger ses chiffres, elle le signale et propose **Réessayer** au lieu d’afficher des zéros ; la période et le filtre restent en place. Si une actualisation échoue, les chiffres déjà affichés restent, avec une note indiquant qu’ils ne sont peut-être plus à jour. Si **Réessayer** échoue encore, demande à l’opérateur de ton déploiement de vérifier que les services de Tale fonctionnent.

Les membres ne voient pas ces pages. Leur propre utilisation et leurs limites se trouvent sous [Paramètres > Utilisation](/fr/platform/member/preferences#usage-limits).
