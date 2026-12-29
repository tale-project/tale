---
title: Analyse de l’usage
description: Vois ce que les équipes, les projets, les modèles et les personnes ont utilisé et ce que cela a coûté, et examine une variation des tokens, des requêtes ou du coût.
---

En tant qu’admin ou propriétaire, ouvre **Paramètres > Métriques > Utilisation** pour voir ce que représente l’utilisation de l’IA dans ton organisation, de quelles équipes, de quels projets, modèles et personnes elle vient, et ce qu’elle a coûté. Choisis d’abord la période, puis les répartitions utiles pour expliquer une variation de coût ou de volume.

<Frame caption="Paramètres > Métriques > Utilisation : les totaux, l’âge des prix, le graphique des tokens et l’utilisation de chaque équipe sur les 30 derniers jours.">

![La page Métriques d’utilisation sur les 30 derniers jours indique 19 requêtes, 392 tokens, aucune entrée en cache, un coût total de 0,00 dollar US, 0,0009614 dollar US aux prix d’OpenRouter et une personne active. Une ligne indique que les prix ont été relevés le 29 décembre 2026, à côté du bouton de mise à jour. Le graphique des tokens n’a de barre que pour le jour en cours, répartie entre nouvelle entrée et sortie ; en dessous, le tableau de l’utilisation par équipe donne les mêmes chiffres pour trois équipes, car la seule personne active fait partie des trois.](/images/platform/metrics-usage.webp)

</Frame>

## Examiner une hausse d’usage

1. Ouvre **Filtre** et choisis une **Période** de 7, 30 ou 90 jours. La vue initiale couvre 30 jours.
2. Compare les requêtes, les tokens, le coût total et les utilisateurs actifs. Une hausse du nombre de requêtes et des réponses plus longues ont des causes différentes.
3. Choisis la mesure et la granularité du graphique dans le menu de filtre pour repérer le début du changement. **Tokens** divise chaque barre en nouvelle entrée, entrée en cache et sortie ; **Coût** montre le coût enregistré à côté du coût aux prix d’OpenRouter.
4. Examine **Utilisation par équipe**, **Utilisation par projet**, **Principaux assistants**, **Principaux modèles** et **Utilisation par utilisateur**. Sélectionne une équipe, un projet, un assistant ou un modèle pour y limiter toute la page ; retire sa pastille de filtre pour revenir à la vue plus large.

Les noms d’assistants peuvent inclure des tâches auxiliaires, comme la création des titres de chat. Le nombre de requêtes ne correspond donc pas toujours au nombre de messages envoyés. La synthèse vocale possède son propre tableau de modèles vocaux.

**Utilisation par utilisateur** attribue chaque requête à une personne : le membre qui a envoyé le message de chat ou lancé l’exécution d’agent, y compris par l’API REST ou le point d’accès MCP. Une clé API qui appartient à une équipe, à un projet ou à l’organisation a sa propre ligne, sous le nom de la clé, et ne compte pas comme utilisateur actif. Les exécutions démarrées par une planification, un webhook ou un événement n’ont personne derrière elles. Leur usage apparaît sur une seule ligne nommée **Automatisations (déclencheurs)**, qui ne compte pas comme utilisateur actif. Dans le tableau des assistants, un agent de projet et une automatisation apparaissent chacun sous leur nom. [Comment l’usage est compté](/fr/platform/admin/governance/usage-attribution) explique la règle pour chaque type de travail.

## Voir ce qu’une équipe ou un projet a utilisé {#team-and-project-usage}

**Utilisation par équipe** et **Utilisation par projet** donnent, pour chaque équipe et chaque projet, les requêtes, les tokens d’entrée et de sortie, le coût et le coût aux prix d’OpenRouter. Sélectionne une ligne pour voir toute la page pour cette équipe ou ce projet seulement, avec les assistants, les modèles et les personnes à l’origine de son utilisation. L’adresse de la page garde l’équipe ou le projet : tu peux donc envoyer le lien à un autre admin.

- **La ligne d’une équipe** compte ce que ses membres ont utilisé pendant qu’ils en faisaient partie. Ce que quelqu’un a utilisé avant de changer d’équipe reste dans l’ancienne. Une personne dans plusieurs équipes compte dans chacune : la somme des lignes peut donc dépasser le total. **Sans équipe** réunit l’utilisation des personnes sans équipe et celle du travail que personne n’a lancé, comme les exécutions planifiées.
- **La ligne d’un projet** compte ses chats, ses exécutions d’agents et ses automatisations, quelle que soit la personne qui les a demandés. Une automatisation qui sert plusieurs projets compte dans chacun. **Hors projet** réunit tout le reste.

