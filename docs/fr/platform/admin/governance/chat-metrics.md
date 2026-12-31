---
title: Métriques des chats
description: Trouve les réponses échouées ou retenues, vois comment elles ont été évaluées et lis ce que tes garde-fous ont détecté.
---

En tant qu’admin ou propriétaire, ouvre **Paramètres > Métriques > Chats** quand on te signale des réponses échouées ou refusées, ou pour savoir quel assistant et quel modèle aident le plus. [Métriques](/fr/platform/admin/governance/metrics) explique la période, le filtre et le rapport PDF, qui fonctionnent de la même façon sur toutes les pages de métriques.

<Frame caption="Paramètres > Métriques > Chats : les réponses, les échecs, les évaluations et les événements des garde-fous, les réponses par jour et les chiffres de chaque assistant.">

![La page Chats sur les 30 derniers jours. Quatre cartes montrent les réponses, la part de celles qui ont échoué, la part des évaluations utiles et les événements des garde-fous. Le graphique répartit les réponses de chaque jour entre abouties, échouées et retenues, et le tableau en dessous compare les assistants.](/images/platform/metrics-chats.webp)

</Frame>

## Trouver les réponses échouées ou retenues {#failed-replies}

**Réponses** compte chaque réponse produite par un assistant pendant la période, et **Réponses échouées** la part qui s’est terminée par une erreur. Le graphique divise chaque barre en **Abouties**, **Échouées** et **Retenues par un garde-fou** : tu vois ainsi quand un problème a commencé.

1. Ouvre **Erreurs** sous **Derrière les chiffres**. Les échecs y sont regroupés par cause, par exemple **Limite de débit**, **Modèle introuvable**, **Crédits épuisés** ou **Limite d’utilisation atteinte**.
2. Ouvre **Modèles** et **Assistants** pour voir si les échecs viennent de l’un d’eux. Sélectionne une ligne pour y limiter la page.
3. Lis **Dernières erreurs** pour les échecs les plus récents, chacun avec son modèle et son assistant.

La cause indique la vérification suivante : les identifiants d’un fournisseur ou son quota sous [Fournisseurs IA](/fr/platform/admin/providers), la disponibilité d’un modèle sous [Modèles](/fr/platform/admin/governance/content-models) ou une règle de budget sous [Politiques et limites](/fr/platform/admin/governance/policies-and-limits).

**Assistant de chat** désigne les réponses de l’assistant propre à Tale ; un agent de projet qui répond dans les chats d’un projet a sa propre ligne.

## Voir ce que les garde-fous ont détecté {#guardrails}

**Événements des garde-fous** compte ce que tes [garde-fous](/fr/platform/admin/governance/guardrails) ont détecté, bloqué ou n’ont pas pu contrôler, et indique combien d’événements ont bloqué un message. Un message peut causer plusieurs événements. Passe le graphique à **Garde-fous** pour suivre les détections, les blocages et les contrôles échoués, et ouvre **Garde-fous** sous **Derrière les chiffres** pour voir duquel ils viennent.

L’événement d’un garde-fou ne note ni le fournisseur d’IA ni le modèle. Si tu filtres par l’un d’eux, les chiffres des garde-fous disparaissent.

## Lire les évaluations {#ratings}

Une réponse s’évalue avec un pouce levé ou baissé, et un commentaire si on le souhaite. **Jugées utiles** est la part des évaluations avec un pouce levé. Regarde combien d’évaluations il y a derrière : un seul pouce levé en dit moins que beaucoup d’avis sur les tâches qu’un modèle traite vraiment. L’évaluation est facultative : une réponse non évaluée n’est donc ni bonne ni mauvaise.

- Passe le graphique à **Évaluations** pour voir quand les avis ont changé, par exemple après le choix d’un autre modèle.
- Compare **Utiles** dans les tableaux des assistants et des modèles.
- Lis les commentaires sous **Dernières évaluations**. **Avec commentaire** masque les évaluations qui n’en ont pas.

Tale rattache chaque évaluation à la réponse elle-même : le modèle et le fournisseur qui ont répondu, et l’assistant sous lequel la conversation se déroulait au moment de l’évaluation. Après un changement d’assistant, l’évaluation d’une réponse antérieure compte donc pour le nouveau. Une évaluation peut être modifiée ou retirée, et la page montre l’état actuel, pas chaque clic.

## Comparer deux modèles {#comparisons}

En [mode Arène](/fr/platform/chat/arena-mode), deux réponses s’affichent côte à côte et l’on dit laquelle est la meilleure. **Comparaisons**, sous **Derrière les chiffres**, donne pour chaque paire de modèles son score, les égalités et les manches où les deux réponses étaient mauvaises. Compare ce qui est comparable : une victoire contre un modèle ne rend pas un modèle meilleur que tous les autres. Les verdicts sur deux copies du même modèle ne comptent pas ; une ligne sous le tableau en indique le nombre.

<Tip>

Regarde aussi [Utilisation et coût](/fr/platform/admin/governance/usage-analytics) avant de changer de modèle. Un modèle peut coûter moins par requête tout en demandant davantage d’essais pour obtenir une réponse utile.

</Tip>
