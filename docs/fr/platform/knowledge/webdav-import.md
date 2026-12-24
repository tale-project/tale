---
title: Importer depuis un serveur WebDAV ou un NAS Synology
description: Connecte un serveur WebDAV comme un NAS Synology, importe ses fichiers une fois ou garde un dossier synchronisé, et rétablis une connexion interrompue.
---

Tale peut lire les fichiers de ton propre serveur WebDAV, en général un NAS Synology, et les apporter dans **Connaissances > Documents**. Tu les importes une seule fois, ou tu gardes un dossier synchronisé pour que les fichiers nouveaux et modifiés suivent. Tale ne fait que lire : il liste les dossiers et télécharge les fichiers, sans jamais rien écrire, renommer ni supprimer sur le serveur. Les rôles Éditeur et supérieurs peuvent importer depuis un serveur.

## Avant de commencer

- Un serveur WebDAV que Tale peut joindre. Sur un NAS Synology, installe et active le paquet **WebDAV Server** et note son port HTTPS, 5006 par défaut.
- Un compte sur ce serveur réservé à Tale, qui ne peut lire que les dossiers que tu veux importer ou synchroniser. Synology range WebDAV Server parmi les services qui ne prennent pas en charge l’authentification à double facteur : donne donc au compte un long mot de passe aléatoire et un accès en lecture seule.
- L’accord de ton administration quand le serveur est sur un réseau privé, comme un NAS à `192.168.1.20`, ou qu’il est joint en `http://` simple. Un serveur d’Internet en `https://` n’en demande aucun.

La mise en place, pour la personne qui exploite le NAS ou Tale, se trouve dans [Utiliser un NAS Synology avec Tale](/fr/self-hosted/configuration/synology-nas).

## Connecter le serveur

<Steps>

<Step title="Ouvrir l’import">

Ouvre **Connaissances > Documents** et le dossier où les fichiers doivent aller, puis choisis **Téléverser des documents > Depuis un serveur WebDAV**. La première fois, la boîte de dialogue s’intitule **Connecter un serveur WebDAV**.

</Step>

<Step title="Saisir l’adresse et le compte">

Renseigne **Adresse du serveur**, **Nom d’utilisateur** et **Mot de passe**. L’adresse se compose de `https://`, du nom d’hôte et du port, par exemple `https://nas.example.com:5006` ; n’y mets ni le nom d’utilisateur ni le mot de passe. Sur un NAS Synology, utilise le port du paquet WebDAV Server et non la page DSM.

</Step>

<Step title="Choisir Connecter">

Tale demande au serveur son dossier racine avec ces informations avant de rien enregistrer. Un mot de passe erroné, une adresse qui n’est pas un serveur WebDAV ou un certificat que Tale ne peut pas vérifier n’enregistrent rien, et la boîte de dialogue dit quoi corriger.

</Step>

</Steps>

Tale stocke le mot de passe chiffré et ne l’affiche plus jamais. La boîte de dialogue indique ensuite **Connecté en tant que** suivi de ton compte, avec **Modifier la connexion** et **Déconnecter** à côté. La connexion est la tienne : chaque membre se connecte avec son propre compte, et tu n’as qu’une connexion à la fois.

### Si Tale n’arrive pas à se connecter

Un refus s’affiche sous le champ qu’il met en cause, l’adresse ou le mot de passe, et tout le reste au-dessus des champs. Ce que tu as saisi reste pour l’essai suivant.

