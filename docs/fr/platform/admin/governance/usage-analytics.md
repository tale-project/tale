---
title: Utilisation et coût
description: Vois combien de tokens tes équipes, projets, personnes et fournisseurs d’IA ont utilisés et ce que cela a coûté, et trouve ce qui a fait monter le coût.
---

En tant qu’admin ou propriétaire, ouvre **Paramètres > Métriques > Utilisation** pour voir ce que représente l’utilisation de l’IA dans ton organisation, d’où elle vient et ce qu’elle a coûté. [Métriques](/fr/platform/admin/governance/metrics) explique la période, le filtre et le rapport PDF, qui fonctionnent de la même façon sur toutes les pages de métriques.

<Frame caption="Paramètres > Métriques > Utilisation : les totaux à côté de ceux des 30 jours précédents, les tokens par jour et ce que chaque équipe a utilisé.">

![La page Utilisation sur les 30 derniers jours. Six cartes montrent les tokens, le coût, le coût aux prix d’OpenRouter, les requêtes, l’entrée en cache et les personnes actives. Le graphique répartit les tokens de chaque jour entre nouvelle entrée, entrée en cache et sortie, et le tableau en dessous donne les tokens et le coût de chaque équipe.](/images/platform/metrics-usage.webp)

</Frame>

## Trouver ce qui a changé

1. Choisis la période. Chaque carte compare son chiffre à celui des jours précédents : tu vois tout de suite si les tokens, le coût ou les requêtes ont augmenté.
2. Passe le graphique de **Tokens** à **Coût** ou à **Requêtes** pour voir quand cela s’est produit. **Tokens** divise chaque barre en nouvelle entrée, entrée en cache et sortie ; **Coût** montre ce que tu as payé à côté du coût aux prix d’OpenRouter.
3. Sous **Qui et quoi l’a produite**, ouvre **Équipes**, **Projets**, **Personnes**, **Fournisseurs d’IA**, **Modèles**, **Sources** ou **Assistants**. Sélectionne un en-tête de colonne pour trier.
4. Sélectionne une ligne pour y limiter toute la page, puis regarde les autres tableaux : la ligne d’une équipe mène aux modèles, aux personnes et aux projets à l’origine de son utilisation.

Une hausse du nombre de requêtes et des réponses plus longues ont des causes différentes : compare donc les deux. **Assistants** peut inclure des tâches auxiliaires, comme donner un titre aux nouveaux chats. Le nombre de requêtes ne correspond donc pas toujours au nombre de messages envoyés. La sortie vocale se compte en caractères et figure sous **Voix** dès qu’elle a servi.

**Personnes** attribue chaque requête à une personne : celle qui a envoyé le message de chat ou lancé l’exécution d’agent, y compris par l’API REST ou le point d’accès MCP. Une clé API qui appartient à une équipe, à un projet ou à l’organisation a sa propre ligne, sous le nom de la clé, et ne compte pas comme personne active. Les exécutions démarrées par une planification, un webhook ou un événement n’ont personne derrière elles ; elles partagent la ligne **Automatisations (déclencheurs)**. Sous **Assistants**, un agent de projet et une automatisation apparaissent chacun sous leur nom. [Comment l’usage est compté](/fr/platform/admin/governance/usage-attribution) explique la règle pour chaque type de travail.

## Voir ce qu’une équipe ou un projet a utilisé {#team-and-project-usage}

**Équipes** et **Projets** donnent les tokens, le coût et les requêtes de chaque équipe et de chaque projet. Sélectionne une ligne pour voir toute la page pour cette équipe ou ce projet seulement. L’adresse de la page garde ce choix : tu peux envoyer le lien à un autre admin, et **Télécharger le PDF** l’enregistre comme rapport sur cette équipe ou ce projet.

- **La ligne d’une équipe** compte ce que ses membres ont utilisé pendant qu’ils en faisaient partie. Ce que quelqu’un a utilisé avant de changer d’équipe reste dans l’ancienne. Une personne dans plusieurs équipes compte dans chacune : la somme des lignes peut donc dépasser le total. **Sans équipe** réunit l’utilisation des personnes sans équipe et celle du travail que personne n’a lancé, comme les exécutions planifiées.
- **La ligne d’un projet** compte ses chats, ses exécutions d’agents et ses automatisations, quelle que soit la personne qui les a demandés. Une automatisation qui sert plusieurs projets compte dans chacun. **Hors projet** réunit tout le reste.

