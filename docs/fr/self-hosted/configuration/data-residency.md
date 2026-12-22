---
title: Choisir et déplacer les stockages
description: Distingue les stockages par défaut de ceux d’une organisation, configure les connexions et prépare la migration des données existantes.
---

Choisis le stockage de trois catégories : enregistrements applicatifs, connaissances recherchables et fichiers d’origine. Déplacer l’une ne déplace pas les autres. Le stockage ne détermine pas non plus où un fournisseur de modèles ou un connector traite une requête ; inclus ces destinations dans ton évaluation de résidence.

## Choisir la portée du changement

| Stockage | Paramètre du déploiement | Paramètre propre à une organisation |
| --- | --- | --- |
| Base applicative : utilisateurs, chats, exécutions et audit | `DATABASE_URL` | Aucun réglage de base applicative distincte sur cette page. |
| Base de connaissances : texte extrait, embeddings, index et contenu web | `KNOWLEDGE_DATABASE_URL` | **Paramètres > Résidence des données > Base de connaissances** |
| Fichiers d’origine : documents, pièces jointes, audio et médias générés | `OBJECT_STORE_*` | **Paramètres > Résidence des données > Stockage d'objets** |

Le stack fourni place `tale_app` et `tale_knowledge` dans un service Postgres tout en gardant deux bases distinctes. D’autres installations utilisent des services séparés. Les valeurs d’environnement générées choisissent les connexions par défaut ; un processus applicatif démarré seul ne crée pas des identifiants de stockage objet valides.

Les modifications d’organisation demandent les droits Admin ou Propriétaire. Sans connexion propre, Tale utilise le stockage par défaut et conserve l’isolation par organisation. Une connexion de connaissances configurée mais invalide échoue au lieu de basculer silencieusement vers une autre base.

## Préparer une base externe

Prépare base et identifiants avant de modifier Tale. La base applicative exige un rôle autorisé à appliquer ses migrations de schéma. La base de connaissances demande `vector` ; `pg_search` active la partie BM25 de la recherche hybride. Avec pgvector seul, la recherche vectorielle fonctionne sans cette composante par mots-clés. Tale crée schémas et tables de connaissances, mais n’installe pas d’extensions sur ta base.

Utilise une connexion Postgres directe ou compatible avec les sessions. Le pooling par transaction ne convient pas aux verrous de session, à `LISTEN` et aux requêtes préparées du stack. Pour `sslmode=verify-ca` ou `verify-full`, fournis les racines PEM requises via `POSTGRES_CA_FILE` et monte le fichier dans les rôles backend. Vérifie réseau et permissions depuis l’environnement de déploiement.

Avant la bascule, décide comment transférer les données applicatives ou connaissances existantes et prends des sauvegardes coordonnées. Enregistrer une connexion change seulement la destination des opérations suivantes ; cela ne copie pas les anciennes lignes et ne réindexe pas automatiquement les documents.

## Modifier les valeurs par défaut

Modifie `.env`, puis déploie ou recrée les services backend concernés. `docker compose restart` garde l’ancien environnement. Si tu déplaces les deux bases hors du service fourni, conserve son ancien volume jusqu’à l’acceptation des nouveaux stockages et du plan de reprise.

Pour le stockage objet par défaut, le backend synchronise `default/object-storage/connection.json` et son fichier de secrets depuis l’environnement au démarrage. Le résultat distingue `seeded`, `reconciled`, `skipped` si les identifiants manquent et `ignored` pour un fichier géré par l’opérateur. Avec `"managedBy": "operator"`, tu prends la responsabilité du fichier à la place de cette synchronisation.

Changer le bucket ou le point d’accès par défaut ne copie pas les objets existants. Transfère-les avec les outils du stockage en conservant clés et métadonnées nécessaires, puis coordonne la bascule avant de retirer l’ancien stockage. Bases et buckets externes ne sont pas couverts par les snapshots de volumes CLI. Mets à jour les procédures de [Sauvegardes et restauration](/fr/self-hosted/operate/backups-and-restore) lors du changement.

## Connecter la base de connaissances d’une organisation

1. Ouvre **Paramètres > Résidence des données** dans l’organisation cible et renseigne **Base de connaissances** : hôte, port, base, utilisateur, mode SSL et mot de passe.
2. Choisis **Tester la connexion**. Le test vérifie d’abord les champs comme **Enregistrer** et signale un hôte, une base de données ou un utilisateur manquant sous son champ au lieu de s’exécuter. Vérifie accès et extensions ; une connexion réussie ne prouve pas que l’ancien corpus a migré.
3. Enregistre lorsque la destination et le plan de transfert sont prêts. Les requêtes suivantes utilisent la connexion choisie sans redémarrage de conteneur.
4. Indexe un document contrôlé, cherche une expression connue et vérifie que les contenus antérieurs nécessaires restent disponibles.

