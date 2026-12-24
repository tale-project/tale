---
title: Transformer chaque dossier de ton NAS en projet
description: Crée un projet pour chaque dossier d’un dossier du NAS, qui porte son nom et ne contient que ses propres fichiers, grâce à une automatisation qui suit les renommages et attend que le NAS soit connecté.
---

Tale peut créer et tenir à jour un projet pour chaque dossier situé dans un dossier de ton NAS, à condition que son serveur WebDAV donne un identifiant à chaque dossier. Un nouveau dossier devient un projet qui porte son nom, un dossier renommé renomme son projet et le garde avec ses fichiers, et chaque projet reçoit les fichiers de son propre dossier, et aucun autre. Le [modèle](/fr/platform/automations/templates#folder-projects-sync-projects) **Projets issus de dossiers** s’en charge selon une planification, toutes les heures pour commencer. Il ne fait que lire le NAS : c’est le NAS qui décide des noms, et rien de ce que tu fais à un projet dans Tale ne modifie un dossier.

## Avant de commencer {#before-you-start}

- Tu es Propriétaire, Admin ou Développeur, les rôles qui créent des automatisations.
- Tale joint le serveur WebDAV du NAS. [Importer depuis un serveur WebDAV ou un NAS Synology](/fr/platform/knowledge/webdav-import) couvre le compte et l’adresse, et [Utiliser un NAS Synology avec Tale](/fr/self-hosted/configuration/synology-nas) ce que ton administration met d’abord en place.
- Le serveur donne un identifiant à chaque dossier. [Quels serveurs donnent un identifiant aux dossiers](#folder-ids) dit lesquels le font.
- Un membre connecte le NAS. L’automatisation lit les dossiers avec la connexion de ce membre, et la synchronisation de chaque projet s’exécute elle aussi avec elle. Choisis quelqu’un qui reste, avec un compte qui peut lire les dossiers et rien d’autre.
- Ce membre a le rôle Éditeur ou un rôle supérieur. Quand tu ouvres les projets à des équipes, il appartient aussi à l’une d’elles, sauf s’il est Propriétaire ou Admin. La synchronisation de chaque projet s’exécute avec ses droits et les redemande à chaque exécution : un membre qui n’a pas le droit de modifier les projets arrête l’exécution avant qu’elle en crée un, et une synchronisation dont le membre ne peut plus modifier le projet s’arrête elle aussi ([Quand le membre s’en va](#member-leaves)).
- Aucune synchronisation de la bibliothèque ou d’un autre projet n’occupe le dossier de base, ni un dossier au-dessus, comme l’ensemble du NAS. Un dossier du serveur n’est synchronisé qu’une fois : chaque dossier du dossier de base se verrait refuser sa propre synchronisation. L’exécution s’arrête donc avant de créer un projet et le dit. Choisis **Arrêter la synchronisation** pour cette synchronisation de la bibliothèque, ou choisis un autre dossier de base ; les fichiers qu’elle a déjà importés restent dans la bibliothèque. La synchronisation d’un projet occupe son dossier aussi longtemps que le projet existe, même arrêtée.
- La connexion NAS d’une personne n’est utilisée que par les automatisations que cette personne, ou un admin, a mises en place. Si tu n’es ni Propriétaire ni Admin, tu ne peux désigner que toi-même : le modèle refuse un autre membre, et un déclencheur que tu enregistres avec un autre membre, un autre dossier de base, d’autres équipes ou un autre choix pour un dossier disparu est refusé lui aussi. Une exécution est refusée quand la version qui s’exécute, une automatisation qu’elle appelle ou la dernière modification de l’entrée du déclencheur a été enregistrée par quelqu’un qui n’est ni ce membre ni Propriétaire ni Admin ([Quand le NAS est arrêté ou qu’une exécution échoue](#failures)). Les fichiers des dossiers du NAS deviennent lisibles par tous ceux qui peuvent ouvrir les projets ; choisis le membre et le dossier en en tenant compte.

## Mettre en place {#set-up}

<Steps>

<Step title="Connecter le NAS">

Le membre ouvre **Connaissances > Documents**, choisit **Téléverser des documents > Depuis un serveur WebDAV** et saisit l’adresse, le nom d’utilisateur et le mot de passe, comme le décrit [Connecter le serveur](/fr/platform/knowledge/webdav-import#connecter-le-serveur). Il n’a rien à importer : la connexion est tout ce dont l’automatisation a besoin. Tu peux aussi créer l’automatisation d’abord ; tant que le NAS n’est pas connecté, elle attend.

</Step>

<Step title="Utiliser le modèle">

Ouvre **Automatisations** et choisis **Créer une automatisation** › **À partir d’un modèle**. Dans la catégorie **Tâches**, choisis **Projets issus de dossiers**, puis **Utiliser ce modèle**, et réponds à ses questions :

| Question | Ce qu’elle décide |
| --- | --- |
| **Membre dont la connexion NAS lit les dossiers** | Le membre de la première étape. Tu peux le désigner avant qu’il ait connecté le NAS. Si tu n’es ni Propriétaire ni Admin, tu ne peux désigner que toi-même. |
| **Dossier de base** | Le dossier du NAS dont les sous-dossiers directs deviennent des projets, sous forme de chemin sous l’adresse de la connexion, par exemple `/Clients`. Les dossiers à l’intérieur de ces sous-dossiers ne comptent pas. Aucune synchronisation de la bibliothèque ou d’un autre projet ne doit l’occuper, ni un dossier au-dessus. Laisse-le vide pour l’indiquer plus tard. |
| **Ouvert à ces équipes** | Qui peut ouvrir les projets créés. Vide, chaque nouveau projet est ouvert à tous les membres. Pour restreindre les nouveaux projets, indique des équipes par leur identifiant, un par ligne, tel que `GET /api/v1/teams` les liste, et vérifie que le membre ci-dessus appartient à l’une d’elles. Les équipes d’un projet sont fixées à sa création, et aucune exécution ultérieure ne les change. |
| **Quand un dossier a disparu** | **Garder le projet et le signaler**, ou **Archiver le projet**. |
| **Quand** | À quelle fréquence il s’exécute, toutes les heures pour commencer. |

![Les questions de Projects from folders : son nom, le membre dont la connexion NAS lit les dossiers, le dossier de base /Clients, les équipes laissées vides, Keep the project and report it pour un dossier disparu, la planification toutes les heures et Start it now coché, au-dessus de Create automation.](/images/platform/automation-template-folder-projects-setup.webp)

</Step>

<Step title="Créer l’automatisation">

Laisse **Démarrer maintenant** coché pour mettre la version 1 en service et activer la planification, ou décoche-le pour garder un brouillon que tu mets en service depuis l’[éditeur](/fr/platform/automations/editor). Choisis **Créer l’automatisation**. Une automatisation démarrée qui n’est pas encore configurée indique seulement ce qu’elle attend ; [Tant que l’automatisation n’est pas configurée](#not-set-up) le décrit.

</Step>

<Step title="Indiquer le dossier de base">

Si tu as laissé **Dossier de base** vide, ouvre l’onglet **Général** de l’automatisation, modifie `baseFolder` dans l’[entrée fixe](/fr/platform/automations/triggers#entree-fixe) du déclencheur et enregistre le déclencheur. Cela ne demande pas de nouvelle version : l’exécution suivante lit le dossier que tu indiques.

```json
{
  "member": "9c1f2a7e-4b3d-4a52-8e60-1d7c5b0a9f23",
  "baseFolder": "/Clients",
  "teamIds": [],
  "onFolderGone": "leave"
}
```

Désigne le membre par son seul identifiant d’utilisateur, comme ci-dessus. Un `user:` ou un `api-key:` devant lui ne désigne personne, et l’exécution échoue avec **Le membre n’est pas actif dans cette organisation**. Modifier quoi que ce soit dans cette entrée suppose d’être ce membre, ou Propriétaire ou Admin : un déclencheur que tu enregistres avec un autre membre, un autre dossier de base, d’autres équipes ou un autre choix pour un dossier disparu est refusé ; enregistré tel quel, ou avec un nouveau calendrier seulement, il est accepté.

</Step>

<Step title="Vérifier la première exécution">

Choisis **Exécuter maintenant** dans la section **Déclencheur** et confirme avec **Lancer l’exécution**, ou attends la planification. **Exécuter maintenant** demande une version en service. Ouvre l’exécution depuis l’onglet **Exécutions** : sa sortie compte ce que le passage a fait et liste chaque dossier. Ouvre ensuite [Projets](/fr/platform/projects/overview) et cherche un projet par dossier.

</Step>

</Steps>

## Ce que fait une exécution {#a-run}

Une exécution lit les dossiers situés directement dans le dossier de base, dans l’ordre de leurs chemins, 500 au plus, quatre à la fois et pendant cinq minutes au plus. Pour chaque dossier, elle fait ce qui suit, et un dossier qui échoue n’arrête jamais les autres.

- **Elle retrouve le projet d’un dossier grâce à l’identifiant que le serveur donne au dossier**, jamais par son nom ni son chemin. Un dossier sans projet en reçoit un, nommé d’après le dossier. Le nom est d’abord débarrassé de ses espaces superflus et coupé à 80 caractères avec des points de suspension, car un nom de projet n’en contient pas plus. Les caractères qui réorganisent le texte voisin, comme un forçage de droite à gauche, sont retirés. Un dossier dont le nom n’affiche rien échoue seul. Il en va de même pour un dossier dont le nom est coupé et dont la partie conservée n’affiche rien, même quand un texte visible la suit : son projet porterait sinon un nom fait de caractères invisibles et de points de suspension. Une exécution planifiée crée le projet au nom de l’automatisation elle-même, et non d’une personne.
- **Elle renomme le projet quand le nom du dossier diffère.** C’est le NAS qui décide, et dans un seul sens : un renommage sur le NAS atteint le projet à l’exécution suivante, un nom modifié à la main dans Tale est rétabli à l’exécution suivante, et rien dans Tale ne renomme jamais un dossier. Quand le nom est déjà bon, rien n’est écrit. Le projet garde ses fichiers : sa synchronisation retrouve le dossier sous son nouveau nom grâce à son identifiant, donc aucun fichier n’est relu. La clé du projet, le code court qui précède les numéros de ses tâches, est créée une seule fois et reste telle que le premier nom l’a produite. [Ce que fait un renommage, un déplacement ou une nouvelle adresse](#follows) énumère les cas.
- **Elle donne au projet une synchronisation de son propre dossier.** Les fichiers de ce dossier apparaissent directement dans l’onglet **Connaissances** du projet, sans dossier portant le nom du dossier du NAS, et seulement là : la bibliothèque ne les reçoit pas. L’application ne permet pas de les supprimer dans le projet, et un fichier supprimé autrement, par exemple avec une clé d’API, est relu à l’exécution suivante : supprime les fichiers sur le NAS. [Comment fonctionne une synchronisation](/fr/platform/knowledge/webdav-import#comment-fonctionne-une-synchronisation) dit quand ils arrivent.
- **Elle ne crée pas de projet pour un dossier qu’une synchronisation occupe déjà.** Quand une synchronisation de la bibliothèque ou d’un autre projet couvre le dossier, un dossier qu’il contient ou un dossier au-dessus, le dossier échoue seul avec la phrase indiquant qu’il est déjà synchronisé, et aucun projet n’est créé pour lui : sa propre synchronisation serait refusée et le projet resterait vide. Arrête cette synchronisation de la bibliothèque, et l’exécution suivante crée le projet.
- **Elle ne touche pas à un projet archivé.** Il n’est ni renommé ni synchronisé, et son dossier est signalé comme ignoré. Restaure le projet pour que l’exécution suivante le rattrape.
- **Elle recrée un projet que tu supprimes.** Un projet que tu supprimes alors que son dossier est encore sur le NAS est recréé à l’exécution suivante, et ses fichiers ne se synchronisent à aucune exécution tant que les documents du projet supprimé n’ont pas disparu. Si tu as laissé décochée [la case de la boîte de dialogue de suppression](#member-leaves), ils sont dans la bibliothèque et tu les y supprimes. Si tu l’as cochée, ils sont masqués aussitôt, et seule la **Rétention des documents** de ton organisation les supprime définitivement : elle reste désactivée tant qu’un admin ne l’active pas. D’ici là, l’onglet **Connaissances** du projet indique combien de fichiers du dossier du serveur n’ont pas pu être synchronisés, et son icône d’avertissement montre lesquels et pourquoi. Archive un projet dont tu n’as plus besoin au lieu de le supprimer.

La sortie de l’exécution contient le résultat :

| Champ | Ce qu’il dit |
| --- | --- |
| `configured` | `true`, ou `false` tant que l’automatisation n’est pas encore configurée ; `note` dit alors ce qui manque. |
| `created`, `renamed`, `unchanged` | Combien de projets le passage a créés, renommés et laissés tels quels. Un projet qui avait déjà son nom et n’a fait que recevoir sa synchronisation compte comme laissé tel quel. |
| `skipped` | Les dossiers dont le projet est archivé. |
| `failed` | Les dossiers qui ont échoué. Leurs lignes dans `folders` disent pourquoi ; les autres ont continué. |
| `gone` | Les projets dont le serveur ne liste plus le dossier. |
| `truncated` | `true` quand la liste des dossiers n’est qu’une partie du dossier de base. Soit il contient plus de 500 dossiers, et ceux après le 500e, dans l’ordre des chemins, n’ont pas de projet, soit le serveur a coupé lui-même sa réponse, ce que peut provoquer un dossier de très nombreuses entrées, fichiers compris. Répartis les dossiers entre plusieurs dossiers de base et utilise le modèle une fois pour chacun. |
| `folders` | Une ligne par dossier : son `name`, son `path` et son `remoteId`, le `projectId` et une `action`, parmi `created`, `renamed`, `unchanged`, `skipped`, `failed` ou `gone`. Une ligne en échec contient aussi une `error`. |

## Ce que fait un renommage, un déplacement ou une nouvelle adresse {#follows}

La synchronisation de chaque projet connaît son dossier par l’identifiant que le serveur lui donne, jamais par son chemin ni par l’adresse du NAS. Au début de chaque exécution, elle demande au serveur si le dossier est toujours là où elle l’a vu en dernier et, sinon, cherche l’identifiant parmi les dossiers du dossier de base. Elle ne cherche jamais un nom. Ce que fait chaque changement sur le NAS :

| Sur le NAS | Ce que font le projet et sa synchronisation |
| --- | --- |
| Un dossier est renommé | L’exécution suivante de l’automatisation renomme le projet. La synchronisation du projet retrouve le dossier sous son nouveau nom à son passage suivant et continue : les fichiers sont les mêmes documents, et aucun n’est relu. |
| Deux dossiers échangent leurs noms | Chaque projet reçoit le nouveau nom de son dossier et garde ses propres fichiers. Aucun fichier ne change de projet. |
| Un dossier est déplacé hors du dossier de base ou supprimé | La synchronisation du projet échoue, et son message commence par `No folder inside "/Clients" has the id of the folder this project syncs`, avec ton dossier de base à la place de `/Clients`. Les fichiers du projet restent, et l’automatisation le signale comme `gone`. Archive le projet pour que la synchronisation cesse d’essayer : la synchronisation d’un projet archivé s’interrompt. |
| Un dossier est supprimé et un nouveau reprend son nom | Le nouveau dossier est un autre dossier. Il reçoit son propre projet, avec sa propre synchronisation, et la synchronisation de l’ancien projet ne le prend jamais pour son dossier : l’ancien projet est signalé comme `gone` et sa synchronisation échoue, comme dans la ligne ci-dessus. |
| Le dossier de base est renommé ou déplacé | L’exécution échoue avec **Le dossier de base n’a pas pu être lu**, et la synchronisation de chaque projet échoue en disant que le dossier de base est introuvable. Indique le nouveau chemin dans `baseFolder`, comme le montre [Mettre en place](#set-up). L’exécution suivante retrouve les mêmes projets, et leurs synchronisations continuent avec les mêmes fichiers. |
| Le NAS est joint à une autre adresse | Reconnecte le NAS sous **Connaissances > Documents**, avec le même membre et la nouvelle adresse. Les mêmes projets sont retrouvés, et leurs synchronisations lisent par la nouvelle adresse et gardent leurs fichiers. Les synchronisations de la bibliothèque établies pour l’ancienne adresse échouent toujours tant que tu ne reconnectes pas cette adresse ou que tu ne les relances pas. Celles du membre occupent aussi toujours leurs dossiers : arrête-les, sinon l’exécution ne crée aucun projet pour un dossier qu’elles couvrent. Un serveur qui ne donne aucun identifiant au dossier de base lui-même fait exception : ses projets se distinguent aussi par l’adresse, et une nouvelle adresse donnerait un nouveau projet à chaque dossier. Les anciens projets gardent leurs fichiers, et leurs synchronisations occupent toujours les dossiers ; l’exécution ne crée donc aucun nouveau projet : chaque dossier échoue seul avec la phrase indiquant qu’il est déjà synchronisé, et l’exécution échoue avec **Aucun dossier n’a pu être traité**. Reconnecte le NAS sous son ancienne adresse pour retrouver les anciens projets. |
| Tous les fichiers d’un dossier sont déplacés ou supprimés, et le dossier reste | La synchronisation du projet échoue à chaque exécution, et son message commence par `The folder lists no files on the WebDAV server`, car un partage qui n’est pas monté pendant un moment lui ressemble. Les fichiers restent dans le projet, et rien ne les retire : Tale ne supprime jamais ce que contenait un dossier qui se liste vide. Remets des fichiers, ou archive le projet pour que la synchronisation cesse d’essayer ; ses fichiers restent alors tels quels. |
| Le NAS est restauré, reconstruit ou remplacé et donne de nouveaux identifiants à ses dossiers | Chaque dossier ressemble à un nouveau : il reçoit un nouveau projet avec sa propre synchronisation, et ses fichiers sont relus. Les anciens projets gardent leurs fichiers, et leurs synchronisations échouent à chaque exécution, comme pour un dossier supprimé. L’automatisation les signale comme `gone`, sauf si l’identifiant du dossier de base a changé lui aussi : elle ne les retrouve alors plus et n’en dit rien. Archive les anciens projets, ou supprime-les quand tu n’as plus besoin de leurs fichiers. [Quels serveurs donnent un identifiant aux dossiers](#folder-ids) dit ce qu’un serveur doit conserver. |

## Quand un dossier a disparu {#folder-gone}

Un projet dont le serveur ne liste plus le dossier dans le dossier de base est signalé comme `gone`, et laissé tel quel par défaut. Choisis **Archiver le projet** sous **Quand un dossier a disparu** pour l’archiver à la place ; sa synchronisation s’interrompt tant qu’il est archivé. Aucun projet n’est jamais supprimé. Un dossier que tu déplaces hors du dossier de base compte lui aussi comme disparu. Seuls comptent les projets dont la synchronisation s’exécute avec la connexion de ce membre à ce serveur : un second NAS avec un partage du même nom, ou ce que le compte d’un autre membre voit du même serveur, ne fait jamais d’un projet un projet disparu ici.

Une liste revenue vide, coupée par Tale à 500 dossiers ou par le serveur, ou qui n’a pas d’identifiant pour un dossier qu’elle liste, ne prouve jamais que quelque chose a disparu. Un partage du NAS non monté pendant une heure ressemble à un dossier vide, et il ne doit pas archiver tous les projets.

## Quand le membre s’en va ou est remplacé {#member-leaves}

La synchronisation de chaque projet s’exécute avec la connexion et les droits du membre que tu as désigné, et une synchronisation n’a pas d’autre propriétaire. Rien ne confie encore la synchronisation d’un projet à un autre membre : choisis donc quelqu’un qui reste. Ce qui se passe quand ce membre s’en va :

- **Il quitte l’organisation, est désactivé, perd le rôle qui ajoute des fichiers ou quitte les équipes des projets.** À son exécution suivante, la synchronisation de chaque projet échoue avec une phrase qui dit lequel de ces cas c’est. Elle ne lit rien sur le NAS et ne supprime rien. Une exécution déjà en cours pose de nouveau la question toutes les cinq minutes : dès que le membre n’y est plus autorisé, elle s’arrête après le fichier en cours, n’en commence aucun autre, ne supprime rien et échoue avec la même phrase. Si la réponse arrive alors que l’exécution retire déjà ce qui a quitté le dossier, elle termine ce retrait, et l’exécution suivante est refusée. Son échec n’est signalé à personne qui ne peut plus ouvrir le projet ; la première exécution qui échoue une fois que le membre peut de nouveau lire le projet le lui signale. Les projets gardent leurs fichiers, et chaque synchronisation reprend d’elle-même dès que le membre y est de nouveau autorisé. Les exécutions de l’automatisation disent **Le membre n’est pas actif dans cette organisation** ou **Le membre ne peut pas synchroniser ces projets**, et cinq d’affilée désactivent sa planification.
- **Une [demande d’effacement](/fr/platform/admin/governance/data-subject-requests) le concernant est exécutée.** Elle supprime les synchronisations qui s’exécutaient avec sa connexion et chaque document qu’il a créé, et les fichiers que ces synchronisations ont apportés en font partie : chaque projet qu’il a rempli perd tous ses fichiers d’un coup, sans avertissement, alors que le NAS les détient encore. Les projets restent, avec leurs tâches, leurs chats et leurs agents, mais sans synchronisation. Garde-le en tête quand tu choisis le membre.
- **Tu désignes un autre membre dans le déclencheur.** Le membre fait partie de la clé de chaque projet : l’automatisation ne retrouve donc pas les projets du premier membre. Tant que les synchronisations du premier membre existent, elles occupent leurs dossiers, projets archivés compris : chaque dossier échoue avec la phrase indiquant qu’il est déjà synchronisé, et l’exécution échoue avec **Aucun dossier n’a pu être traité**. Après un effacement, qui supprime ces synchronisations, l’automatisation crée un nouveau projet pour chaque dossier, à côté des projets vides.

Pour continuer avec un autre membre, supprime d’abord les projets du premier, et ne désigne le nouveau membre dans le déclencheur qu’ensuite : l’exécution suivante recrée chaque projet et relit ses fichiers. Seuls les Propriétaires et les Admins peuvent supprimer un projet ; un Développeur qui a mis l’automatisation en place doit donc demander à l’un d’eux de le faire. Archiver ne libère pas un dossier.

Dans la boîte de dialogue **Supprimer le projet**, coche **Supprimer aussi les fichiers attachés et les chats partagés avec le projet** et tape le nom du projet. Si tu ne coches pas la case, les fichiers sont conservés et passent dans la bibliothèque, où chaque membre de l’organisation peut les lire, y compris les fichiers d’un projet que seules certaines équipes pouvaient ouvrir. Cocher la case masque aussitôt tous les fichiers du projet, y compris ceux que quelqu’un a ajoutés à la main, et supprime tes propres chats dans le projet. Les fichiers ne sont supprimés définitivement que si la **Rétention des documents** de ton organisation est activée : un admin l’active dans [Politiques et limites](/fr/platform/admin/governance/policies-and-limits), et elle ne l’est pas par défaut. Les fichiers masqués ne gênent pas le projet d’un nouveau membre, car le membre fait partie de l’identifiant de chaque fichier. Dans les deux cas, les tâches et les agents du projet sont supprimés, et ses autres chats restent des chats personnels de ceux qui les ont démarrés. [Comprendre les projets](/fr/platform/projects/concepts) et [Gérer les fichiers d’un projet](/fr/platform/projects/manage-files) en disent plus sur la conservation et la suppression des fichiers d’un projet.

## Tant que l’automatisation n’est pas configurée {#not-set-up}

L’automatisation est configurée quand deux choses sont vraies : le membre a connecté le NAS, et un dossier de base est indiqué. D’ici là, chaque exécution réussit, ne modifie rien et dit lequel des deux manque, avec `configured: false` et une phrase dans `note`, par exemple `Not set up yet: no base folder is named, so there is nothing to read.` Ces exécutions ne comptent jamais pour la [mise en pause d’une planification](/fr/platform/automations/triggers#quand-une-planification-se-met-en-pause). Tu peux donc créer l’automatisation, même démarrée, avant que le NAS soit prêt. Elle se met au travail à l’exécution qui suit l’arrivée de la dernière pièce manquante.

Une connexion que le NAS a refusée n’est pas en attente : c’est une erreur. Quand le NAS n’accepte plus le mot de passe enregistré, l’exécution échoue avec **La connexion WebDAV est inutilisable**, et cinq exécutions de ce type d’affilée désactivent la planification. Le membre reconnecte le NAS depuis **Connaissances > Documents** ; réactive ensuite le déclencheur et enregistre-le.

## Quels serveurs donnent un identifiant aux dossiers {#folder-ids}

Tale suit un dossier à travers un renommage grâce à l’identifiant que le serveur lui donne. Un serveur qui n’en donne pas, qui en donne à certains dossiers et pas à d’autres, ou qui donne le même à deux dossiers est refusé avec **Le serveur ne donne pas d’identifiant à ses dossiers**, et la page de l’exécution dit lequel de ces cas c’est. Rien n’est écrit : sans identifiant, un dossier renommé ressemblerait à un dossier disparu et à un nouveau dossier. Le même identifiant permet à la synchronisation du projet de retrouver son dossier après un renommage ([ce que cela couvre](#follows)).

| Serveur | Donne un identifiant aux dossiers |
| --- | --- |
| Nextcloud et ownCloud | Oui, sous la forme de l’identifiant de fichier du dossier. |
| Le serveur WebDAV de Tale lui-même, par exemple un autre Tale comme source | Oui. |
| Le module WebDAV d’Apache (`mod_dav`) | Non. |
| Un NAS Synology avec le paquet WebDAV Server | Inconnu. Synology ne documente aucun identifiant de dossier pour lui, et nous n’en avons pas testé. |

[Utiliser un NAS Synology avec Tale](/fr/self-hosted/configuration/synology-nas#folder-id-check) montre comment interroger ton propre serveur. Tale ne devine pas un identifiant à partir du chemin d’un dossier, et il ne voit pas si un identifiant change quand un dossier est renommé. Sur un serveur dont l’identifiant change avec le nom, le premier renommage donne un second projet au dossier, et le premier projet compte comme disparu. Fais l’essai du renommage et celui de la suppression avant de t’appuyer sur un serveur : l’identifiant doit rester quand un dossier est renommé et être différent quand tu supprimes un dossier et en crées un autre du même nom. Un serveur qui attribue un identifiant deux fois remplirait l’ancien projet avec les fichiers du nouveau dossier.

Pour voir ce qu’un serveur répond pour un dossier de base, ajoute l’étape **Prévisualiser les projets issus de dossiers** à une automatisation à toi et lance-la. Elle liste les dossiers avec l’identifiant que le serveur donne à chacun et le projet que chacun a déjà, et ne modifie rien. Son champ `idSupport` vaut `provided` quand chaque dossier a un identifiant bien à lui, et `none` sinon.

## Quand le NAS est arrêté ou qu’une exécution échoue {#failures}

Une exécution échoue avant de créer ou de modifier le moindre projet quand son membre, ses droits ou sa connexion sont inutilisables, quand la personne qui l’a lancée n’a pas le droit de modifier des projets, quand le serveur ne répond pas ou ne donne pas d’identifiant à ses dossiers, quand une synchronisation occupe le dossier de base ou quand le dossier de base ne peut pas être lu, et après seulement si chaque dossier a échoué ; un mauvais dossier n’arrête donc jamais le reste. La page de l’exécution donne la raison dans ces mots, et l’échec d’un dossier seul figure dans sa ligne. Hormis un serveur qui ne répond pas, chacun de ces échecs d’une exécution planifiée compte pour la [mise en pause d’une planification](/fr/platform/automations/triggers#quand-une-planification-se-met-en-pause) : cinq d’affilée désactivent la planification. Une fois la cause corrigée, réactive le déclencheur et enregistre-le.

| L’exécution dit | Que faire |
| --- | --- |
| **Le membre n’est pas actif dans cette organisation** | Désigne un membre actif de l’organisation dans l’entrée fixe du déclencheur. |
| **Le membre ne peut pas synchroniser ces projets** | Le rôle du membre ne permet pas d’ajouter des fichiers à la base de connaissances, ou il n’appartient à aucune des équipes que tu as indiquées. Désigne un membre qui a le rôle Éditeur ou un rôle supérieur et appartient à l’une des équipes, ou un Admin, ou laisse les équipes vides. Rien n’a été créé. |
| **Cette automatisation ne peut pas utiliser la connexion de ce membre** | La connexion NAS d’une personne n’est utilisée que par les automatisations que cette personne, ou un admin, a mises en place. La page de l’exécution désigne le membre et dit laquelle des deux causes l’a refusée. **Cette exécution a été lancée par quelqu’un qui n’est ni le membre ni un Propriétaire ou un Admin**, par exemple un Développeur qui a choisi **Exécuter maintenant** : celui qui lance une exécution en choisit l’entrée. Demande au membre, ou à un Propriétaire ou un Admin, de la lancer, ou laisse la planification l’exécuter ; enregistrer une nouvelle version n’y change rien. **Ce que l’exécution lit a été enregistré par quelqu’un d’autre** : la version qui s’exécute, ou une automatisation qu’elle appelle, a été enregistrée en dernier par quelqu’un d’autre, ou quelqu’un d’autre a modifié en dernier le membre, le dossier de base, les équipes ou le choix pour un dossier disparu dans le déclencheur. Demande au membre, ou à un Propriétaire ou un Admin, d’enregistrer une nouvelle version de l’automatisation et de la mettre en service, puis d’enregistrer son déclencheur, ou de la recréer depuis le modèle. Une version seulement enregistrée, sans être mise en service, ne change rien : l’exécution lit celle qui est en service. La connexion n’a pas été ouverte et rien n’a été créé. |
| **Une synchronisation occupe déjà le dossier de base** | Une synchronisation de la bibliothèque ou d’un autre projet couvre le dossier de base ou un dossier au-dessus. Arrête cette synchronisation si c’est celle de la bibliothèque, ou indique un autre dossier de base : la synchronisation d’un projet occupe son dossier aussi longtemps que le projet existe. Rien n’a été créé. |
| **Cette exécution ne peut pas modifier de projets** | Une exécution lancée avec **Exécuter maintenant** modifie les projets avec tes droits : lance-la en tant qu’Éditeur ou avec un rôle supérieur, ou laisse la planification l’exécuter. |
| **La connexion WebDAV est inutilisable** | Le membre reconnecte le NAS depuis **Connaissances > Documents** ; il se peut que ton administration doive d’abord autoriser l’adresse. |
| **Le serveur WebDAV n’a pas répondu** | Vérifie que le NAS est allumé et joignable depuis Tale. La prochaine exécution planifiée réessaie, et cet échec ne compte jamais pour la mise en pause. |
| **Le dossier de base n’a pas pu être lu** | Vérifie que le dossier existe, qu’il n’a pas été renommé, et que le compte de la connexion peut le lire. |
| **Le serveur ne donne pas d’identifiant à ses dossiers** | Voir [Quels serveurs donnent un identifiant aux dossiers](#folder-ids). La page de l’exécution dit si le serveur ne donne aucun identifiant, en a donné à certains dossiers et pas à d’autres, ou a donné le même à deux dossiers. |
| **Aucun dossier n’a pu être traité** | Chaque dossier a échoué. Corrige ce que dit le premier, puis relance. |

Tant que le NAS est arrêté, les synchronisations des projets échouent comme n’importe quelle synchronisation WebDAV, et les projets gardent les fichiers qu’ils ont. [Quand une synchronisation s’arrête](/fr/platform/knowledge/webdav-import#quand-une-synchronisation-sarrete) explique ce que voit chaque membre.

Quand l’exécution de la synchronisation d’un projet atteint la limite de six heures, la synchronisation n’est pas en échec : elle s’arrête après le fichier en cours, garde ce qu’elle a lu, n’affiche aucun panneau d’avertissement et n’est signalée à personne, et son exécution suivante continue. Un très gros dossier peut demander plusieurs exécutions avant d’être lu en entier. Un redémarrage de Tale n’arrête une exécution de la même façon que si le fichier en cours, ou le listage du dossier, se termine dans les 90 secondes pendant lesquelles un worker attend ses jobs par défaut (`SHUTDOWN_DRAIN_MS`). Un redémarrage pendant un listage ou un téléchargement plus long coupe l’exécution en plein milieu. La synchronisation n’affiche pas d’échec et n’est signalée à personne non plus, mais Tale ne considère l’exécution coupée comme abandonnée que 30 minutes après son dernier signe de vie, et la synchronisation continue ensuite, environ 30 à 45 minutes après le redémarrage.

## Limites {#limits}

| Limite | Valeur |
| --- | --- |
| Dossiers traités par une exécution | 500, dans l’ordre des chemins |
| Dossiers traités à la fois | 4 |
| Temps pendant lequel une exécution commence de nouveaux dossiers | 5 minutes ; un dossier qui n’a pas eu son tour est signalé comme échoué, et l’exécution suivante continue |
| Longueur d’un nom de projet | 80 caractères |
| Taille du dossier que la synchronisation d’un projet lit | 20 000 fichiers, 5 000 dossiers, 10 minutes de listage et 10 000 entrées dans un même dossier ; un dossier qui dépasse l’une de ces limites fait échouer sa synchronisation à chaque exécution, et rien n’est lu. [Comment fonctionne une synchronisation](/fr/platform/knowledge/webdav-import#comment-fonctionne-une-synchronisation) en dit plus sur un dossier trop grand pour être listé |
| Profondeur des dossiers que la synchronisation d’un projet lit | 20 niveaux sous le dossier du projet ; les dossiers plus profonds sont laissés de côté, sans avertissement |
| Taille d’un fichier | 512 Mio ; un fichier plus grand est refusé avant d’être lu |
| Fréquence d’exécution de la synchronisation d’un projet | Environ toutes les 15 minutes |
| Synchronisations qu’une organisation exécute à la fois | 4 ; les autres attendent leur tour |
| Durée maximale d’une exécution d’une synchronisation | 6 heures, puis elle s’arrête après le fichier en cours et l’exécution suivante continue. Un redémarrage de Tale l’arrête de la même façon quand le fichier ou le listage se termine dans les 90 secondes d’attente par défaut d’un worker, et la coupe sinon en plein milieu, si bien que la synchronisation continue environ 30 à 45 minutes plus tard. Un arrêt n’est pas un échec et n’est signalé à personne |

### Ce que cela coûte {#cost}

La synchronisation de chaque projet copie dans Tale chaque fichier de son dossier, en extrait le texte et l’indexe, et chaque snapshot de ton déploiement archive de nouveau la copie. Désigner `/` ou un partage de plusieurs téraoctets comme dossier de base copie tout : estime donc la taille du dossier avant de le désigner, et commence par un petit dossier de test. Une synchronisation lit un fichier en entier avant de le stocker : un fichier de 400 Mo a fait passer la mémoire d’un backend d’environ 0,4 Go à 1,7 Go pendant sa lecture, et une organisation a jusqu’à quatre synchronisations qui lisent en même temps, tous workers confondus, tandis qu’un worker en exécute au plus `WORKER_CONCURRENCY` (cinq par défaut) ; donne donc au backend de la mémoire pour les plus gros fichiers de tes partages NAS. Avec 500 dossiers, 500 synchronisations s’exécutent à chaque passage. Et tant que le NAS est arrêté, la synchronisation de chaque projet échoue seule : au bout d’une heure, chacune le signale à son propriétaire, soit pour 40 projets 40 notifications dans la cloche et, pour un membre qui garde activé l’interrupteur [M'envoyer les alertes actionnables par e-mail](/fr/platform/member/preferences#notification-email), 40 e-mails, et aucune n’a son propre interrupteur. [Utiliser un NAS Synology avec Tale](/fr/self-hosted/configuration/synology-nas) en dit plus sur ce qu’il faut à un NAS.