| Tale indique | Que faire |
| --- | --- |
| « Cette adresse de serveur n’est pas valide. » | Utilise `https://` suivi du nom d’hôte, par exemple `https://nas.example.com:5006`, sans y mettre le nom d’utilisateur ni le mot de passe. |
| « Cette installation de Tale n’autorise pas cette adresse. » | Un serveur d’un réseau privé et une adresse en `http://` demandent l’accord de ton administration. Demande-lui cet accord ; [Autoriser le NAS dans Tale](/fr/self-hosted/configuration/synology-nas#admit-nas) est son étape. |
| « Le serveur a refusé le nom d’utilisateur ou le mot de passe. » | Vérifie les deux et réessaie. |
| « L’adresse répond, mais pas comme un serveur WebDAV. » | Sur un NAS Synology, utilise le port du paquet WebDAV Server (5006 par défaut) et non la page DSM. Si le port est le bon, ajoute à l’adresse le nom d’un dossier partagé, par exemple `https://nas.example.com:5006/share` : certains serveurs ne servent pas leur niveau supérieur. |
| « Tale n’arrive pas à joindre le serveur. » | Vérifie l’adresse et le port, et que le serveur est allumé et accessible depuis Tale. Un nom que seul ton ordinateur sait résoudre, comme un nom en `.local`, peut ne pas fonctionner depuis Tale : utilise l’adresse IP du serveur ou un nom DNS. |
| « Tale ne fait pas confiance au certificat de sécurité du serveur. » | Tale vérifie le certificat comme un navigateur, et un certificat auto-signé échoue. Le serveur a besoin d’un certificat d’une autorité reconnue, ou ton administration doit faire en sorte que Tale lui fasse confiance ; [Donner au NAS un certificat auquel Tale fait confiance](/fr/self-hosted/configuration/synology-nas#nas-certificate) est son étape. |
| « Le serveur a refusé l’accès. » | Vérifie que le compte est autorisé à lire ce dossier. Sur un NAS Synology, l’utilisateur DSM a besoin de l’autorisation pour WebDAV Server et d’un accès en lecture au dossier partagé. |
| « Le serveur n’a pas de dossier à cette adresse. » | Il a peut-être été déplacé ou supprimé. Vérifie l’adresse ou choisis un autre dossier. |
| « Ce dossier contient plus d’éléments que Tale ne peut en lister. » | Choisis un dossier qui en contient moins. |
| « Le serveur a signalé une erreur. » | Réessaie dans un instant, et vérifie le serveur si cela se reproduit. |

## Choisir ce qu’il faut importer

Une fois connecté, la boîte de dialogue liste les dossiers de premier niveau du serveur. Ouvre un dossier pour regarder dedans ; le chemin au-dessus de la liste, qui commence à **Serveur WebDAV**, te ramène vers le haut. **Rechercher des fichiers et dossiers** filtre le dossier où tu te trouves. Coche les fichiers et dossiers voulus, puis choisis **Importer (3)**, avec le nombre que tu as coché. Tu peux cocher au plus 100 éléments à la fois ; pour en importer davantage, coche plutôt le dossier qui les contient.

## Importer une fois ou garder un dossier synchronisé

**Paramètres d’importation** demande comment importer la sélection :

| Mode | Résultat |
| --- | --- |
| **Importation unique** | Copie une fois la sélection en conservant les dossiers. Les changements ultérieurs sur le serveur ne modifient pas cette copie. |
| **Importation synchronisée** | Maintient la sélection à jour. Les nouveaux fichiers arrivent lors d’un prochain passage, les fichiers modifiés sont relus et réindexés, et ceux supprimés sur le serveur sont retirés de Tale. |

Les fichiers arrivent dans le dossier que tu avais ouvert en choisissant **Téléverser des documents**, ou tout en haut de la bibliothèque si aucun n’était ouvert ; un dossier synchronisé y est créé. Sous **Assigner aux équipes**, choisis l’équipe à laquelle appartiennent les documents, **Toute l'organisation** par défaut ; le dossier d’une équipe donne son équipe à ses fichiers. [Choisir qui peut lire le document](/fr/platform/knowledge/documents#choisir-qui-peut-lire-le-document) explique l’accès. Choisis ensuite **Importer 3 éléments** ou **Synchroniser 3 éléments** ; **Retour** te ramène à la liste.

## Une importation unique

Elle reprend au plus 500 fichiers. Tale développe d’abord sur le serveur les dossiers que tu as choisis, avant de rien télécharger : une sélection de plus de 500 fichiers n’importe donc rien et indique : « Une importation unique reprend au plus 500 fichiers. Sélectionne-en moins, ou garde plutôt le dossier synchronisé. »

Tale lit les fichiers avant de répondre ; un avis, **Importation démarrée**, indique qu’il travaille. Il se termine par **Importation terminée** avec un décompte comme « 12 sur 12 fichiers importés », par un avertissement comme **3 sur 4 fichiers importés**, ou par **Échec de l’importation**. [Les avis fonctionnent comme pour les autres imports](/fr/platform/knowledge/documents#importer-depuis-microsoft-365-ou-google-drive), et les fichiers déjà importés sont ignorés quand tu importes à nouveau.

Si la connexion prend fin pendant un import, par exemple parce que le mot de passe a changé sur le serveur, la boîte de dialogue passe à **Reconnecter le serveur WebDAV** et indique combien de fichiers sont arrivés ; ils restent en place. Reconnecte-toi, puis importe à nouveau les mêmes fichiers pour récupérer le reste. Les fichiers déjà importés ne sont pas importés une seconde fois.

## Comment fonctionne une synchronisation

**Importation synchronisée** répond aussitôt. Tale enregistre une synchronisation pour chaque dossier ou fichier coché, crée le dossier qu’elle remplit et met le premier passage en file. **Synchronisation démarrée** l’indique, et les fichiers apparaissent au fur et à mesure que le passage les lit.

- Une synchronisation vérifie le serveur environ toutes les 15 minutes, avec la connexion du membre qui l’a configurée. Un fichier ajouté sur le serveur apparaît dans ce délai, puis est indexé comme un fichier téléversé.
- Tale compare la taille et la date de modification de chaque fichier, telles que le serveur les indique, avec ce qu’il détient. Un fichier qui a changé sur l’une ou l’autre est relu et réindexé ; un fichier qui n’a pas changé est ignoré à chaque passage.
- Un fichier n’est retiré de Tale que lorsque la liste de son dossier sur le serveur ne le nomme plus. Un serveur éteint, qui refuse l’accès ou qui tombe en erreur ne retire rien : le passage échoue et tes documents restent.
- Un serveur connaît un fichier par son chemin. Un fichier que tu renommes ou déplaces sur le NAS est donc une suppression et un nouveau fichier : Tale retire le document et fait entrer le fichier de nouveau, comme un nouveau document.
- Un dossier synchronisé que Tale ne trouve pas sur le serveur, parce qu’il a été renommé ou déplacé ou que son partage n’est pas monté pour l’instant, fait échouer le passage et ne retire rien. Il en va de même d’un dossier qui ne liste aucun fichier alors que Tale en détient. La synchronisation reste en place, et le passage suivant reprend le dossier dès qu’il est de retour à son adresse. Pour dire que les fichiers ont disparu pour de bon, choisis **Arrêter la synchronisation** (les documents restent) ou supprime le dossier synchronisé (les documents partent). La synchronisation d’un projet créée par l’automatisation fait exception pour un dossier renommé : elle retrouve le dossier grâce à son identifiant ([Donner à chaque dossier son propre projet](#project-per-folder)).
- Une réponse qui ne nomme pas le dossier demandé, comme une page de connexion d’un pare-feu, est une erreur et jamais un dossier vide.
- Tale ignore ce que serveurs et éditeurs laissent à côté des documents : les dossiers `@eaDir`, `#recycle` et `#snapshot` de Synology, les fichiers système comme `.DS_Store`, `Thumbs.db` et `desktop.ini`, et les fichiers de verrou et temporaires des éditeurs, comme les fichiers `~$`, `.tmp` et `.part`.
- Un fichier qui dépasse la limite de téléversement de Tale n’est pas repris, comme pour les autres imports.
- Un dossier du serveur n’est synchronisé qu’une seule fois. **Importation synchronisée** refuse un dossier qu’un projet synchronise déjà, un dossier qu’il contient et un dossier qui le contient. Elle indique que ce dossier chevauche un dossier qu’un projet synchronise et n’enregistre rien. Les fichiers du dossier d’un projet appartiennent au projet seul : la bibliothèque ne les reflète donc pas en plus. Une synchronisation que tu arrêtes n’occupe plus son dossier, si bien qu’une automatisation peut alors y créer un projet ; les fichiers qu’elle avait déjà importés restent dans la bibliothèque.

Un dossier trop grand pour être listé fait échouer le passage, et rien n’est retiré pour autant : choisis plutôt des dossiers plus petits. Les limites :

| Limite | Valeur |
| --- | --- |
| Importation unique | 500 fichiers |
| Éléments cochés à la fois | 100 |
| Liste d’un dossier | 10 000 entrées |
| Un dossier synchronisé | 20 000 fichiers et 5 000 dossiers ; les sous-dossiers au-delà de 20 niveaux ne sont pas lus |

## Après l’import

Les documents apparaissent dans le dossier et sont indexés en arrière-plan, comme un fichier téléversé. Consulte le **Statut RAG** avant de poser une question à l’assistant à leur sujet ([Lire le statut d’indexation](/fr/platform/knowledge/documents#lire-le-statut-dindexation)).

Dans la colonne **Source**, un fichier venu d’un serveur porte une icône de serveur, avec des flèches circulaires quand une synchronisation le tient à jour et les mêmes flèches barrées pour une importation unique. Survole l’icône pour lire **Serveur WebDAV (synchronisé)** ou **Serveur WebDAV (non synchronisé)**. Le filtre **Source** avec **Serveur WebDAV** n’affiche que ces fichiers.

Pour garder les fichiers et mettre fin à une synchronisation, choisis **Arrêter la synchronisation** dans le menu de la ligne du fichier ou du dossier synchronisé : les fichiers importés restent dans ton espace de travail. Supprimer l’élément synchronisé dans Tale arrête aussi sa synchronisation. Ni l’un ni l’autre ne change rien sur le serveur. Tale n’y écrit jamais : un fichier supprimé dans Tale reste donc sur le NAS.

Si un autre membre lance une importation synchronisée du même dossier sur le même serveur, la synchronisation passe à ce membre et s’exécute avec sa connexion. Un dossier qu’un projet synchronise fait exception : il appartient au projet, et son importation synchronisée est refusée.

## Modifier ou terminer la connexion

**Modifier la connexion** dans la boîte de dialogue d’import te permet de changer l’adresse, le nom d’utilisateur ou le mot de passe, et Tale les vérifie comme la première connexion. Une synchronisation établie pour l’ancienne adresse échoue avec un message qui le dit, et ses documents restent : reconnecte l’ancienne adresse, ou arrête ces synchronisations et lance-en de nouvelles. La synchronisation d’un projet créée par l’automatisation n’est établie pour aucune adresse : elle lit le NAS avec ta connexion telle qu’elle est maintenant, continue donc à la nouvelle adresse et garde ses fichiers. Si le sélecteur indique qu’un élément appartient à une autre adresse de serveur que ta connexion actuelle, repars du niveau supérieur.

**Déconnecter** demande d’abord confirmation (« Déconnecter le serveur WebDAV ? ») et supprime le mot de passe enregistré. Les documents déjà importés restent dans Tale, et les synchronisations qui utilisent cette connexion s’arrêtent tant que tu ne reconnectes pas le serveur ; leurs lignes indiquent **À reconnecter**. Un passage déjà en cours garde le mot de passe avec lequel il a commencé jusqu’à sa fin, six heures au plus ; la synchronisation s’arrête au passage suivant.

## Quand une synchronisation s’arrête

Quand un passage ne peut pas lire le serveur, la cellule **Source** de la ligne du dossier remplace les flèches circulaires par un panneau d’avertissement rouge dont l’infobulle indique **Sync en échec**, ou par une prise débranchée rouge indiquant **À reconnecter**. L’icône ouvre la cause, le début des échecs et la connexion utilisée par la synchronisation. Les fichiers déjà synchronisés restent en place.

- **À reconnecter** signifie que le serveur a refusé le mot de passe enregistré, ou que la connexion a été déconnectée. Le membre à qui appartient la connexion voit **Reconnecter le serveur WebDAV** dans ce dialogue : l’adresse et le nom d’utilisateur sont remplis, tu saisis le mot de passe, et la synchronisation reprend au passage suivant, dans environ 15 minutes. Les autres membres lisent qui demander, ou lancent une nouvelle importation synchronisée du même élément pour reprendre la synchronisation avec leur propre connexion. La synchronisation d’un projet ne se reprend pas ainsi : son dialogue, dans l’onglet **Connaissances** du projet, indique seulement qui demander.
- **Sync en échec** couvre ce qui peut passer tout seul : Tale réessaie environ toutes les 15 minutes et retire l’avis dès qu’un passage réussit. Les détails de l’erreur nomment la cause : un serveur éteint ou injoignable, un certificat expiré, un dossier trop grand pour être listé, un dossier synchronisé renommé, déplacé ou dont le partage n’est pas monté, un dossier qui ne liste aucun fichier alors que Tale en détient, un serveur que ton administration n’autorise plus (le message nomme l’hôte ; personne n’est invité à se reconnecter, et les documents restent), une synchronisation établie pour une adresse que tu as remplacée depuis, ou la synchronisation d’un projet dont le membre a quitté l’organisation ou ne peut plus modifier le projet ([Quand le membre s’en va](/fr/platform/automations/projects-from-folders#member-leaves)). La synchronisation d’un projet créée par l’automatisation suit un dossier renommé et une nouvelle adresse ; pour elle, la cause est un dossier qu’elle ne retrouve pas par son identifiant. [Ce que fait chaque cas](/fr/platform/automations/projects-from-folders#follows) les énumère.

Tale ne met jamais sur le compte du mot de passe un serveur seulement absent : un délai dépassé, une connexion refusée ou une erreur du serveur fait échouer un passage, et le suivant réessaie.

Un passage qui atteint sa limite de temps de six heures n’est pas non plus un échec : il s’arrête après le fichier en cours, garde ce qu’il a lu et n’affiche aucun panneau d’avertissement, et le passage suivant continue. Un redémarrage de Tale n’arrête un passage de la même façon que si le fichier en cours, ou le listage du dossier, se termine dans les 90 secondes pendant lesquelles un worker attend ses jobs par défaut. Un redémarrage pendant un listage ou un téléchargement plus long coupe le passage en plein milieu : cela n’affiche pas non plus de panneau d’avertissement, et la synchronisation continue environ 30 à 45 minutes plus tard.

Le membre à qui appartient la connexion est aussi prévenu par la cloche et par e-mail : immédiatement quand le serveur refuse le mot de passe enregistré, sinon dès que la synchronisation échoue depuis une heure ([Recevoir les alertes par e-mail](/fr/platform/member/preferences#notification-email)).

## Donner à chaque dossier son propre projet {#project-per-folder}

Au lieu d’importer un dossier dans la bibliothèque, une automatisation peut faire un projet de chaque dossier d’un dossier du NAS, qui porte son nom et ne contient que ses propres fichiers. Elle lit le NAS avec la connexion du membre que tu désignes, qui doit donc rester en place, et le serveur doit donner un identifiant à ses dossiers. [Transformer chaque dossier de ton NAS en projet](/fr/platform/automations/projects-from-folders) t’accompagne pas à pas.

La synchronisation d’un tel projet connaît son dossier par l’identifiant que le serveur lui donne, pas par son chemin. Un dossier renommé sur le NAS est retrouvé sous son nouveau nom, et les fichiers du projet restent les mêmes documents. Il en va de même quand le dossier qui le contient est renommé et que l’automatisation connaît le nouveau chemin, et quand tu reconnectes le NAS à une autre adresse. [Ce que fait un renommage, un déplacement ou une nouvelle adresse](/fr/platform/automations/projects-from-folders#follows) énumère ce que fait chaque changement et ce que dit une synchronisation qui ne retrouve pas son dossier.

## Alternatives

- Copie les fichiers du NAS sur ton ordinateur et utilise **Téléverser des documents > Depuis ton appareil**. Rien ne demande d’accord, et rien ne reste synchronisé.
- Fais plutôt pousser les fichiers par le NAS. Tale exploite son propre serveur WebDAV ([Ouvrir les documents Tale avec WebDAV](/fr/platform/connectors/webdav)), et Cloud Sync de Synology peut y envoyer un dossier partagé. Cela demande un mot de passe d’application, que les Propriétaires, Admins et Développeurs peuvent générer. Nous n’avons pas fait tourner cette combinaison ; [Pousser plutôt : Cloud Sync vers le serveur WebDAV de Tale](/fr/self-hosted/configuration/synology-nas#push-route) dit ce qui est connu.
