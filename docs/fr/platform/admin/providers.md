---
title: Fournisseurs IA
description: Connecte les identifiants des fournisseurs, rends les modèles disponibles et résous les choix manquants.
---

Connecte un fournisseur IA avant de lancer des chats ou des agents dans Tale. Dans **Paramètres > Fournisseurs IA**, les propriétaires, admins et développeurs gèrent les identifiants de l’organisation. Le fournisseur définit la connexion et les méthodes d’authentification ; les identifiants donnent à ton organisation accès à ce fournisseur.

<Frame caption="Chaque ligne correspond à des identifiants. Le badge Par défaut indique ceux utilisés lorsqu’un appel n’en désigne pas.">

![La page des fournisseurs IA présente des identifiants avec leur fournisseur, leur méthode d’authentification et le badge Par défaut.](/images/get-started/settings-providers.webp)

</Frame>

## Ajouter les premiers identifiants

1. Sélectionne **Ajouter des identifiants**, puis le fournisseur. Les fournisseurs déjà configurés apparaissent en premier ; les choisir à nouveau permet d’ajouter d’autres identifiants.
2. Choisis une **Méthode d'authentification** si le fournisseur en propose plusieurs.
3. Vérifie le champ **Nom**. Il est prérempli avec le nom du fournisseur, suivi d’un numéro si d’autres identifiants de ce fournisseur portent déjà ce nom : `OpenRouter`, puis `OpenRouter 2`. Un nom qui indique l’usage, comme `Clé de production` ou `Équipe finance`, permet de distinguer plusieurs identifiants d’un même fournisseur. Renseigne ensuite les champs requis par la méthode.
4. Vérifie la liste **Modèles autorisés**. Pour un fournisseur avec catalogue, une liste vide autorise les modèles du catalogue. Sans catalogue, tu dois préciser les identifiants des modèles.
5. Sélectionne **Ajouter**. Vérifie la ligne créée et définis-la par défaut pour ce fournisseur si les requêtes habituelles doivent l’utiliser.

Pour des identifiants de type **Clé API** ou **Variable d'environnement**, envoie un court message de test dans un chat avec le modèle prévu. Le modèle doit être disponible via des identifiants actifs et autorisé par les règles de l’organisation. Vérifie les identifiants d’abonnement avec un agent de tâche ou d’automatisation, comme indiqué ci-dessous. Enregistrer des identifiants ne prouve pas que le fournisseur acceptera les requêtes.

## Choisir la méthode d’authentification

| Méthode | Informations à fournir | Usage |
| --- | --- | --- |
| **Clé API** | La clé secrète du fournisseur | Accès API facturé à l’usage. Le secret enregistré est chiffré et seul un fragment masqué reste visible. |
| **Variable d'environnement** | Le nom d’une variable du déploiement | L’opérateur gère le secret hors de l’interface. Son nom doit commencer par `TALE_PROVIDER_KEY_`. |
| **Clé d'abonnement** | Un secret d’abonnement pris en charge | Exécution dans l’environnement d’agent du fournisseur, dans les tâches et les automatisations, jamais dans le chat. |
| **Courtier d'abonnement** | L’adresse du courtier et la configuration de sa réponse | Le déploiement obtient auprès du courtier des tokens d’abonnement pour l’environnement d’agent du fournisseur, dans les tâches et les automatisations, jamais dans le chat. |
| **Connexion sur un appareil sandbox** | Rien. La connexion Claude Code reste sur un appareil sandbox connecté | Les exécutions utilisent la connexion propre à cet appareil, dans les tâches et les automatisations, jamais dans le chat. |

Seules les méthodes du fournisseur sélectionné apparaissent. Référencer une variable ne la crée pas : demande à l’opérateur de la fournir selon le [guide de configuration des fournisseurs](/fr/self-hosted/configuration/providers).

## Utiliser les abonnements dans les tâches, pas dans le chat