**Paramètres > Métriques > Projets** montre l’utilisation d’un projet à côté de son avancement ; [Métriques d’exploitation](/fr/platform/admin/governance/operations-metrics#examiner-lavancement-dun-projet) explique la page.

## Lire les coûts avec les tokens

Deux montants figurent côte à côte, parce qu’ils répondent à des questions différentes :

| Montant | Ce qu’il t’apprend |
| --- | --- |
| **Coût total** | Ce que le travail a coûté à ton organisation : le montant que le fournisseur a indiqué avec sa réponse, sinon les tokens au prix du modèle à ce moment-là. Le travail sur un abonnement ou avec la connexion propre à un appareil ne coûte rien par appel. |
| **Aux prix d'OpenRouter** | Ce que coûtent les mêmes tokens aux prix d’OpenRouter à ce moment-là, quel que soit le fournisseur qui les a traités. Le travail sur abonnement ou sur un appareil compte aussi : tu vois donc ce qu’il aurait coûté. |

Par exemple, un agent Claude Code qui travaille sur ton abonnement Claude ajoute des tokens mais aucun coût, et **Aux prix d'OpenRouter** montre ce que son travail aurait coûté sans l’abonnement. Une ligne sous les cartes résume cette part de l’utilisation.

L’entrée et la sortie ont des prix différents, tout comme l’entrée que le fournisseur a lue dans son cache de prompts ou y a écrite. Tale calcule le prix de chaque part séparément, et celui de chaque appel de modèle selon la longueur de son propre prompt, car certains modèles coûtent plus cher pour les longs prompts. **Entrée en cache** montre quelle part de l’entrée est venue du cache : une exécution qui réutilise un long prompt peut afficher beaucoup de tokens d’entrée pour un coût faible.

Deux autres lignes apparaissent au besoin sous les cartes. L’une compte les tokens pour lesquels OpenRouter n’a pas de prix ; les montants aux prix d’OpenRouter ne les comprennent pas. L’autre compte les tokens que Tale a estimés lui-même, parce qu’un appel s’est terminé avant que le fournisseur les communique.

Des services comme la sortie vocale ou la génération d’images peuvent utiliser d’autres unités de facturation. Le total de tokens ne suffit donc pas à expliquer tous les coûts.

Une image créée par un agent apparaît sous son modèle d’images dans **Principaux modèles** et sous l’agent ou l’automatisation dans **Principaux assistants**, à raison d’une requête par image et sans tokens. Son coût est le montant indiqué par OpenRouter ou, pour OpenAI, le tarif public des tokens d’image indiqués par OpenAI. Une requête facturée par le fournisseur sans image exploitable compte de la même façon.

Lis le coût affiché comme l’usage enregistré par l’application, pas comme une facture du fournisseur. Remises, crédits, taxes et appels faits en dehors de Tale peuvent modifier la comparaison. Un zéro affiché ne prouve pas que le fournisseur n’a rien facturé : une passerelle ou un serveur de modèles qui ne publie aucun prix et n’indique aucun montant est enregistré sans coût. Ses modèles ont quand même un montant aux prix d’OpenRouter si OpenRouter les propose.

## Garder les prix à jour {#openrouter-prices}

La dernière ligne sous les cartes indique quand les prix ont été relevés. Tale les relève chez OpenRouter une fois par jour et les applique ensuite à chaque appel, y compris lors du contrôle des [limites de coût](/fr/platform/admin/governance/policies-and-limits). Un modèle est compté au prix de son propre éditeur, pas à celui de l’hébergeur le moins cher. L’utilisation déjà enregistrée garde les montants avec lesquels elle l’a été.

- Pour relever les prix tout de suite, par exemple après un changement chez un éditeur, sélectionne **Mettre à jour les prix**.
- Si un relevé échoue, les prix en place restent utilisés. La ligne l’indique, et Tale réessaie toutes les heures.
- Si la ligne indique que la mise à jour automatique est désactivée, Tale ne relève aucun prix de lui-même ; les nouveaux arrivent avec une nouvelle version de Tale. L’opérateur en décide avec [`MODEL_PRICE_REFRESH`](/fr/self-hosted/configuration/environment-reference#model-prices).

## Réagir à une alerte de budget

Utilise la même période et la tâche concernée pour examiner une alerte. Identifie l’équipe, le projet, la personne, l’assistant ou le modèle à l’origine de la hausse. Décide ensuite de modifier le fonctionnement, de choisir un autre modèle ou d’ajuster un plafond dans [Politiques et limites](/fr/platform/admin/governance/policies-and-limits).

Consulte l’[analyse des retours](/fr/platform/admin/governance/feedback-analytics) avant de changer de modèle uniquement pour son coût : dépenser moins reste utile si les résultats répondent toujours au besoin.

## Comprendre un historique incomplet

Les graphiques reflètent les données d’usage que Tale conserve encore. Les règles de l’organisation et du déploiement déterminent l’historique disponible ; il n’existe pas de garantie universelle de 365 jours. Vérifie la période, les filtres et la rétention du registre d’usage si une activité attendue manque. Le tour d’un agent apparaît environ une minute après sa fin.

L’entrée en cache, les équipes, les projets et les prix d’OpenRouter ne sont enregistrés que depuis la version de Tale qui les a introduits. Si la période remonte plus loin, une ligne sous les cartes indique la date. L’utilisation plus ancienne compte dans les équipes actuelles de chaque personne et, aux prix d’OpenRouter, pour ce qu’elle a coûté ; un filtre par projet la laisse de côté.

Si les métriques ne peuvent pas être chargées, la page le signale et propose **Réessayer** au lieu d’afficher des zéros ou des tableaux vides. La période et les filtres choisis restent en place. Si une actualisation échoue, les chiffres déjà affichés restent, avec une note indiquant qu’ils ne sont peut-être plus à jour. Si **Réessayer** échoue encore, demande à l’opérateur du déploiement de vérifier que les services de Tale fonctionnent.