Les fichiers se trouvent sous `$TALE_CONFIG_DIR/<orgSlug>/knowledge/` : `connection.json`, `connection.secrets.json` et `embedding.json`. Les secrets utilisent SOPS lorsqu’une clé age est configurée. Supprimer la connexion rétablit le routage par défaut ; les données externes restent en place, mais ne sont plus accessibles par la connexion retirée.

### Adapter le modèle d’embedding au corpus {#le-modele-dembedding-de-lorganisation}

Dans **Modèle d’embedding**, choisis fournisseur et identifiants enregistrés, puis le modèle. **Modèle** liste les modèles d’embedding que porte le catalogue du fournisseur et remplit la largeur des vecteurs indiquée par le catalogue. Tale ne lit aucune largeur dans une liste de modèles qu’il récupère directement auprès de l’endpoint, comme celle d’une passerelle. Tale la remplit pour un modèle listé seulement si son propre catalogue la donne pour ce modèle précis, sous le même nom ou précédé du fournisseur du catalogue, comme le nomment les passerelles : `openrouter/qwen/qwen3-embedding-8b` et `openai/text-embedding-3-small` reçoivent 1536. Pour tout autre modèle listé, saisis la largeur que produit le modèle. Un fournisseur qui ne propose aucun modèle d’embedding, comme Anthropic, ne peut pas être retenu : la ligne affiche **Ne propose pas d’embeddings**, et tu choisis un autre fournisseur. Lorsque Tale ne connaît aucune largeur de vecteurs pour le fournisseur, saisis le tag du modèle (pour Azure OpenAI, le nom de ton déploiement) et la largeur des vecteurs que ce modèle produit. C’est le cas d’un fournisseur livré dont le catalogue ne liste aucun modèle d’embedding, d’un fournisseur défini par ton organisation dont la liste de modèles n’en contient aucun, et d’Azure OpenAI, dont les déploiements portent tes propres noms. La [déclaration `embedding`](/fr/self-hosted/configuration/providers#ce-quun-connecteur-declare) du fournisseur départage les deux cas, et l’enregistrement refuse un fournisseur déclaré sans embeddings, quelle que soit la voie de la requête. Si Tale ne peut pas vérifier les déclarations, la section le signale et propose **Réessayer** ; tant que la vérification n’a pas répondu, aucun modèle ne peut être choisi. Une URL de base facultative sélectionne un point d’accès compatible OpenAI. Sans modèle configuré, l’indexation et la recherche de connaissances ne peuvent pas fonctionner normalement.

Une base de connaissances stocke des vecteurs de largeur 256, 384, 512, 768, 1024, 1536, 2048, 3072 ou 4096 et garde chaque largeur à part des autres. Les organisations qui partagent une base peuvent donc utiliser des modèles de largeurs différentes, et une largeur hors de cette liste ne peut pas être enregistrée. Au-delà de 2000, la recherche vectorielle ne dispose d’aucun index et ralentit à mesure que le corpus grandit.

Lorsque tu enregistres un autre modèle, Tale remet en file d’attente les documents et les e-mails déjà indexés, et chacun reçoit de nouveaux vecteurs du nouveau modèle, ce qui sollicite à nouveau le fournisseur d’embeddings pour l’ensemble. Tale retient quel modèle a produit les vecteurs de chaque document et compare le nom et la largeur des vecteurs du modèle : un modèle d’une autre largeur compte comme un changement, tout comme un autre modèle de même largeur. Les noms comptent tels qu’ils sont enregistrés : `text-embedding-3-small` et `openai/text-embedding-3-small` sont deux modèles. Enregistrer le même modèle sous le même nom via un autre fournisseur, comme une seconde passerelle, laisse les documents tels quels. Tant qu’un document attend dans la file, la recherche le trouve encore par ses mots, et la recherche par le sens le retrouve dès qu’il a ses nouveaux vecteurs. Enregistrer un autre modèle demande que la base de connaissances réponde : sinon l’enregistrement est refusé, et tu enregistres à nouveau dès qu’elle répond. Tale analyse aussi de nouveau les sites web de l’organisation, ce qui donne à leurs pages des vecteurs à une nouvelle largeur. À largeur égale, une page garde ses vecteurs jusqu’à ce que son texte change : après le passage à un autre modèle de même largeur, elle garde donc ceux de l’ancien modèle, et la recherche par le sens peut la manquer jusque-là.

`embedding.json` accepte `minSimilarity`, le seuil du volet vectoriel de la recherche de l’assistant ; sa valeur par défaut est `0.45`. Le formulaire conserve ce réglage du fichier sans proposer de champ. Ajuste-le avec des requêtes représentatives. La recherche REST n’applique un seuil que si la requête en fournit un ; ce n’est pas une limite universelle pour toutes les recherches.

### Doser les requêtes vers un serveur d’embedding auto-hébergé {#capacite-du-serveur-dembedding}

Deux autres réglages facultatifs de `embedding.json` décrivent la charge que le serveur d’embedding peut absorber. Définis-les lorsque tu exploites ce serveur toi-même, par exemple un serveur de modèles sur ton propre matériel qui calcule une requête à la fois et met les autres en file d’attente. Comme `minSimilarity`, ils n’existent que dans le fichier : le formulaire des paramètres les conserve à l’enregistrement, et la CLI les déclare dans la ressource `knowledge-embedding`.

- `maxConcurrentRequests` (de 1 à 64, 3 par défaut) fixe le nombre de requêtes d’embedding que Tale garde en cours en même temps vers ce modèle pour l’organisation. L’indexation des documents, celle des e-mails reçus, les explorations de sites web et les recherches partagent cette limite. Les requêtes suivantes attendent dans leur ordre d’arrivée, mais une recherche passe devant les lots d’indexation en attente. Chaque processus Tale compte séparément : l’API et chaque réplique de worker peuvent donc chacune atteindre la limite. Une valeur plus basse s’applique aussitôt, une valeur plus haute une fois terminées les requêtes lancées sous l’ancienne. Sur un serveur qui calcule une requête à la fois, une valeur plus élevée n’ajoute aucune charge ; elle allonge seulement l’attente de chaque requête.
- `minTokensPerSecond` (tout nombre positif) est le débit le plus bas auquel le serveur calcule les embeddings de ce modèle sous sa charge habituelle. Mesure-le pendant que d’autres traitements tournent sur le même matériel, comme un modèle de chat, mais sans compter le temps qu’une requête passe à attendre derrière d’autres requêtes. Tale ajoute lui-même ce temps d’attente.
- `maxTokensPerMinute` et `maxRequestsPerMinute` (nombres entiers) dosent ce que Tale envoie à ce modèle en une minute, pour l’organisation dans chaque processus Tale. Règle-les sur les limites par minute d’un fournisseur hébergé, comptées par compte fournisseur sur tous les déploiements qui partagent la clé : un lot d’indexation qui dépasserait une limite attend qu’une part suffisante de la dernière minute soit écoulée, si bien qu’une exploration de centaines de pages est dosée au lieu d’être refusée par des `429`. Tale estime les tokens d’après les caractères, en comptant large, respecte aussi un soixantième de chaque limite à l’intérieur de chaque seconde – un fournisseur applique sa valeur par minute à la seconde également – et dimensionne chaque requête pour tenir dans cette seconde. Un `429` que le fournisseur renvoie malgré tout suspend toutes les requêtes de l’organisation vers ce modèle et est réessayé à l’échelle de la minute ; une recherche n’est freinée par aucun des deux. Alibaba Cloud Model Studio autorise par exemple 1 800 requêtes et 1 000 000 de tokens par minute pour text-embedding-v4.

```json
{
  "providerSlug": "local-embedding",
  "model": "example-embedding",
  "dimensions": 1024,
  "baseUrl": "https://embeddings.example.internal/v1",
  "maxConcurrentRequests": 2,
  "minTokensPerSecond": 800,
  "maxTokensPerMinute": 1000000,
  "maxRequestsPerMinute": 1800
}
```

Chaque requête d’embedding a un plafond : 15 minutes pour l’indexation et 5 minutes pour une recherche, qu’une réponse du chat attend. Sans `minTokensPerSecond`, Tale ne peut pas savoir combien de temps la file d’attente du serveur peut durer ; une requête peut donc utiliser tout son plafond. Avec ce réglage, Tale accorde à chaque requête le temps nécessaire au travail qui peut la précéder ou l’accompagner sur le serveur, en plus du sien. Ce travail comprend les tokens de la requête elle-même, estimés largement à partir de ses caractères, les autres requêtes que ce processus Tale peut avoir en cours, et `maxConcurrentRequests` autres venant d’autres clients. Tale compte chacune de ces requêtes comme au moins un lot complet de 64 textes de 1 024 tokens chacun, divise le total par `minTokensPerSecond` et ajoute 50 %, sans jamais accorder moins de 60 secondes ni plus que le plafond. Avec l’exemple ci-dessus, un lot complet de texte ordinaire dispose d’environ huit minutes et une recherche de son plafond de cinq minutes. Une recherche s’arrête aussi au bout de cinq minutes au total, attente d’une place libre comprise. Si le serveur est partagé par plus de clients qu’un seul autre processus Tale avec la même limite, indique un débit plus bas.

Une requête dont le délai a expiré n’est pas renvoyée aussitôt : le serveur l’avait depuis le début, et la répéter ne ferait qu’allonger sa file d’attente. Une connexion refusée, une limite de débit ou une erreur du serveur est relancée après une pause qui s’allonge à chaque tentative, ou après la pause qu’un serveur chargé demande avec `Retry-After`, d’au plus une minute. Si un serveur demande une pause plus longue, Tale le laisse tranquille. Si l’un des lots d’une requête en plusieurs lots échoue, par exemple pour une longue page web, Tale annule les autres lots, en cours ou en attente, pour que le serveur cesse de les calculer.

L’indexation d’un document dispose d’au plus 15 minutes par tentative. Quand un gros document ou une longue file d’attente demande davantage, la tentative s’arrête à cette limite et annule sa requête en cours ; une requête dont le délai expire met aussi fin à la tentative. La tentative suivante commence après une pause qui s’allonge à chaque fois et reprend après les fragments déjà enregistrés. Si un document n’est toujours pas terminé après six tentatives, il apparaît en échec ; **Relancer l'indexation** reprend alors à partir des fragments enregistrés.

## Connecter le bucket d’une organisation

1. Prépare un bucket compatible S3 et les permissions objet nécessaires. Configure CORS pour les véritables origines du navigateur et les méthodes requises `GET`, `PUT` et `HEAD`.
2. Dans **Stockage d'objets**, saisis région, point d’accès si nécessaire, bucket, préfixe de clé facultatif et identifiants. Utilise l’adressage path-style si ton stockage le demande.
3. Lance **Tester la connexion**, puis enregistre. Une région ou un bucket manquant, ou une valeur qui dépasse la longueur maximale d’un champ, est signalé sous son champ avant tout envoi. Le test serveur écrit, lit et supprime un objet de test ; il ne teste pas CORS dans le navigateur.
4. Envoie et télécharge un fichier contrôlé dans le navigateur avant de compter sur la nouvelle connexion.

Les nouveaux imports utilisent le bucket de l’organisation. Les anciens fichiers du stockage par défaut peuvent rester accessibles grâce aux références mixtes ; connecter le bucket ne suffit donc pas à relocaliser l’historique. La configuration réside dans `$TALE_CONFIG_DIR/<orgSlug>/object-storage/connection.json` et `connection.secrets.json`.

Supprimer la connexion envoie les nouveaux imports vers le stockage par défaut. Les objets existants restent dans le bucket de l’organisation ; Tale ne pourra les relire qu’après rétablissement de la connexion.

Un point d’accès sur un réseau privé, comme un NAS à `192.168.1.20`, est refusé avec `PRIVATE_HOST_BLOCKED` quand tu testes ou enregistres la connexion, sauf si l’opérateur définit `TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1` dans l’environnement du backend et recrée les services du backend. La vérification lit l’adresse telle qu’elle est écrite : un nom qui se résout seulement en adresse privée la passe, et sous Docker le pare-feu sortant du backend rejette alors la connexion, ce que ce même réglage lève aussi. Pour un stockage dont aucune autorité publique n’a signé le certificat, le backend doit faire confiance à ce certificat : mets son base64 dans `TALE_EXTRA_CA_CERTS_B64`, ou monte le fichier PEM et nomme-le dans `NODE_EXTRA_CA_CERTS`. Le backend lui fait alors confiance pour toute connexion TLS sortante : utilise le certificat propre du stockage ou une autorité privée, jamais un lot de certificats étendu ([Utiliser un NAS Synology avec Tale](/fr/self-hosted/configuration/synology-nas#nas-certificate) donne les étapes). Les navigateurs envoient et téléchargent par des URLs présignées ; le stockage doit donc aussi leur être joignable au point d’accès pour lequel Tale signe : celui que tu enregistres pour le bucket d’une organisation, et `OBJECT_STORE_PUBLIC_ENDPOINT` pour la valeur par défaut du déploiement (voir la [référence des variables d’environnement](/fr/self-hosted/configuration/environment-reference#store-dobjets)). Pour un NAS Synology, [Utiliser un NAS Synology avec Tale](/fr/self-hosted/configuration/synology-nas) indique ce que DSM peut fournir et ce qu’il ne peut pas fournir.

### Déplacer les fichiers existants

Après avoir enregistré le bucket, utilise **Déplacer les fichiers existants** dans la même section. Examine l’aperçu proposé, confirme le déplacement et suis sa progression. Garde la connexion stable jusqu’à la fin.

Le rattrapage parcourt les documents référencés et leur historique, fichiers importés, audio synthétisé et transcriptions vidéo de cette organisation. Il copie chaque objet avec son type de contenu, vérifie sa taille à destination, puis supprime la source. Les clés restent identiques et une copie déjà vérifiée peut être terminée après interruption. Il s’agit d’un déplacement, pas d’une sauvegarde supplémentaire ni d’un contrôle cryptographique du contenu.

La destination doit différer du stockage par défaut. En cas d’échec, examine dernière erreur et progression avant de lancer un autre passage. Conserve les deux stockages jusqu’à vérification du résultat et du téléchargement d’anciens fichiers représentatifs. [Secrets avec SOPS](/fr/self-hosted/configuration/secrets-with-sops) explique la protection des fichiers de connexion.

## Garder les prompts sur des endpoints dans l’UE {#eu-processing}

L’endroit où tu exécutes Tale ne décide pas du lieu où un modèle traite un prompt : c’est l’endpoint qu’appelle chaque fournisseur qui en décide. Quand **Traiter les prompts uniquement dans l'UE/EEE** est activé, Tale n’envoie un appel de modèle qu’à l’endpoint dans l’UE d’un fournisseur ou à un hôte que tu as confirmé. [Traiter les prompts uniquement dans l’UE/EEE](/fr/platform/admin/governance/content-models#eu-processing) décrit l’interrupteur, et [Garder les prompts sur des endpoints dans l’UE](/fr/cloud/data-residency#eu-processing) montre où chaque type d’endpoint traite un prompt et où un refus apparaît.

Un serveur de modèles que tu exploites traite un prompt là où il s’exécute : ne confirme son hôte que s’il s’exécute dans l’UE/EEE. Un proxy ou un routeur transmet le prompt ; ne le confirme donc que s’il s’exécute dans l’UE/EEE et que chaque service vers lequel il le transmet y traite aussi les prompts.

La politique de l’organisation se trouve dans `$TALE_CONFIG_DIR/<orgSlug>/governance/model-access.yml`, sous le type `model_access`. La page Modèles modifie ce même fichier. Sans ce fichier, ou sans `euProcessing` dans celui-ci, l’interrupteur est désactivé :

```yaml
enabled: false
mode: blocklist
rules: []
euProcessing:
  enabled: true
  hosts:
    - llm.example.internal
    - my-resource.openai.azure.com
```

- `euProcessing.enabled` active la règle quel que soit le `enabled` propre à la politique, qui régit les règles d’autorisation et de blocage des modèles.
- `hosts` liste jusqu’à 100 hôtes confirmés, chacun tel qu’il figure dans l’URL de base de son fournisseur : un nom d’hôte en minuscules, une adresse IPv4 ou une adresse IPv6 entre crochets, sans schéma, port, chemin ni caractère générique.
- Un hôte d’OpenRouter, d’OpenAI ou de Mistral autre que son endpoint dans l’UE reste refusé même s’il figure dans la liste, et la page Modèles ne l’enregistre pas.
- Tale lit le fichier à chaque appel de modèle : une modification s’applique donc dès l’appel suivant, sans redémarrage. Tant que le fichier ne peut pas être lu ou ne respecte pas son schéma, chaque appel de modèle de l’organisation est refusé, que l’interrupteur soit activé ou non, les sélecteurs de modèle n’en proposent aucun, et le backend journalise que la politique d’accès aux modèles ne peut pas être lue.

Un refus est consigné dans le [journal d’audit](/fr/platform/admin/governance/audit-logs) comme **Accès au modèle refusé**. L’interrupteur ne couvre pas encore le sélecteur du modèle qui lit les images. Pour voir où une réponse a été traitée, choisis **Afficher les informations** sous celle-ci et lis **Région** dans **Informations sur le message**, comme l’explique [Voir comment une réponse a été produite](/fr/platform/chat/basics#reply-details).