Des identifiants de type **Clé d'abonnement** ou **Courtier d'abonnement** ne fonctionnent que dans l’environnement d’agent auquel ils sont liés : Claude Code pour un abonnement Anthropic et pour les forfaits de programmation de Moonshot et de Z.ai, Codex pour un abonnement ChatGPT, Gemini CLI pour Gemini et Hermes pour Nous Portal. Les fournisseurs n’autorisent pas les jetons d’abonnement dans d’autres applications, et Anthropic les refuse depuis tout client autre que Claude Code. Le chat appelle l’API du fournisseur depuis Tale même : il ne peut donc pas utiliser d’identifiants d’abonnement.

Tale exécute donc un abonnement dans les tâches et les automatisations, où son environnement travaille dans une sandbox. Le chat ne propose que les modèles servis par des identifiants de type **Clé API** ou **Variable d'environnement**. L’application l’indique à trois endroits : le formulaire d’ajout affiche **Tâches et automatisations uniquement** quand tu choisis une méthode d’abonnement, chaque ligne d’abonnement du tableau des identifiants porte la même mention, et la liste des modèles du chat nomme les abonnements qu’elle laisse de côté.

Ces exécutions ne coûtent rien par appel. Tale compte quand même leurs tokens, et les [métriques d’utilisation](/fr/platform/admin/governance/usage-analytics#lire-les-couts-avec-les-tokens) montrent ce qu’elles auraient coûté aux prix d’OpenRouter.

Pour discuter avec un modèle auquel tu accèdes par un abonnement, ajoute des identifiants par clé API ou variable d’environnement pour le même fournisseur, ou connecte un fournisseur comme OpenRouter qui sert ce modèle.

## Connexion sur un appareil sandbox

**Connexion sur un appareil sandbox** exécute les modèles Anthropic avec la connexion Claude Code que détient un appareil sandbox connecté. Tale ne conserve aucun secret pour cette méthode, et le jeton ne quitte jamais l’appareil. Comme un abonnement, elle ne sert que dans les tâches et les automatisations, jamais dans le chat.

Pour ajouter la connexion à un appareil :

1. Sur l’appareil, lance `claude setup-token` et suis la connexion qui s’ouvre. Claude affiche un jeton OAuth de longue durée.
2. Sur l’appareil, lance `tale sandbox login claude-code` et colle le jeton. Sur un appareil brut isolé, que tu as [connecté avec `sudo`](/fr/platform/admin/sandbox-devices#raw-devices), lance aussi la commande avec `sudo`, pour que le jeton soit enregistré dans le compte propre à l’appareil.
3. Dans **Paramètres > Fournisseurs IA**, ajoute un identifiant **Anthropic** avec la méthode **Connexion sur un appareil sandbox**, puis enregistre-le. L’identifiant ne nomme aucun jeton : il n’y a rien d’autre à saisir.

Les exécutions attendent un appareil connecté qui détient une connexion. Quand la connexion d’un appareil atteint sa limite d’utilisation, l’exécution passe à un autre appareil connecté qui en détient une. Quand toutes les connexions ont atteint leur limite, les exécutions attendent la réinitialisation la plus proche. Les appareils sont listés sur la [page des appareils connectés](/fr/platform/admin/sandbox-devices).

## Coller un jeton OAuth Claude

Pour utiliser un abonnement Anthropic sans courtier, choisis **Clé d'abonnement** et colle un jeton OAuth Claude, par exemple un jeton obtenu avec `claude setup-token`. Tale transmet ce jeton à Claude Code sous le nom `CLAUDE_CODE_OAUTH_TOKEN`, dans les tâches et les automatisations.

Tale ne renouvelle pas un jeton collé. Quand il expire, ou quand tu passes à un autre compte Claude, utilise l’action de remplacement de la ligne pour en coller un nouveau, puis relance la tâche. [Renouveler ou retirer des identifiants](#renouveler-ou-retirer-des-identifiants) décrit cette action.

## Coller un jeton d’abonnement OpenAI ChatGPT

Choisis **Clé d'abonnement**, colle le jeton d’accès et saisis l’**ID du compte ChatGPT** indiqué par la revendication `chatgpt_account_id`. Codex utilise ces deux valeurs. Limite les modèles à ceux pris en charge par ton abonnement ; ces identifiants servent uniquement aux tâches et aux automatisations.

Quand le jeton expire, utilise l’action de remplacement de la ligne pour en coller un nouveau. Laisse l’**ID du compte ChatGPT** vide pour conserver celui qui est stocké, ou saisis celui de l’autre compte si le nouveau jeton appartient à un autre compte ChatGPT.

## Connecter un courtier d’abonnement

Les courtiers d’abonnement prennent en charge les abonnements Anthropic via Claude Code et les abonnements OpenAI ChatGPT via Codex. Ces identifiants servent aux agents de tâche et d’automatisation ; les chats nécessitent des identifiants d’accès direct à l’API, pour les [raisons expliquées plus haut](#utiliser-les-abonnements-dans-les-taches-pas-dans-le-chat).

| Fournisseur et agent | Variable cible |
| --- | --- |
| Anthropic · Claude Code | `CLAUDE_CODE_OAUTH_TOKEN` |
| OpenAI · Codex | `TALE_SUBSCRIPTION_TOKEN` |

À l’ajout des identifiants, choisis **Courtier d'abonnement** et demande à ton opérateur l’adresse du courtier et les paramètres d’authentification. Utilise une adresse qui ne fournit que les jetons du fournisseur choisi. Avec ton courtier, il s’agit par exemple de `/api/tokens/anthropic` ou de `/api/tokens/openai`.

Renseigne `$.tokens` dans **Chemin du tableau de jetons**, `access_token` dans **Champ du jeton** et la valeur du tableau ci-dessus dans **Variable d'environnement cible**. Sous **Avancé**, utilise `status` pour **Champ de statut**, `active` pour **Valeur de statut actif** et `expires_at` pour **Champ d'expiration**, et laisse **Marge de sécurité avant expiration (ms)** à sa valeur par défaut. Un courtier peut retenir lui-même un compte dont le jeton va bientôt être actualisé (`hold: "refresh"`) tant qu’un autre compte peut prendre le travail ; Tale l’utilise quand même si aucun autre compte disponible ne peut prendre l’exécution, par exemple pendant que les autres sont en pause après avoir atteint une limite de requêtes. Les chemins peuvent différer avec ton courtier. Un pool OpenAI doit aussi fournir l’`account_id` du fournisseur pour chaque jeton utilisable ; l’`id` propre au courtier est un identifiant de compte distinct.

Pour OpenAI, limite **Modèles autorisés** aux identifiants de modèles pris en charge par ton abonnement ChatGPT. Le catalogue de l’API OpenAI peut inclure des modèles auxquels cet abonnement ne donne pas accès.

Pour utiliser un modèle GPT-6 avec l’abonnement ChatGPT, enregistre les identifiants du courtier OpenAI, puis configure un [agent de projet](/fr/platform/projects/project-agents) en choisissant **Codex** sous **Environnement d'agent**. Sous **Modèle**, recherche l’identifiant du modèle, par exemple `gpt-6.1-sol`, et sélectionne l’entrée **OpenAI · Abonnement**. [Utiliser les modèles GPT-6](#utiliser-les-modeles-gpt-6) indique où chaque modèle fonctionne par ailleurs.

Choisis **Sélection du jeton** selon la répartition souhaitée pour les nouveaux tours d’agent :

- **Aléatoire**, le choix initial, donne à chaque compte utilisable la même probabilité à chaque sélection.
- **Premier utilisable** prend toujours le premier compte utilisable dans l’ordre du courtier. Ce choix établit un ordre de préférence, sans répartir le travail.
- **Round-robin** choisit le compte utilisable dont la dernière sélection est la plus ancienne. Tous les processus backend partagent cet historique pour l’organisation et les identifiants concernés, y compris lors de requêtes simultanées. L’ordre des réponses et les redémarrages du backend conservent cet historique ; des identifiants de compte stables chez le courtier le préservent aussi lors des changements de jetons. Cela répartit les sélections, sans garantir une consommation de jetons ou un nombre d’agents en cours identiques.

Enregistre les identifiants, puis lance une courte tâche ou automatisation avec le fournisseur et l’environnement d’agent correspondants. Vérifie que l’agent termine sa réponse. Si aucun compte n’est utilisable, demande à l’opérateur de vérifier l’autorisation des comptes, l’expiration et les actualisations prévues des jetons, ainsi que les quotas signalés. La [référence de configuration du courtier](/fr/self-hosted/configuration/providers#connecter-un-courtier-dabonnement) décrit les métadonnées facultatives, les valeurs par défaut et les solutions aux erreurs.

## Utiliser les modèles GPT-6

Le catalogue OpenAI comprend GPT-6 Astra (`gpt-6-astra`), GPT-6 Sol (`gpt-6-sol`), GPT-6 Luna (`gpt-6-luna`) et GPT-6.1 Sol (`gpt-6.1-sol`).

- Le **chat** propose les quatre via des identifiants OpenAI de type **Clé API** ou **Variable d'environnement**, y compris pour la sélection automatique du modèle. Astra et GPT-6.1 Sol n’appellent des tools que via l’API Responses d’OpenAI : Tale les interroge donc par cette API. GPT-6 Sol et Luna n’acceptent les tools du chat qu’avec le raisonnement désactivé : le sélecteur ne propose donc pas de niveau d’**Effort de raisonnement** pour eux.
- Les **agents de projet et les automatisations** n’exécutent Astra et GPT-6.1 Sol que sur **Codex**, l’environnement qui parle l’API Responses, avec des identifiants par clé API, variable d’environnement ou abonnement ChatGPT. Le sélecteur de modèle ne les propose pour aucun autre environnement.

## Configurer Azure ou une adresse propre au compte

Azure OpenAI demande une **URL de l'endpoint**, généralement `https://<resource>.openai.azure.com/openai/v1`. Les identifiants appartiennent à cette ressource. Les identifiants de modèle Azure sont les noms de déploiement définis dans la ressource : saisis-les dans la liste **Modèles autorisés**. Sans catalogue, laisser cette liste vide ne rend aucun modèle disponible.

Utilise les adresses et identifiants documentés par le fournisseur. Le nom affiché sur une page commerciale n’est pas forcément celui que son API accepte.

## Définir un fournisseur personnalisé

Une organisation peut connecter un endpoint absent du catalogue livré : un serveur de modèles auto-hébergé comme vLLM ou Ollama, ou une passerelle interne qui parle l’API OpenAI ou Anthropic. Choisis **Ajouter des identifiants**, puis **Fournisseur personnalisé**, l’entrée fixée sous le catalogue :

1. Saisis un **Nom du fournisseur**. Il nomme le fournisseur et cet identifiant ; le nom technique du fournisseur en est dérivé.
2. Choisis le **Format d'API** que parle l’endpoint et saisis son **URL de base**, la racine d’API à laquelle la plateforme ajoute ses chemins. Un hôte public exige `https`. Pour une passerelle comme Bifrost ou LiteLLM, la racine d’API se termine généralement par `/v1` (`https://gateway.example.com/v1`) ; l’adresse de son tableau de bord est une page web, pas l’API.
3. Sous **Modèles**, garde **Découvrir depuis l'endpoint** pour lire la liste `/models` du serveur avec cette clé, ou choisis **Saisir les ID de modèles** et indique les ID exacts dans **Modèles autorisés** si l’endpoint ne sait pas lister ses modèles.
4. Renseigne la **Clé API** (ou la variable d’environnement), puis choisis **Ajouter**.

Avant l’ajout, **Lister les modèles** lit la liste `/models` de l’endpoint avec la clé API saisie, sans rien enregistrer, et propose les modèles listés dans **Modèles autorisés**. Une passerelle qui ne liste ses modèles que pour une clé, comme Bifrost avec des clés virtuelles, répond ici avec les modèles que cette clé peut utiliser. Si la liste est refusée, la boîte de dialogue indique si une clé a été envoyée : sans clé, l’endpoint en exige une ; avec une clé, il a refusé cette clé. Dès que l’URL de base et la clé sont saisies, la liste se charge d’elle-même quand tu arrêtes de taper, une fois par adresse et par clé ; **Lister les modèles** la relit. À l’ajout du fournisseur, ses modèles se chargent avec la nouvelle clé : la ligne et les sélecteurs de modèles les proposent sans **Vérifier les modèles**.

La ligne de l’identifiant affiche désormais le fournisseur avec le badge **Personnalisé**, et le fournisseur apparaît avec le même badge dans le catalogue d’**Ajouter des identifiants** ; le choisir là ajoute un autre identifiant pour lui. Une adresse privée ou de boucle locale exige en plus l’autorisation des hôtes privés dans le déploiement ; c’est l’opérateur qui la définit, et enregistrer l’identifiant ne l’accorde pas. Demande à l’opérateur de préparer l’accès réseau et la politique du déploiement, puis suis [Connecter un serveur de modèles local](/fr/tutorials/admin/connect-local-provider). Si des agents de programmation utiliseront le fournisseur, teste aussi une session d’agent : leur trafic passe par une passerelle distincte qui doit aussi disposer de l’accès réseau et faire confiance au certificat.

Une passerelle liste souvent les modèles des fournisseurs qu’elle achemine sans préciser ce que chacun prend en charge. Pour un tel modèle, Tale reprend ce que son propre catalogue de modèles sait de lui : s’il lit les images, s’il utilise des outils et si son effort de raisonnement se règle. Sa fenêtre de contexte et la longueur maximale de ses réponses en viennent aussi lorsque la liste ne les indique pas. Pour les ID de modèles que tu as saisis toi-même, Tale ne reprend de son catalogue que ces deux tailles. Une fenêtre de contexte que personne n’indique est supposée contenir 128 000 tokens. Un modèle que Tale ne connaît pas est proposé avec les outils et sans entrée d’image : il apprend qu’une image est jointe, mais ne la voit pas. Un modèle dont le nom indique qu’il crée des images, comme `gemini-3.1-flash-image`, est reconnu comme modèle d’images même quand Tale ne le connaît pas. Un modèle d’embedding, vocal ou d’image que Tale reconnaît n’est pas proposé dans le chat. Un modèle d’embedding est proposé à la place pour la recherche de connaissances, sous **Paramètres > Résidence des données > Modèle d’embedding**, et un modèle d’images pour la [génération d’images](/fr/platform/admin/governance/content-models#let-agents-generate-images), sous **Paramètres > Gouvernance > Modèles**. Tale ne lit aucune largeur des vecteurs dans la liste de modèles d’une passerelle : quand tu y choisis un modèle d’embedding, Tale ne remplit la largeur que si son propre catalogue la donne pour ce modèle, par exemple 1536 pour `openrouter/qwen/qwen3-embedding-8b`.

Pour un modèle OpenAI dont OpenAI ne sert les tools avec raisonnement que via son API Responses, comme GPT-5.6 Luna, le chat utilise l’API Responses de la passerelle (`/responses` sous l’URL de base). Une passerelle qui reconvertit la réponse d’un tel modèle en Chat Completions peut perdre les paramètres que le modèle transmet à un tool ; une étape comme la lecture d’une page web échoue alors faute d’adresse. Si la passerelle n’a pas d’API Responses ou n’y autorise pas la clé, le chat utilise Chat Completions à la place. Si un autre modèle de la passerelle appelle un tool et que ses paramètres arrivent vides, le chat envoie ensuite les requêtes de ce modèle via l’API Responses.

Une passerelle peut aussi refuser de créer des images via son API d’images pour un modèle qu’elle n’atteint que par le chat, comme le fait Bifrost pour les modèles d’images qu’il achemine vers OpenRouter. Tale demande alors l’image au même modèle via Chat Completions, et fait de même quand l’API d’images répond sans aucune image ; si les deux réponses sont facturées, les deux sont comptabilisées. Une fois le modèle servi via Chat Completions, Tale passe d’abord par là pendant une journée au plus. Bifrost transmet une telle image à partir de la version 2.4.0 ; un Bifrost plus ancien la supprime, et la demande d’image échoue en indiquant que le modèle a répondu sans image. **Automatique** ne choisit jamais le modèle d’images d’une passerelle ; pour en utiliser un, sélectionne-le sous la génération d’images.

Dans le menu de la ligne, **Vérifier les modèles** relit la liste de modèles de l’endpoint avec la clé de cet identifiant, qu’il soit par défaut ou non, activé ou non ; dans **Modifier les identifiants**, **Lister les modèles** fait de même avant l’enregistrement, **Modifier les identifiants** change, à côté du nom, l’URL de base, le format d’API et la source des modèles, et **Supprimer** retire l’identifiant. Lors de la modification, **Enregistrer** change le fournisseur et l’identifiant ensemble : un nom déjà utilisé ou une version périmée est refusé avant toute modification. Si quelqu’un a enregistré le fournisseur ou cet identifiant après que tu as ouvert la boîte de dialogue, ton enregistrement est refusé au lieu d’écraser sa modification ; rouvre la boîte de dialogue pour charger les réglages actuels. Supprimer le dernier identifiant d’un fournisseur retire aussi le fournisseur lui-même ; la boîte de dialogue le dit avant. Chaque version enregistrée de la définition reste dans l’historique de configuration de l’organisation. Ce que le formulaire ne couvre pas, comme un endpoint pour les agents de programmation, se règle dans le fichier de définition que décrit le [guide de configuration des fournisseurs](/fr/self-hosted/configuration/providers).

Si la connexion est interrompue pendant l’enregistrement, le résultat peut être incertain. Recharge la page et vérifie les réglages du fournisseur et l’identifiant avant de réessayer : une erreur de connexion ne signifie pas que les modifications ont été annulées.

## Définir le choix par défaut et l’accès aux modèles

Sélectionne **Définir par défaut** dans le menu d’une ligne. Chaque fournisseur a un seul choix par défaut ; en sélectionner un autre déplace le badge. Des identifiants désactivés ne peuvent pas devenir le choix par défaut. En son absence, l’appelant doit nommer les identifiants à utiliser.

La liste **Modèles autorisés** limite seulement les identifiants concernés. [Modèles](/fr/platform/admin/governance/content-models) définit les modèles par défaut et les règles d’accès des personnes, équipes et rôles pour tous les fournisseurs. Les deux restrictions s’appliquent : élargir une liste ne contourne pas l’autre.

La section **Environnements d'agent**, sous le tableau, est en lecture seule. Elle présente les modèles et abonnements disponibles pour chaque environnement d’agent. Modifie les identifiants au-dessus pour changer cette configuration. Un environnement d’agent est signalé **En échec récemment** quand au moins la moitié de ses exécutions des 30 dernières minutes ont échoué, à partir de trois exécutions. Si Tale ne peut pas le vérifier, un avis au-dessus de la liste l’indique, avec **Réessayer**.

## Résoudre un modèle absent ou en échec

- S’il manque un choix par défaut, sélectionne les identifiants actifs prévus et définis-les par défaut.
- Si le catalogue n’a pas pu être chargé, utilise **Actualiser les catalogues** et examine le résultat du fournisseur. Les catalogues distants sont mis en cache ; les catalogues intégrés évoluent avec la plateforme, sauf leurs prix, que Tale [relève chez OpenRouter une fois par jour](/fr/platform/admin/governance/usage-analytics#openrouter-prices).
- Si la page indique **Impossible de charger les fournisseurs.**, ou si le tableau des identifiants affiche une erreur à la place de ses lignes, Tale n’a pas pu les lire ; rien n’a été supprimé. Sélectionne **Réessayer**. Tant que les fournisseurs ne peuvent pas être lus, **Ajouter des identifiants** affiche le même message au lieu du catalogue.
- Si la ligne d’un fournisseur personnalisé indique **Catalogue de modèles indisponible** parce que l’URL de base a répondu par une page web ou ne fournit aucune liste de modèles, l’URL de base n’est pas la racine de l’API. Corrige-la avec **Modifier les identifiants** ; pour la plupart des passerelles, elle se termine par `/v1`.
- Si la ligne ou le résultat d’**Actualiser les catalogues** indique que l’endpoint était injoignable, exige une clé API, a refusé la clé API ou a répondu par une erreur serveur, les indications du serveur suivent entre parenthèses, comme le statut HTTP, si la requête a envoyé une clé, ou l’erreur de connexion. Vérifie que l’endpoint fonctionne et que ce déploiement peut le joindre ; si l’endpoint exige une clé et qu’aucune n’a été envoyée, donne au fournisseur un identifiant par défaut avec sa clé ; s’il a refusé la clé, remplace la clé des identifiants par défaut du fournisseur ; ou, après une erreur serveur, actualise plus tard. Tout autre échec indique seulement que la liste des modèles de l’endpoint est indisponible ; les journaux du backend en donnent la cause sur une ligne qui commence par `[catalog]`.
- Si la ligne indique que tu vois la liste fournie avec Tale ou la dernière liste chargée, la liste à jour du fournisseur n’a pas pu être chargée. Les modèles affichés restent disponibles, mais des modèles plus récents peuvent manquer. Corrige la cause indiquée dans la ligne, puis sélectionne **Actualiser les catalogues**.
- Si un modèle manque, vérifie la liste des modèles autorisés et les règles de l’organisation. Sans catalogue, vérifie les identifiants exacts des modèles.
- Si une requête est refusée, vérifie l’activation des identifiants, les droits du compte fournisseur, l’adresse et le quota fournisseur avant de modifier les règles des modèles.

## Renouveler ou retirer des identifiants

Utilise l’action de remplacement de la ligne pour changer le secret en conservant le nom et les références. **Désactiver** suspend les identifiants sans retirer leur configuration ; **Activer** les remet en service. Vérifie le remplacement avec le modèle prévu.

<Warning>

Supprimer des identifiants retire l’accès aux appelants qui en dépendent. Migre-les d’abord. Si tu supprimes le choix par défaut, désigne son remplacement pour que les appels sans sélection explicite puissent encore fonctionner. Les identifiants que le modèle d’embedding de la recherche de connaissances utilise — ceux choisis sous **Paramètres > Résidence des données > Modèle d’embedding**, ou le dernier identifiant par défaut actif de ce fournisseur — ne peuvent pas être supprimés : la boîte de dialogue nomme la dépendance et Tale refuse la suppression. Choisis d’abord d’autres identifiants pour le modèle d’embedding.

Supprimer le dernier identifiant actif d’un fournisseur fait aussi cesser l’offre de ses modèles. Si des paramètres les nomment encore — modèles par défaut, accès aux modèles, modèle pour les images, modèle de transcription audio, génération d’images, agent standard ou agents de projet —, la boîte de dialogue de suppression les liste. La suppression a tout de même lieu et laisse ces paramètres tels quels ; choisis ensuite d’autres modèles pour eux (voir [Modèles](/fr/platform/admin/governance/content-models)).

</Warning>
