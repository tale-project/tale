---
title: Exécuter les sandboxes sur tes propres appareils
description: Connecte une machine Linux ou macOS pour que les sandboxes des agents et des automatisations de ton organisation s’y exécutent, dans Docker ou directement sur la machine.
---

Un appareil est une machine que tu connectes à ton organisation pour que ses sandboxes s’y exécutent au lieu du serveur Tale : un poste de travail inutilisé, un serveur de build ou un Mac qui a de la capacité à partager. Les Propriétaires et Admins ajoutent et retirent des appareils dans **Paramètres > Sandboxes**. Les Développeurs voient la liste.

## Vérifier ce dont la machine a besoin

- Linux sur x86_64 ou arm64, ou macOS sur Apple Silicon ou Intel.
- Docker, sauf si l’appareil exécute ses sandboxes [directement sur la machine](#raw-devices) : Docker Engine 24.0 ou une version ultérieure sous Linux ; Docker Desktop, OrbStack ou Colima sous macOS. Si Docker manque, la CLI Tale propose de l’installer. Les couches des images Tale sont compressées en zstd, ce que les moteurs plus anciens ne savent pas télécharger : `tale sandbox connect` et `tale sandbox update` refusent donc un moteur plus ancien avant d’utiliser la commande de connexion ou de télécharger quoi que ce soit.
- Un accès HTTPS sortant vers ton site Tale. C’est l’appareil qui se connecte à Tale ; rien ne doit joindre la machine depuis l’extérieur, donc cela fonctionne aussi derrière un routeur ou un pare-feu.
- De l’espace disque pour les images de sandbox, plusieurs gigaoctets, et pour les espaces de travail qu’il accueillera.

Par défaut, un appareil exécute une sandbox pour deux processeurs et pour 4 Gio de mémoire que Docker peut utiliser, jusqu’à 16 à la fois, car chaque sandbox d’agent reçoit 2 processeurs et 4 Gio. Tu peux choisir un autre nombre au moment de connecter la machine.

Ce nombre est un plafond. Avant de démarrer une sandbox, l’appareil vérifie aussi la mémoire disponible sur l’hôte et l’espace disque libre pour les espaces de travail. Une place libre ne suffit donc pas toujours à accueillir une sandbox de plus.

<Warning>

Un appareil exécute le travail de ton organisation. Les espaces de travail des agents, les fichiers qu’ils traitent et les identifiants de courte durée qu’une tâche utilise passent par la machine, et toute personne disposant d’un accès administrateur à celle-ci peut les lire. Ne connecte que des machines que tu contrôles et auxquelles tu fais autant confiance qu’au serveur Tale. À l’inverse, le site Tale décide de ce qui s’exécute sur l’appareil, y compris les mises à jour qu’il installe de lui-même : ne connecte une machine qu’à un site Tale auquel tu la confies.

</Warning>

## Ajouter un appareil

<Steps>

<Step title="Copier la commande">

Ouvre **Paramètres > Sandboxes** et choisis **Ajouter un appareil** dans la section **Appareils**. Sous **Installer et connecter**, choisis **Copier la commande**.

La commande ne fonctionne qu’une fois, dans l’heure. Elle contient un jeton à usage unique que la machine échange contre ses propres identifiants.

<Frame caption="Ajouter un appareil : la commande d’installation et de connexion, et la plus courte pour une machine où la CLI est déjà installée. Le jeton affiché est une valeur factice.">

![La boîte de dialogue Ajouter un appareil avec la commande Installer et connecter, qui installe la CLI Tale et lance tale sandbox connect avec l’adresse du déploiement et un jeton à usage unique, le bouton Copier la commande, les prérequis, la mention que la commande ne fonctionne qu’une fois dans l’heure, la commande plus courte pour une machine où la CLI est déjà installée et l’état qui attend la connexion de l’appareil.](/images/platform/sandbox-add-device.webp)

</Frame>

</Step>

<Step title="L’exécuter sur la machine">

Colle la commande dans un terminal sur la machine et exécute-la. Elle installe la CLI Tale et connecte la machine :

```text
Connecting this machine to https://your-org.tale.dev as "studio-mac"…
Starting the sandbox device (Tale 0.5.60). The first start downloads the sandbox images, which can take a few minutes…
```

Si la CLI Tale est déjà installée sur la machine, exécute la commande plus courte affichée sous **La CLI Tale est déjà installée ? Exécute plutôt ceci**.

</Step>

<Step title="Vérifier qu’il est en ligne">

Dès que la machine joint Tale, la boîte de dialogue affiche **studio-mac est connecté.** et l’appareil apparaît dans la liste **Appareils** avec le statut **En ligne**. Choisis **Terminé**.

</Step>

</Steps>

L’appareil continue de fonctionner après un redémarrage de la machine, tant que Docker démarre avec elle. Quand Tale est mis à jour, l’appareil passe tout seul à la même version.

## Exécuter les sandboxes directement sur la machine {#raw-devices}

Un appareil exécute ses sandboxes dans des conteneurs Docker par défaut. Un appareil **raw** les exécute directement sur la machine, sans conteneur ni machine virtuelle. Chaque sandbox tourne comme des processus ordinaires sur la machine, et les environnements d’agent, comme Claude Code et Codex, sont installés sur la machine elle-même. Choisis raw pour une machine qui doit exécuter des sandboxes sans Docker. Les appareils Docker fonctionnent comme avant.

Un appareil raw est soit isolé, soit partagé. Tu le choisis au moment de la connexion :

| Isolation | Connexion | Chaque sandbox s’exécute sous | À utiliser sur |
| --- | --- | --- | --- |
| **Isolé** | `sudo tale sandbox connect https://your-org.tale.dev --token tsdj_… --runtime raw` | Son propre compte du système d’exploitation. Le service de l’appareil tourne en root et sépare les sandboxes par compte. | Une machine qu’utilisent aussi d’autres personnes, ou toute machine où les sandboxes ne doivent pas voir les fichiers des autres. |
| **Partagé** | `tale sandbox connect https://your-org.tale.dev --token tsdj_… --runtime raw`, sans `sudo` | Le seul compte qui a connecté l’appareil. | Une machine que toi seul utilises. |

Le mode isolé demande les droits root pour créer les comptes, c’est pourquoi sa commande s’exécute avec `sudo`. Utilise le jeton de **Ajouter un appareil** ; il ne fonctionne qu’une fois et pendant une heure. Remplace `https://your-org.tale.dev` par l’adresse de ton site.

Un appareil partagé donne à chaque sandbox les fichiers et le réseau de ce compte unique : une sandbox peut lire et modifier tout ce que ce compte peut faire, y compris tes documents et les identifiants qu’il enregistre. Utilise le mode partagé uniquement sur une machine que toi seul utilises. Un appareil isolé sépare les sandboxes par compte. Quand une sandbox s’arrête, l’appareil nettoie ce qu’elle a laissé dans son compte : ses fichiers temporaires et son répertoire personnel.

Un appareil raw n’exécute une sandbox qu’avec un environnement d’agent que ses sandboxes peuvent exécuter, et il ne reçoit des exécutions que pour ceux qu’il a trouvés. Un appareil partagé cherche là où cherche ton propre terminal : `connect` lit le `PATH` de ton shell de connexion. Il trouve ainsi un environnement que tu as installé avec npm, nvm, Homebrew ou son propre installateur, avec tout ce dont il a besoin pour tourner. Les sandboxes d’un appareil isolé s’exécutent sous des comptes à elles, qui ne peuvent pas entrer dans ton répertoire personnel : installe les environnements là où chaque compte peut les exécuter, par exemple dans `/usr/local/bin` ou `/opt/tale-agents/bin`, ou [laisse Tale installer Claude Code](#install-harness). Avant d’utiliser le jeton, `connect` indique les environnements que les sandboxes trouvent, par exemple Claude Code 2.1.285 et Codex 0.160.0, et prévient quand il n’en trouve aucun. L’appareil les signale à la connexion, puis de nouveau quand l’un d’eux est installé ou retiré pendant son fonctionnement. Une machine sans environnement d’agent ne reçoit aucune exécution tant que tu n’en installes pas un.

Dans **Paramètres > Sandboxes**, la liste **Appareils** affiche un appareil raw dans la colonne **Machine** avec la mention **Sur la machine**, son isolation (**Chaque sandbox avec son propre compte** ou **Compte partagé**) et ses **Environnements d’agent** avec leurs versions. Un appareil Docker affiche **Docker**. Un appareil raw n’a pas de Docker Engine : l’avertissement sur un Docker Engine trop ancien ne le concerne jamais.

### Laisser Tale installer Claude Code {#install-harness}

Sur une machine sans Claude Code, Tale peut l’installer pour les sandboxes de l’appareil. Ajoute `--install claude-code` à la commande de connexion, ou lance `tale sandbox install claude-code` sur un appareil déjà connecté, avec `sudo` sur un appareil isolé. Tale installe la version de Claude Code qu’utilisent ses propres sandboxes, à partir du paquet publié par Anthropic, et refuse un paquet dont le contenu diffère de celui qui est publié. Il conserve Claude Code dans le répertoire de l’appareil, où seules les sandboxes de l’appareil l’utilisent. Quand l’appareil passe à une nouvelle version de Tale, Claude Code passe à la version de celle-ci. `tale sandbox disconnect` le supprime avec l’appareil.

## Utiliser l’abonnement de l’appareil {#sign-ins}

Un appareil peut garder sa propre connexion Claude Code, pour que les tâches et les automatisations de ton organisation s’exécutent avec l’abonnement Claude de cette machine plutôt qu’avec une clé d’API. Le jeton reste sur la machine : Tale ne le reçoit jamais.

1. Sur l’appareil, exécute `claude setup-token` avec un compte Claude Pro, Max, Team ou Enterprise. Il affiche un jeton valable un an.
2. Exécute `tale sandbox login claude-code` et colle le jeton. Sur un appareil raw isolé, exécute-le avec `sudo`. `tale sandbox logins` liste les connexions d’un appareil, et `tale sandbox logout claude-code` en retire une.
3. Dans **Paramètres > Fournisseurs**, ajoute un identifiant Anthropic avec **Connexion sur un appareil sandbox** et définis-le par défaut. Voir [Fournisseurs](/fr/platform/admin/providers).

Les exécutions avec un tel identifiant ne démarrent que sur un appareil connecté qui détient une connexion, jamais sur le serveur Tale. Quand un abonnement atteint sa limite d’utilisation, la connexion de l’appareil est retenue jusqu’à la réinitialisation de la limite, et l’exécution passe sur un autre appareil dont la connexion est libre. Quand toutes les connexions ont atteint leur limite, l’exécution attend la plus proche réinitialisation et affiche **En attente de la réinitialisation d’une connexion**. Une exécution en attente ne consomme aucune tentative. La liste **Appareils** montre chaque connexion, et jusqu’à quand l’une a atteint sa limite.

Ces exécutions ne coûtent rien par appel. Tale compte quand même leurs tokens, et les [métriques d’utilisation](/fr/platform/admin/governance/usage-analytics#lire-les-couts-avec-les-tokens) montrent ce qu’elles auraient coûté aux prix d’OpenRouter.

## Comprendre où s’exécutent les sandboxes

Les nouveaux espaces de travail des agents et des automatisations démarrent sur un appareil connecté qui a de la place. S’il n’y en a aucun, ils démarrent sur le serveur Tale. Un espace de travail reste, avec ses fichiers, sur la machine où il a démarré : un agent qui a déjà un espace de travail sur le serveur continue donc de l’utiliser. Quand le serveur est plein, une exécution de tâche dont l’espace de travail s’y trouve passe toutefois dans un autre espace de travail de son agent qui peut démarrer, par exemple sur un appareil qui a de la place ou dans un nouvel espace sur cet appareil ; son espace de travail sur le serveur garde ses fichiers. Les pages rendues pour l’exploration des sites web restent toujours sur le serveur.

Quand plusieurs appareils ont de la place, Tale tient compte à la fois des places libres et de la marge de mémoire mesurée. Si un appareil refuse un démarrage faute de capacité, un autre appareil ou le serveur peut le prendre en charge. Si la réponse est perdue ou si l’appareil renvoie une erreur serveur, les nouvelles tentatives restent sur cet appareil : il a peut-être déjà créé l’espace de travail.

Dès que ton organisation a un appareil, la liste **Espaces de travail** indique où s’exécute chaque espace de travail : **Sur le serveur** ou sur un appareil désigné par son nom. Tant qu’un appareil est hors ligne, le travail qui a besoin d’un de ses espaces de travail échoue avec un message indiquant que l’appareil n’est pas connecté. Relance-le quand l’appareil est de nouveau en ligne ; un espace de travail ne passe jamais tout seul sur une autre machine.

Les sandboxes d’un appareil accèdent à Internet par la connexion de la machine, via le même proxy de sortie que sur le serveur. Le proxy bloque les adresses des réseaux privés, si bien que les sandboxes ne peuvent pas joindre les autres machines de ton réseau local. Les sandboxes d’un [appareil raw](#raw-devices) n’ont pas ce proxy : elles utilisent le réseau de la machine comme tout autre programme, sauf si la personne qui gère la machine le restreint.

Les appareils connectés relèvent aussi le plafond des [limites d’activité](/fr/platform/admin/sandboxes#modifier-une-limite-dactivite) de ton organisation : leur total peut utiliser la capacité du déploiement plus les sandboxes de tes appareils.

## Lire la liste des appareils

| Colonne | Ce qu’elle indique |
| --- | --- |
| **Appareil** | Le nom avec lequel la machine s’est connectée, et son système d’exploitation. |
| **Statut** | **En ligne**, **Mise à jour en cours**, **Mise à jour requise**, **Échec de la mise à jour** ou **Hors ligne**. |
| **Sandboxes** | Les sandboxes en cours d’exécution, et combien l’appareil en exécute à la fois. |
| **Machine** | Les processeurs et la mémoire que Docker peut utiliser sur la machine. |
| **Version** | La version de Tale qu’exécute l’appareil. |
| **Dernier contact** | **Maintenant** tant qu’il est connecté, sinon le moment de son dernier contact. |

Un appareil qui n’a pas la même version que le serveur ne prend plus de nouvelles sandboxes tant qu’il n’est pas mis à jour. **Mise à jour requise** signifie que l’appareil ne se met pas à jour tout seul ; **Échec de la mise à jour** signifie que sa dernière mise à jour automatique n’a pas abouti. Dans les deux cas, exécute `tale sandbox update` sur la machine.

Si le Docker Engine de la machine est antérieur à la version 24.0, le statut indique aussi sa version. Mets d’abord à jour Docker sur la machine : `tale sandbox update` refuse un moteur plus ancien, et un moteur antérieur à la version 23.0 ne peut pas du tout télécharger les images Tale. Exécute ensuite `tale sandbox update` ; un appareil qui se met à jour tout seul réessaie aussi de lui-même.

## Gérer un appareil depuis la machine

Exécute ces commandes sur l’appareil lui-même :

| Commande | Ce qu’elle fait |
| --- | --- |
| `tale sandbox status` | Affiche la connexion, l’organisation, la version et les sandboxes en cours d’exécution. |
| `tale sandbox logs --follow` | Suit le journal de l’appareil. |
| `tale sandbox update` | Passe immédiatement l’appareil à la version du serveur, avec les adresses actuelles du serveur pour ses sandboxes. |
| `tale sandbox install claude-code` | Installe Claude Code pour les sandboxes d’un [appareil raw](#install-harness). |
| `tale sandbox disconnect` | Retire l’appareil de son organisation, arrête ses sandboxes et supprime leurs espaces de travail de la machine. Ajoute `--keep-data` pour conserver les espaces de travail. Les connexions de l’appareil sont supprimées dans tous les cas. |

## Retirer un appareil

Dans la liste **Appareils**, ouvre le menu de la ligne de l’appareil, choisis **Retirer** et confirme. L’appareil cesse immédiatement d’exécuter des sandboxes pour ton organisation. Ses espaces de travail restent sur la machine mais ne sont plus accessibles depuis Tale ; leurs agents repartent avec de nouveaux espaces de travail à leur prochaine exécution.

Pour nettoyer aussi la machine, exécute `tale sandbox disconnect` sur celle-ci.

## Dépanner un appareil qui ne se connecte pas

- **La commande a expiré ou a déjà été utilisée.** Choisis de nouveau **Ajouter un appareil** pour obtenir une nouvelle commande.
- **Un `connect` raw s’arrête avant d’utiliser la commande.** La machine ne peut pas faire tourner l’appareil : un shell ouvert avec `sudo` ou `su` n’a pas de systemd à toi, et un appareil partagé sur un Mac tourne dans ta session de bureau. Connecte-toi toi-même, sur la machine ou en SSH, ou directement sur le Mac, puis relance la commande. Sur une machine dont le gestionnaire de services n’est ni systemd ni launchd, connecte l’appareil avec `--no-service` et lance `tale sandbox device run --config <répertoire>/device.json` avec ce gestionnaire.
- **L’appareil a démarré mais n’a pas encore joint le serveur.** Exécute `tale sandbox logs --follow` sur la machine et vérifie qu’elle peut ouvrir des connexions HTTPS vers ton site Tale, y compris à travers un éventuel proxy.
- **La connexion échoue avec une erreur de certificat.** La machine doit faire confiance au certificat TLS de ton site Tale. Un déploiement qui utilise un certificat auto-signé ne peut pas accueillir d’appareils.
- **Ajouter un appareil est indisponible, et la section indique que le service de sandbox n’accepte pas d’appareils.** Le déploiement fonctionne sans son hub d’appareils. Sur un déploiement auto-hébergé, l’opérateur l’active comme décrit dans [Appareils de sandbox](/fr/self-hosted/configuration/environment-reference#sandbox-devices).