**Paramètres > Métriques > Projets** montre l’utilisation d’un projet à côté de son avancement ; [Exécutions et projets](/fr/platform/admin/governance/operations-metrics#examiner-lavancement-dun-projet) explique la page.

## Voir quelle source et quel fournisseur d’IA ont servi {#sources-and-providers}

**Sources** t’indique quelle partie de Tale a demandé l’IA, et **Fournisseurs d’IA** qui a répondu :

| Source | Ce qu’elle compte |
| --- | --- |
| **Chat** | Les réponses en chat et les titres des nouveaux chats. |
| **Agents sur des tâches** | Les agents de projet qui travaillent sur une tâche. L’environnement d’agent, comme Claude Code ou Codex, figure sous la source. |
| **Automatisations** | Les étapes d’agent et les étapes `llm` des automatisations. |
| **API** | Les appels aux [endpoints de modèles](/fr/develop/use-tale-from-your-editor#model-endpoints) avec une clé API. |
| **Connaissances** | L’indexation des fichiers et des sites web, et la recherche dans leur contenu. |
| **Voix** | La sortie vocale et les transcriptions. |
| **Boîte de réception** | Les réécritures avec **Améliorer avec l'IA**. |

Pour vérifier la facture d’un fournisseur, ouvre **Fournisseurs d’IA** et sélectionne-le. La page et son rapport PDF ne couvrent alors que lui, pour les jours de la facture. **Non enregistré** désigne l’utilisation antérieure au moment où Tale a commencé à noter la source.

## Lire les coûts avec les tokens

Deux montants figurent côte à côte, parce qu’ils répondent à des questions différentes :

| Montant | Ce qu’il t’apprend |
| --- | --- |
| **Coût** | Ce que le travail a coûté à ton organisation : le montant que le fournisseur a indiqué avec sa réponse, sinon les tokens au prix du modèle à ce moment-là. Le travail sur un abonnement ou avec la connexion propre à un appareil ne coûte rien par appel. |
| **Aux prix d’OpenRouter** | Ce que coûtent les mêmes tokens aux prix d’OpenRouter à ce moment-là, quel que soit le fournisseur qui les a traités. Le travail sur abonnement ou sur un appareil compte aussi : tu vois donc ce qu’il aurait coûté. |

Par exemple, un agent Claude Code qui travaille sur ton abonnement Claude ajoute des tokens mais aucun coût, et **Aux prix d’OpenRouter** montre ce que son travail aurait coûté sans l’abonnement. La ligne sous ce montant dit quelle part a tourné sur abonnement.

L’entrée et la sortie ont des prix différents, tout comme l’entrée que le fournisseur a lue dans son cache de prompts ou y a écrite. Tale calcule le prix de chaque part séparément, et celui de chaque appel de modèle selon la longueur de son propre prompt, car certains modèles coûtent plus cher pour les longs prompts. **Entrée en cache** montre quelle part de l’entrée est venue du cache : une exécution qui réutilise un long prompt peut afficher beaucoup de tokens d’entrée pour un coût faible.

**À propos de ces chiffres**, à la fin de la page, dit ce qui n’y figure pas : les tokens pour lesquels OpenRouter n’a pas de prix, et ceux que Tale a comptés lui-même parce qu’un appel s’est terminé avant que le fournisseur les communique. Une ligne n’apparaît que si elle s’applique.

Une image créée par un agent apparaît sous son modèle d’images dans **Modèles** et sous l’agent ou l’automatisation dans **Assistants**, à raison d’une requête par image et sans tokens. Son coût est le montant indiqué par OpenRouter ou, pour OpenAI, le tarif public des tokens d’image indiqués par OpenAI. Une requête facturée par le fournisseur sans image exploitable compte de la même façon.

Lis le coût comme l’utilisation enregistrée, pas comme une facture du fournisseur. Remises, crédits, taxes et appels faits en dehors de Tale peuvent modifier la comparaison. Un coût nul ne prouve pas que le fournisseur n’a rien facturé : une passerelle ou un serveur de modèles qui ne publie aucun prix et n’indique aucun montant est enregistré sans coût. Ses modèles ont quand même un montant aux prix d’OpenRouter si OpenRouter les propose.

## Garder les prix à jour {#openrouter-prices}

La dernière ligne de la page indique quand les prix ont été relevés. Tale les relève chez OpenRouter une fois par jour et les applique ensuite à chaque appel, y compris lors du contrôle des [limites de coût](/fr/platform/admin/governance/policies-and-limits). Un modèle est compté au prix de son propre éditeur, pas à celui de l’hébergeur le moins cher. L’utilisation déjà enregistrée garde les montants avec lesquels elle l’a été.

- Pour relever les prix tout de suite, par exemple après un changement chez un éditeur, sélectionne **Mettre à jour les prix**.
- Si un relevé échoue, les prix en place restent utilisés. La ligne l’indique, et Tale réessaie toutes les heures.
- Si la ligne indique que la mise à jour automatique est désactivée, Tale ne relève aucun prix de lui-même ; les nouveaux arrivent avec une nouvelle version de Tale. L’opérateur en décide avec [`MODEL_PRICE_REFRESH`](/fr/self-hosted/configuration/environment-reference#model-prices).

## Réagir à une alerte de budget

Choisis la période du budget et limite la page à ce qu’il couvre : une équipe, un projet, une personne ou la ligne d’une clé API sous **Personnes**. Trouve l’assistant ou le modèle à l’origine de la hausse. Décide ensuite de modifier le fonctionnement, de choisir un autre modèle ou d’ajuster le plafond dans [Politiques et limites](/fr/platform/admin/governance/policies-and-limits).

Compare les [évaluations](/fr/platform/admin/governance/chat-metrics#ratings) avant de changer de modèle uniquement pour son coût : dépenser moins n’est utile que si les résultats répondent toujours au besoin.

## Comprendre l’utilisation plus ancienne

L’entrée en cache, les équipes, les projets, les sources, les environnements d’agent et les prix d’OpenRouter ne sont enregistrés que depuis la version de Tale qui les a introduits. Si la période remonte plus loin, **À propos de ces chiffres** indique la date. L’utilisation plus ancienne compte dans les équipes actuelles de chaque personne et, aux prix d’OpenRouter, pour ce qu’elle a coûté ; un filtre par projet, par source ou par environnement d’agent la laisse de côté.
