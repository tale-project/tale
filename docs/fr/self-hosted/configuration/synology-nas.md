---
title: Utiliser un NAS Synology avec Tale
description: Place les fichiers de Tale sur le stockage d’un NAS, ou synchronise dans la base de connaissances les documents d’un NAS Synology. Ce que chaque voie exige et ce que nous n’avons pas testé.
---

Un NAS Synology peut servir un déploiement Tale de deux façons, et chacune appelle sa propre réponse. Comme emplacement des données de Tale, il ne convient qu’en partie : DSM 7 n’a pas de serveur S3 que le stockage de fichiers de Tale puisse utiliser, si bien que les fichiers arrivent sur le NAS sous la forme d’un volume que l’hôte Docker monte depuis le NAS. Comme source de documents, il est pris en charge : un membre connecte le serveur WebDAV du NAS, et Tale copie dans la base de connaissances les dossiers qu’il choisit, une seule fois ou en les tenant à jour.

| Tu veux                                                   | Ce qui fonctionne                                                                                                                                                                                                      | Section                                                                       |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Garder les données de Tale sur le NAS                     | Le stockage de fichiers sur du stockage iSCSI ou NFS du NAS, ou sur un service compatible S3 que tu exploites. Les bases restent sur des disques locaux ou sur un LUN iSCSI. | [Garder les données de l’instance sur le NAS](#keep-data)                     |
| Rendre consultables les fichiers déjà présents sur le NAS | Les membres connectent le serveur WebDAV du NAS et importent des fichiers une fois ou gardent un dossier synchronisé.                                                                                                  | [Synchroniser les fichiers du NAS dans la base de connaissances](#sync-files) |
| Transformer chaque dossier du NAS en projet | Une automatisation lit un dossier du NAS et garde un projet pour chaque dossier qu’il contient, si le NAS donne un identifiant à ses dossiers. | [Transformer chaque dossier du NAS en projet](#project-per-folder) |

## Avant de commencer

Trois rôles se retrouvent dans ce guide : l’administrateur DSM, qui exploite le NAS, l’opérateur de Tale, qui possède l’environnement et les conteneurs du déploiement, et les membres, qui connectent le NAS sous **Connaissances > Documents**. Une même personne peut tenir les trois rôles. Les noms de menus DSM sont ceux de son interface anglaise ; DSM les affiche dans ta langue.

Demande d’abord quelle version de DSM tourne sur le NAS et quelle version du paquet WebDAV Server est installée. Synology publie la version 2.4.9 du paquet pour DSM 7.2 et suivants, et la 2.4.8 pour DSM 7.0 et 7.1.

Nous n’avions pas de matériel Synology. Tout ce que ce guide dit de DSM vient de la documentation de Synology, et [la dernière section](#verified) indique ce que nous avons vérifié du côté de Tale et ce que nous n’avons pas vérifié.

## Garder les données de l’instance sur le NAS {#keep-data}

Tale garde trois sortes de données, et [déplacer l’une ne déplace pas les autres](/fr/self-hosted/configuration/data-residency) :

| Données                                                                        | Dans le stack fourni                                          | Paramètre                |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------- | ------------------------ |
| Enregistrements applicatifs : utilisateurs, chats, exécutions, données d’audit | Base `tale_app` du service `db`, volume `db-data`             | `DATABASE_URL`           |
| Connaissances : texte extrait, embeddings, index de recherche                  | Base `tale_knowledge`, dans le même service et le même volume | `KNOWLEDGE_DATABASE_URL` |
| Fichiers d’origine : documents, pièces jointes, audio, médias générés          | Le service `object-store` (MinIO), volume `object-store-data`     | `OBJECT_STORE_*`         |

Les fichiers d’origine sont le candidat naturel pour un NAS : il leur faut un système de fichiers ou un point d’accès S3, rien d’autre.

### Ce qu’un NAS Synology offre et ce qu’il n’offre pas {#nas-offers}

Le stockage de fichiers de Tale parle S3, et DSM n’a pas de serveur S3 pour lui :

- Le Package Center de DSM 7.x n’a aucun paquet S3, MinIO ni stockage objet. Le seul serveur S3 de Synology, [S3 API Server](https://www.synology.com/en-us/releaseNote/S3APIServer), est réservé au cluster GS3400 : DSM Enterprise sur au moins cinq nœuds.
- Ne prévois pas d’installer MinIO sur le NAS comme stockage de fichiers de Tale. Synology ne publie aucun paquet MinIO, et le [dépôt communautaire](https://github.com/minio/minio) de MinIO est archivé et distribué uniquement sous forme de sources. Le stack de Tale fait déjà tourner un conteneur MinIO, le service `object-store` ; la section suivante donne à son volume une place sur le NAS. C2 Object Storage de Synology parle S3, mais c’est un service cloud payant, pas un logiciel sur ton NAS.

Ce qu’un NAS offre en revanche, c’est du stockage qu’un hôte Linux monte par le réseau : iSCSI et NFS. La section suivante s’appuie là-dessus.

### Placer les fichiers de Tale sur le stockage du NAS {#blob-on-nas}

Fais tourner Tale sur un hôte Docker Linux dédié, et donne au volume `object-store-data`, où écrit le stockage objet fourni, une place sur le NAS. Garde les bases (`db-data`) sur les disques locaux de l’hôte ou sur un LUN iSCSI. Nous déconseillons NFS pour les bases : Postgres compte sur le fait que chaque écriture confirmée par fsync se trouve sur un support stable, et un système de fichiers réseau peut mettre des écritures en cache ou perdre sa connexion, ce qui n’arrive pas avec un disque local. C’est notre recommandation, pas celle de Synology.

L’hôte atteint le stockage du NAS de deux façons :

- **iSCSI.** Dans DSM, le paquet SAN Manager le fournit : crée un LUN et une cible (target), puis autorise l’hôte Docker comme initiateur. iSCSI utilise le port 3260. L’hôte se connecte à la cible, crée un système de fichiers sur le LUN et le monte ; le système de fichiers est donc ton choix.
- **NFS.** Active NFS sous **Control Panel > File Services > NFS**, puis donne à l’hôte Docker l’accès au dossier partagé sous **Control Panel > Shared Folder > Edit > NFS Permissions > Create**. Le partage est exporté sous `/<volume>/<share>`, par exemple `/volume1/tale-blobs`. Synology indique les versions NFS 2, 3, 4 et 4.1, la 4.1 seulement sur certains modèles. NFSv3 demande la règle de pare-feu « Mac/Linux file server », NFSv4 demande que les domaines de correspondance d’identifiants du NAS et de l’hôte concordent, et les partages en HFS+ ou exFAT ne peuvent pas être exportés.

<Warning>

Nous n’avons pas fait tourner le stockage objet fourni avec Tale sur du stockage NAS : considère cet agencement comme non testé. Une chose, nous l’avons vérifiée : MinIO n’a pas besoin d’attributs étendus. Sur un système de fichiers qui les refusait avec `Not supported` (un montage bind macOS sous Docker Desktop), l’image MinIO fournie a démarré, a stocké un objet avec son type de contenu et son ETag, et a rendu les mêmes octets ; elle garde les métadonnées d’un objet dans un fichier à côté de lui (`xl.meta`). Nous n’avons pas vérifié MinIO sur un partage NFS ou un LUN iSCSI, ni ce que MinIO lui-même recommande pour les systèmes de fichiers réseau. Lis-le avant de compter sur NFS. Le conteneur tourne en root (l’image indique `uid=0`) : l’export ou le système de fichiers doit donc autoriser root à écrire.

</Warning>

Monte le stockage sur l’hôte Docker, puis vérifie que root peut y écrire, comme le fera le conteneur. Remplace `/mnt/tale-blobs` par ton chemin :

```bash
docker run --rm -v /mnt/tale-blobs:/data alpine:3.22 sh -c '
  touch /data/write-test && rm /data/write-test && echo writable'
```

Un point de montage où root peut écrire affiche `writable`. Toute erreur signifie que le stockage objet ne pourra pas y écrire non plus.

Rattache ensuite le stockage au volume dans un fichier Compose que tu maintiens toi-même ; [Gérer Compose toi-même](/fr/self-hosted/install/own-compose) décrit l’agencement fourni. Les deux variantes ci-dessous sont des exemples. Docker Compose les accepte fusionnées avec le `compose.yml` du dépôt, mais nous n’avons monté aucun NAS Synology avec l’une ou l’autre.

<Tabs>

<Tab title="LUN iSCSI ou tout répertoire monté">

```yaml
# compose.override.yml (exemple)
volumes:
  object-store-data:
    driver: local
    driver_opts:
      type: none
      o: bind
      device: /mnt/tale-blobs
```

`/mnt/tale-blobs` est l’endroit où l’hôte monte le système de fichiers du LUN. Monte-le avant que Docker démarre le stack, et fais dépendre le démarrage de ce montage : si le montage manque, le répertoire est vide et le stockage objet écrirait sur le disque de l’hôte lui-même. `db-data` accepte le même override, mais seulement avec un LUN.

</Tab>

<Tab title="Export NFS">

```yaml
# compose.override.yml (exemple)
volumes:
  object-store-data:
    driver: local
    driver_opts:
      type: nfs
      o: addr=192.168.1.20,nfsvers=4.1,rw,hard
      device: ':/volume1/tale-blobs'
```

`addr` est le NAS et `device` le chemin d’export. Mets `nfsvers` sur une version que ton NAS propose : `4.1` est la plus haute que Synology indique, et seulement sur certains modèles. Un montage impossible échoue au démarrage du stack. Docker monte le partage depuis l’hôte Docker : cet hôte a donc besoin d’une permission NFS sur le partage.

</Tab>

</Tabs>

Mets cela en place avant le premier envoi. Les options d’un volume Docker sont figées à sa création : un `object-store-data` existant garde le stockage qu’il a, et déplacer les fichiers qu’il contient est une migration à part ; [Choisir et déplacer les stockages](/fr/self-hosted/configuration/data-residency) explique comment des fichiers passent d’un stockage à l’autre. `tale deploy` génère son propre fichier Compose et ne lit `compose.override.yml` que dans `tale dev` : cet agencement demande donc ton propre fichier Compose.

### Utiliser plutôt un service compatible S3 {#s3-service}

Tale peut garder les fichiers d’origine dans n’importe quel service compatible S3, pour tout le déploiement (`OBJECT_STORE_*`) ou pour une organisation (**Paramètres > Résidence des données > Stockage d'objets**). [Choisir et déplacer les stockages](/fr/self-hosted/configuration/data-residency) donne les étapes. Trois points comptent à côté d’un NAS :

- Les navigateurs des membres envoient et téléchargent par des URLs présignées : le service doit donc être joignable depuis les navigateurs, pas seulement depuis le backend. Pour la valeur par défaut du déploiement, cette adresse est celle de `OBJECT_STORE_PUBLIC_ENDPOINT` ; pour le bucket d’une organisation, c’est le point d’accès enregistré dans sa connexion. Donne-lui une adresse https avec un certificat auquel les navigateurs font confiance : un navigateur refuse d’envoyer des fichiers d’une page https vers une adresse http simple.
- Un bucket sur un réseau privé est refusé avec `PRIVATE_HOST_BLOCKED`, sauf si l’opérateur définit `TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1`. Ce réglage ne lève que la vérification propre de Tale. Sous Docker, le pare-feu sortant des conteneurs du backend rejette aussi les adresses privées, et ce réglage ne l’ouvre pas. Nous n’avons pas testé un bucket sur le LAN ; [Autoriser le NAS dans Tale](#admit-nas) décrit ce qui ouvre le pare-feu pour une adresse listée.
- Pour un service dont aucune autorité publique n’a signé le certificat, le backend doit connaître l’autorité qui l’a signé : voir [Donner au NAS un certificat auquel Tale fait confiance](#nas-certificate).

<Warning>

`TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1` ne vise pas un seul bucket. Elle permet au backend d’appeler des fournisseurs de modèles et des points d’accès S3 sur toutes les adresses privées. Lis les autorisations de réseau privé dans [Sécuriser un déploiement de production](/fr/self-hosted/operate/security/hardening) avant de la définir. La source de fichiers WebDAV n’en a pas besoin : `TALE_WEBDAV_SOURCE_HOSTS` laisse passer le NAS par le pare-feu à elle seule.

</Warning>

Nous ne recommandons aucun serveur en particulier. Aucun ne garde les fichiers sur le NAS, à moins de stocker ses objets sur le stockage du NAS, ce qui est l’agencement ci-dessus avec un service entre les deux.

### Faire tourner Tale sur le NAS lui-même {#tale-on-nas}

Nous n’avons pas fait tourner Tale sur un NAS et nous ne promettons pas que cela fonctionne. Voici les contraintes que Synology documente pour Container Manager ([notes de version](https://www.synology.com/en-us/releaseNote/ContainerManager)) et celles que Tale ajoute :

- Les projets Compose demandent DSM 7.2 ou plus récent. La ligne de commande `docker compose` vient avec Container Manager 24.0.2-1543, soit DSM 7.2.1 et suivants ; les builds 1606 et 1706 demandent DSM 7.3 et 7.4.
- Container Manager n’est pas réservé aux modèles Plus. Les modèles ARM pris en charge forment une liste courte, par exemple DS420j, DS223, DS220j, DS120j et DS423 ; des modèles plus anciens comme DS218, DS118 et DS418 n’y figurent pas.
- Synology ne documente aucun minimum de RAM. La documentation de Tale n’en indique pas non plus pour cette version, et nous n’avons pas mesuré ce qu’il faut à un NAS.
- Les paramètres d’un conteneur ne peuvent plus être modifiés une fois celui-ci créé ; Synology indique de dupliquer le conteneur pour les changer.
- Tale demande Docker Engine 24.0 ou plus récent avec Compose, le socket Docker pour le spawner de sandbox, et `NET_ADMIN` pour les services backend ([Gérer Compose toi-même](/fr/self-hosted/install/own-compose)). Nous n’avons pas vérifié si Container Manager les fournit.

### Sauvegarder ce qui vit sur le NAS {#nas-backups}

Un NAS qui contient des données de Tale ajoute un second endroit à sauvegarder. [Sauvegardes et restauration](/fr/self-hosted/operate/backups-and-restore) liste ce qu’il faut pour une instance récupérable. Avec ton propre fichier Compose, ta procédure de sauvegarde couvre ces stockages, et la copie de `object-store-data` sur le NAS en fait partie.

- Le snapshot de la CLI capture le volume `object-store-data` par son nom. Nous n’avons pas vérifié si une copie Hyper Backup d’un stockage en fonctionnement se restaure proprement : restaure une copie de test dans un volume neuf et lis un fichier via Tale avant de t’y fier.
- Un service compatible S3, le bucket d’une organisation et une base externe sont hors du snapshot de la CLI. Leur sauvegarde t’incombe.
- Hyper Backup peut envoyer un partage vers des dossiers partagés locaux, un autre NAS, des serveurs rsync, C2, Dropbox, Google Drive, Azure, S3 et d’autres services compatibles S3. Une sauvegarde multiversion ne se lit qu’avec Hyper Backup, Hyper Backup Explorer ou Hyper Backup Vault ; seuls les dossiers partagés locaux et les serveurs rsync peuvent garder des sauvegardes à version unique sous forme de fichiers ordinaires. Prévois la restauration en conséquence.
- Hyper Backup ne comprend pas un répertoire de base de données en fonctionnement. C’est notre recommandation, pas celle de Synology : ne le laisse pas copier un LUN qui porte un Postgres en marche. Exporte `tale_app` et `tale_knowledge` avec `pg_dump` depuis le conteneur `db` vers un dossier partagé, à intervalles réguliers, et sauvegarde ce dossier. La restauration documentée de Tale est celle du snapshot de la CLI : teste donc la restauration d’un dump avant de t’y fier.

## Synchroniser les fichiers du NAS dans la base de connaissances {#sync-files}

Tale peut lire un NAS directement. Un membre connecte le serveur WebDAV du NAS sous **Téléverser des documents > Depuis un serveur WebDAV** dans **Connaissances > Documents**, le parcourt, puis importe des fichiers une fois ou garde un dossier synchronisé. Une synchronisation analyse le NAS environ toutes les 15 minutes. Tale ne fait que lire : il liste les dossiers et télécharge les fichiers, sans jamais rien écrire, renommer ni supprimer sur le NAS. [Importer depuis un serveur WebDAV ou un NAS Synology](/fr/platform/knowledge/webdav-import) couvre le côté du membre. Cette section couvre ce que l’administrateur DSM et l’opérateur de Tale doivent d’abord mettre en place.

### Activer WebDAV Server et créer un utilisateur {#dsm-webdav}

1. Installe le paquet **WebDAV Server** depuis le Package Center ([tutoriel de Synology](https://kb.synology.com/en-us/DSM/tutorial/How_to_access_files_on_Synology_NAS_with_WebDAV)). WebDAV est ce paquet à part : Synology ne documente aucun point d’accès WebDAV dans Synology Drive Server.
2. Dans les réglages HTTP/HTTPS du paquet, note les ports : par défaut 5005 pour HTTP et 5006 pour HTTPS ([aide de Synology](https://kb.synology.com/en-us/DSM/help/WebDAVServer/webdav_server?version=7)). Tale se connecte au port HTTPS.
3. Crée un utilisateur DSM réservé à Tale. Sur son onglet **Applications**, mets **WebDAV Server** sur **Allowed**. Sur son onglet **Permissions**, donne-lui **Read** sur les dossiers partagés que Tale doit voir et sur rien d’autre. Les permissions de partage de DSM s’appliquent à WebDAV ([page de dépannage de Synology](https://kb.synology.com/en-us/DSM/tutorial/How_to_fix_WebDAV_connection_issues)).
4. Laisse WebDAV anonyme désactivé.

Un utilisateur dédié en lecture seule convient à Tale, parce que Tale ne fait que lire. Il limite aussi les dégâts d’un mot de passe divulgué, ce qui compte ici : Synology range WebDAV Server parmi les services qui ne prennent pas en charge l’authentification à double facteur ([liste de Synology](https://kb.synology.com/en-us/DSM/tutorial/OTP_packages_supportability)). Donne à l’utilisateur un long mot de passe aléatoire.

Décide avec quel compte DSM les membres se connectent. Chaque membre saisit un nom d’utilisateur et un mot de passe dans sa propre connexion. Avec un compte partagé, quiconque connaît le mot de passe peut synchroniser tout ce que le compte peut lire. Avec un compte par membre, DSM continue de décider qui lit quoi, et chaque compte a besoin de **WebDAV Server** sur **Allowed**. Dans les deux cas, ce qu’une synchronisation amène devient une copie dans Tale, régie par les règles de Tale et non par celles de DSM : les documents sont visibles par toute l’organisation par défaut ([Choisir qui peut lire le document](/fr/platform/knowledge/documents#choisir-qui-peut-lire-le-document)).

### Donner au NAS un certificat auquel Tale fait confiance {#nas-certificate}

Tale vérifie le certificat du NAS comme le fait un navigateur, et aucun réglage par connexion ne l’en dispense. Un certificat qu’aucune autorité publique n’a signé, par exemple un certificat auto-signé, fait échouer la connexion : le membre apprend que Tale ne fait pas confiance au certificat de sécurité du serveur. Il y a deux issues, et la première n’exige rien dans Tale.

**Utiliser un certificat d’une autorité publique.** Dans DSM, ouvre **Control Panel > Security > Certificate**, choisis **Add**, puis **Get a certificate from Let's Encrypt**. Pour ton propre domaine, Let's Encrypt doit joindre le NAS sur le port 80 depuis Internet (le défi HTTP-01) ; un certificat générique (wildcard) n’existe que pour les noms Synology DDNS comme `name.synology.me`. Un tel certificat est valable 90 jours et DSM le renouvelle. Affecte-le ensuite à WebDAV Server sous **Settings**, sur la même page : le port HTTPS du paquet utilise le certificat que DSM lui affecte. Les membres saisissent le nom qui figure sur le certificat, par exemple `https://name.synology.me:5006`.

**Faire confiance au certificat propre du NAS.** Choisis cette voie quand le NAS n’a pas de nom public. Un certificat auto-signé que DSM crée est valable un an. À son expiration, toute synchronisation échoue tant que le NAS n’a pas de certificat valide, et tant que Tale ne fait pas confiance au nouveau si son autorité a changé. Deux points à connaître d’abord. L’adresse doit utiliser un nom que le certificat énumère : un certificat pour `nas.lan` ne couvre pas `192.168.1.20`. Et ce que tu remets à Tale est de confiance pour toute connexion TLS sortante du backend, pas seulement pour le NAS : remets le certificat propre du NAS ou une autorité privée que tu contrôles, jamais un lot de certificats étendu.

Donne à Tale le certificat de l’autorité qui a signé le certificat du NAS. Le certificat d’un serveur signé par une autorité n’est pas accepté seul ; un certificat auto-signé, qui est sa propre autorité, l’est.

<Warning>

L’export de certificat de DSM contient la clé privée du NAS. Synology décrit le fichier exporté comme contenant le certificat, la clé privée et le certificat racine auto-signé. Ne sors de l’archive que les fichiers de certificat, et ne mets jamais la clé privée dans `.env`, dans un fichier que Tale lit ni dans un conteneur. La première ligne d’une clé privée est `-----BEGIN PRIVATE KEY-----` ou `-----BEGIN RSA PRIVATE KEY-----`, celle d’un certificat `-----BEGIN CERTIFICATE-----`. En dernier garde-fou, Tale refuse une valeur qui contient une clé privée.

</Warning>

1. Exporte le certificat dans DSM avec **Action > Export certificate** sur la page des certificats, et garde le certificat racine, un fichier PEM.
2. Transforme le fichier en une ligne de base64 :

   ```bash
   base64 < nas-cert.pem | tr -d '\n'
   ```

3. Mets la ligne dans le `.env` du déploiement sous le nom `TALE_EXTRA_CA_CERTS_B64` :

   ```dotenv .env
   TALE_EXTRA_CA_CERTS_B64=<la ligne de l’étape 2>
   ```

4. Recrée les services qui font tourner l’image de Tale : dans un workspace, lance `tale deploy` ; dans un fichier Compose à toi, recrée `backend-api` et `backend-worker`. Au démarrage d’un conteneur, son entrypoint décode la valeur dans un fichier et y pointe `NODE_EXTRA_CA_CERTS`, la variable de Node ; le journal du conteneur indique alors `Trusting the certificate authority in TALE_EXTRA_CA_CERTS_B64 for outbound TLS`.

Une valeur qui n’est pas le base64 de certificats PEM, ou qui contient une clé privée, est refusée en bloc : le journal indique `TALE_EXTRA_CA_CERTS_B64 is not the base64 of PEM certificates, or it holds a private key — ignored`, et le service démarre sans elle. Un fichier que tu as monté et nommé dans `NODE_EXTRA_CA_CERTS` l’emporte sur la valeur, et le journal le dit aussi. Un workspace déployé avec `tale deploy` transmet le `.env` du projet à chaque service qui fait tourner l’image de Tale : la valeur les atteint donc tous. Sur Kubernetes, ajoute la clé au Secret `tale-env`, que les Deployments du backend lisent avec `envFrom`.

**Monter plutôt le fichier.** Dans un fichier Compose que tu maintiens, tu peux monter le fichier PEM et régler `NODE_EXTRA_CA_CERTS`, la variable propre à Node, sur `backend-api` et `backend-worker`. Garde le fichier lisible par l’utilisateur sous lequel tourne le backend (mode `0644`) :

```yaml
# compose.override.yml (exemple)
services:
  backend-api:
    environment:
      NODE_EXTRA_CA_CERTS: /etc/tale/nas-ca.pem
    volumes:
      - ./certs/nas-ca.pem:/etc/tale/nas-ca.pem:ro
  backend-worker:
    environment:
      NODE_EXTRA_CA_CERTS: /etc/tale/nas-ca.pem
    volumes:
      - ./certs/nas-ca.pem:/etc/tale/nas-ca.pem:ro
```

Node lit la variable une seule fois, au démarrage du processus. Il ne s’arrête pas quand le fichier manque ou n’est pas lisible : il écrit `Ignoring extra certs from` et le chemin dans le journal, puis continue sans eux. Si les membres voient encore l’erreur de certificat, cherche cette ligne dans le journal de `backend-api`.

### Autoriser le NAS dans Tale {#admit-nas}

Le backend de Tale contacte le NAS à la demande d’un membre, depuis l’intérieur de ton réseau : c’est donc toi qui décides quels serveurs un membre peut atteindre. Un hôte d’Internet est joint en https sans autre réglage. Un hôte d’un réseau privé, comme un NAS à `192.168.1.20` ou `nas.lan`, et toute adresse `http://` simple sont refusés tant que tu n’as pas listé l’hôte dans `TALE_WEBDAV_SOURCE_HOSTS`, dans l’environnement du backend :

```dotenv .env
TALE_WEBDAV_SOURCE_HOSTS=192.168.1.20,nas.lan
```

- Sépare les entrées par des virgules ; les points-virgules, les espaces et les sauts de ligne fonctionnent aussi. Chacune est un nom d’hôte ou une adresse IP nu : ni `https://`, ni port, ni chemin, ni joker, ni plage réseau.
- Une entrée correspond exactement, sans tenir compte de la casse. `192.168.1.20` n’autorise pas `192.168.1.21`, et `nas.lan` n’autorise pas `files.nas.lan`. Écris l’hôte comme les membres le saisiront. Un nom compte comme privé quand il se résout en une adresse privée.
- Un hôte listé peut aussi être joint en `http://` simple, sur le port 5005. Le mot de passe voyage alors en clair à chaque requête : réserve http simple à un réseau de confiance.
- Les adresses de métadonnées cloud restent refusées, quoi que la liste indique, de même que le reste de la plage link-local (`169.254.0.0/16`), `0.0.0.0/8` et les plages multicast et réservées, lorsqu’une entrée est elle-même une telle adresse. Une adresse de bouclage (`127.0.0.1`, `localhost`) peut figurer dans la liste, car c’est là que se trouve un serveur de test ; un NAS n’en a jamais besoin, et elle laisserait les membres atteindre les services propres au backend : ne l’inscris pas.
- La liste vaut pour tout le déploiement : tout membre qui peut écrire dans la base de connaissances, dans n’importe quelle organisation, peut demander à Tale de se connecter à un hôte listé, avec les identifiants qu’il saisit.
- Retire un hôte de la liste et les synchronisations qui l’utilisaient échouent avec un message qui nomme l’hôte. Les documents qu’elles ont apportés restent, et personne n’est invité à se reconnecter.

Deux endroits lisent la liste. Le backend la lit à chaque connexion d’un membre et à chaque passage d’une synchronisation. Sous Docker, l’entrypoint du conteneur la lit une fois de plus, au démarrage du conteneur, car les conteneurs du backend portent leur propre pare-feu sortant : il rejette les plages IPv4 privées `10.0.0.0/8`, `172.16.0.0/12` et `192.168.0.0/16`, sauf les réseaux auxquels le conteneur est rattaché et le DNS vers ses résolveurs, et il rejette toujours les adresses link-local, dont celle des métadonnées cloud. Un NAS de ton LAN se trouve dans l’une de ces plages : pour chaque adresse IPv4 de la liste, et pour les adresses en lesquelles chaque nom d’hôte se résout à ce moment-là, l’entrypoint ajoute donc une règle qui la laisse passer, avant les rejets, et écrit `TALE_WEBDAV_SOURCE_HOSTS: <hôte> passes the egress fence` dans le journal du conteneur (`<nom> (<adresse>)` pour un nom d’hôte). Rien d’autre de l’espace privé ne s’ouvre, et aucune règle n’est créée pour une adresse link-local, de bouclage ou de `0.0.0.0/8`. Les entrées IPv6 n’ont besoin d’aucune règle, puisque le pare-feu ne concerne que l’IPv4. `TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1` n’est pas nécessaire pour la source de fichiers WebDAV, et il ne change rien au pare-feu.

Comme l’entrypoint ne résout un nom qu’une fois, au démarrage :

- Un NAS dont l’adresse change demande une adresse fixe, par exemple une réservation DHCP, ou un redémarrage du conteneur pour qu’il résolve à nouveau le nom.
- Un nom qui ne se résout pas au démarrage écrit `TALE_WEBDAV_SOURCE_HOSTS: <nom> does not resolve — no pass-rule for it` dans le journal, et le service démarre quand même. Les membres voient alors que Tale n’arrive pas à joindre le serveur, jusqu’à ce que le conteneur redémarre avec le nom résolu.
- La règle ouvre l’adresse, pas un nom ni un port : tout ce qui répond à cette adresse est joignable depuis le conteneur.

Applique un changement en recréant `backend-api` et `backend-worker` ou, dans un workspace, en lançant `tale deploy`. Le backend et l’entrypoint lisent tous deux l’environnement avec lequel le conteneur a été créé, et `docker compose restart` garde l’ancien. Sur Kubernetes, la NetworkPolicy remplace ce pare-feu : étends sa dernière règle à l’adresse du NAS, comme le décrit [Déployer sur Kubernetes](/fr/self-hosted/install/kubernetes).

### Rendre le NAS joignable depuis Tale {#reach-nas}

- **Même réseau.** Un NAS sur le réseau de l’hôte Docker, ou sur un VPN qu’ils partagent, n’exige rien de plus que les réglages ci-dessus.
- **QuickConnect ne transporte pas WebDAV**, ni SMB, NFS, FTP ou les applications tierces. Une adresse QuickConnect ne sert à rien ici.
- **Un hôte Tale ailleurs**, dans un centre de données par exemple, joint le NAS par un nom public avec redirection de port (Synology DDNS ou ton propre domaine, port 5006 redirigé vers le NAS) ou par un VPN entre les deux. Le catalogue de paquets de DSM 7.4 comprend VPN Server et Tailscale. Une adresse de VPN est privée pour Tale : liste-la dans `TALE_WEBDAV_SOURCE_HOSTS`. Rediriger un port expose le login WebDAV du NAS à Internet : limite-le à l’adresse de ton hôte Tale là où ton routeur ou ton pare-feu le permet.
- **Le reverse proxy de DSM**, sous **Control Panel > Login Portal > Advanced > Reverse Proxy**, peut rediriger le HTTPS du port 443 vers les ports WebDAV. Nous n’avons pas testé WebDAV derrière lui.

### Connecter et vérifier {#connect-check}

Un membre qui peut écrire dans la base de connaissances connecte le NAS : il ouvre **Connaissances > Documents**, choisit **Téléverser des documents > Depuis un serveur WebDAV**, puis saisit l’adresse, le nom d’utilisateur DSM et le mot de passe. L’adresse est `https://<nas>:5006`, ou `https://<nas>:5006/<share>` pour démarrer dans un seul partage. Tale interroge le serveur sur son dossier racine avec ces identifiants avant de rien garder : un mot de passe mal saisi, une adresse qui n’est pas un serveur WebDAV ou un certificat que Tale ne peut pas vérifier n’enregistrent donc rien.

La connexion appartient au membre : une par membre et par organisation. La boîte de dialogue affiche l’adresse et le nom d’utilisateur, jamais le mot de passe, que Tale stocke chiffré avec `ENCRYPTION_SECRET_HEX`. Remplacer cette clé rend toutes les connexions enregistrées illisibles : les membres doivent alors se reconnecter. Garde-la donc stable ([Référence des variables d’environnement](/fr/self-hosted/configuration/environment-reference)).

Vérifie tout le chemin avec un petit fichier importé une fois, puis un petit dossier gardé synchronisé. Le premier passage est mis en file aussitôt et les changements suivants arrivent environ toutes les 15 minutes. Tale ignore ce qu’un partage garde pour lui et ce que laissent les éditeurs : `@eaDir`, `#recycle`, `#snapshot` et dossiers semblables, `.DS_Store`, `Thumbs.db`, `desktop.ini`, les fichiers de verrou `~$` et les téléchargements temporaires.

Si Tale dit que l’adresse répond mais pas comme un serveur WebDAV, mets un partage dans l’adresse : `https://<nas>:5006/<share>`. Une application WebDAV tierce signale que le WebDAV Server de DSM répond 405 à sa racine. Nous n’avons pas pu le vérifier.

### Quand la connexion échoue {#connect-fails}

| Ce que le membre voit                                                | Ce que cela signifie le plus souvent                                                                                                                                                                                                                                                                      | Que faire                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| « Cette installation de Tale n’autorise pas cette adresse. »         | L’hôte n’est pas dans `TALE_WEBDAV_SOURCE_HOSTS`, ou il est écrit autrement que l’adresse saisie.                                                                                                                                                                                                         | Liste l’hôte exactement comme il est saisi, sans port, et recrée les services du backend.                                                                                                                                                                    |
| « Tale n’arrive pas à joindre le serveur. »                          | Une mauvaise adresse ou un mauvais port, un NAS éteint, WebDAV Server à l’arrêt, une adresse QuickConnect, un nom `.local` que les conteneurs ne savent le plus souvent pas résoudre ou, sous Docker, un nom listé qui ne se résolvait pas au démarrage du conteneur, ou une adresse qui a changé depuis. | Teste depuis le conteneur du backend, comme plus bas. Utilise une adresse IP ou un nom DNS que ton résolveur connaît. Cherche `does not resolve` dans le journal du backend, donne au NAS une adresse fixe et redémarre le conteneur une fois le nom résolu. |
| « Tale ne fait pas confiance au certificat de sécurité du serveur. » | Un certificat auto-signé ou signé par une autorité privée, un certificat expiré, ou un nom de l’adresse que le certificat n’énumère pas.                                                                                                                                                                  | Voir [Donner au NAS un certificat auquel Tale fait confiance](#nas-certificate).                                                                                                                                                                             |
| « L’adresse répond, mais pas comme un serveur WebDAV. »              | L’adresse de DSM a été utilisée au lieu du port de WebDAV Server, WebDAV Server n’est pas installé ou ne tourne pas, ou la racine n’est pas servie.                                                                                                                                                       | Utilise le port 5006, vérifie le paquet et mets un partage dans l’adresse.                                                                                                                                                                                   |
| « Le serveur a refusé le nom d’utilisateur ou le mot de passe. »     | Un nom d’utilisateur ou un mot de passe mal saisi.                                                                                                                                                                                                                                                        | Vérifie les deux. Si un mot de passe a changé sur le NAS, le membre se reconnecte.                                                                                                                                                                           |
| « Le serveur a refusé l’accès. »                                     | L’utilisateur ne peut pas lire ce dossier, ou n’a pas le droit d’utiliser WebDAV Server.                                                                                                                                                                                                                  | Vérifie les onglets **Permissions** et **Applications** de l’utilisateur DSM.                                                                                                                                                                                |
| **À reconnecter** sur un dossier synchronisé                         | Le NAS a refusé le mot de passe enregistré, parce qu’il a changé ou que `ENCRYPTION_SECRET_HEX` a été remplacée.                                                                                                                                                                                          | Le membre reconnecte le serveur ; ses documents restent.                                                                                                                                                                                                     |
| **Sync en échec** sur un dossier synchronisé                         | Le NAS était injoignable, un certificat a expiré, l’hôte a quitté la liste, ou un dossier est trop grand pour être listé.                                                                                                                                                                                 | Sélectionne l’icône pour lire la cause. Un NAS seulement injoignable est retenté au passage suivant et n’est jamais mis sur le compte du mot de passe.                                                                                                       |

Pour tester le chemin depuis l’endroit où Tale se connecte, lance `curl` dans le conteneur du backend. N’importe quel statut HTTP, comme 401, montre que le nom se résout et que la connexion s’ouvre. `-k` saute la vérification du certificat, parce que `curl` ne lit pas `NODE_EXTRA_CA_CERTS` ; le certificat est une autre question, traitée plus haut. Une erreur `curl` 6 signifie que le nom ne s’est pas résolu, 7 que la connexion a échoué et 28 qu’elle a expiré. Dans un workspace déployé avec `tale deploy`, lance le même `curl` avec `docker exec` dans le conteneur qui fait tourner le backend :

```bash
docker compose exec backend-api \
  curl -ksS -o /dev/null -w '%{http_code}\n' https://nas.lan:5006/
```

Quand tu demandes de l’aide, indique la version de DSM, la version du paquet WebDAV Server et la phrase affichée par la boîte de dialogue. N’envoie jamais le mot de passe.

### Transformer chaque dossier du NAS en projet {#project-per-folder}

Une automatisation peut transformer les dossiers d’un dossier du NAS en projets et les garder en phase : un nouveau dossier reçoit un projet, un dossier renommé renomme son projet, et chaque projet reçoit seulement les fichiers de son propre dossier. [Transformer chaque dossier de ton NAS en projet](/fr/platform/automations/projects-from-folders) couvre le côté du membre. L’automatisation lit le NAS avec la connexion d’un membre ; tout ce qui précède vaut donc pour cette connexion : l’adresse dans `TALE_WEBDAV_SOURCE_HOSTS`, un certificat auquel Tale fait confiance, et un utilisateur DSM qui peut lire les dossiers. S’y ajoute que le NAS doit donner un identifiant à chaque dossier, car Tale suit un dossier à travers un renommage grâce à cet identifiant et jamais par son chemin. La synchronisation de chaque projet suit son dossier de la même façon : un dossier renommé, un dossier de base renommé et un NAS que tu reconnectes à une autre adresse, par exemple son nom d’hôte une fois qu’il a un certificat, gardent leurs fichiers, et leurs projets aussi quand le NAS donne un identifiant au dossier de base ([ce que fait chaque changement](/fr/platform/automations/projects-from-folders#follows)). Les synchronisations de la bibliothèque établies pour l’ancienne adresse échouent toujours tant que tu ne la reconnectes pas. La synchronisation de chaque projet parcourt son dossier toutes les 15 minutes environ, comme toute synchronisation WebDAV ; avec 40 dossiers dans le dossier de base, cela fait 40 parcours à chaque fois.

### Vérifier si le NAS donne un identifiant aux dossiers {#folder-id-check}

Tale cherche `oc:fileid`, `DAV:resource-id` ou `oc:id` dans la réponse à un `PROPFIND`. Synology n’en documente aucun pour WebDAV Server, et nous n’avons pas eu d’appareil Synology à interroger. Pour voir ce que répond le tien, interroge-le avec `curl` sur un dossier, après avoir donné à `DSM_USER` le nom de l’utilisateur DSM. `--user` sans mot de passe fait demander le mot de passe par `curl`, qui reste ainsi hors de l’historique de ton shell, et `-k` saute la vérification du certificat pour ce test seulement :

```bash
DSM_USER=tale-reader
curl -k --user "$DSM_USER" -X PROPFIND \
  -H 'Depth: 0' -H 'Content-Type: application/xml' \
  --data '<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><d:resource-id/><oc:fileid/><oc:id/></d:prop></d:propfind>' \
  'https://nas.lan:5006/Projects/Acme/'
```

Une propriété qui revient sous `200 OK` avec une valeur est un identifiant que le NAS donne ; une sous `404 Not Found` n’est pas proposée. Renomme le dossier dans DSM, interroge de nouveau avec sa nouvelle adresse et compare : un identifiant qui reste le même est un identifiant que Tale peut suivre. Quand toutes les propriétés manquent, l’automatisation refuse le NAS avec **Le serveur ne donne pas d’identifiant à ses dossiers** et ne change rien. Elle ne distingue pas un identifiant qui change avec le nom du dossier d’un identifiant qui reste : si la valeur a changé après le renommage, n’utilise pas ce NAS pour l’automatisation, car Tale créerait un second projet pour le dossier renommé et, si tu l’as choisi, archiverait le premier.

Vérifie encore une chose qu’un renommage ne montre pas : qu’un identifiant n’est jamais attribué deux fois. Supprime un dossier de test dans DSM, crée un autre dossier du même nom et interroge de nouveau : l’identifiant doit être différent. Tale fait entièrement confiance à un identifiant ; si un serveur donne à un nouveau dossier l’identifiant d’un dossier supprimé, comme peut le faire un identifiant qui est un numéro de système de fichiers réutilisé, le projet du dossier supprimé recevrait les fichiers du nouveau, sans que rien ne le signale.

### Pousser plutôt : Cloud Sync vers le serveur WebDAV de Tale {#push-route}

Quand Tale ne peut pas joindre le NAS, le NAS peut joindre Tale. Tale exploite son propre serveur WebDAV, et Cloud Sync de Synology prend en charge les services compatibles WebDAV comme destination. Une tâche Cloud Sync peut alors pousser un partage dans le centre de documents. Synology documente les éléments ; nous n’avons pas fait tourner cette combinaison.

Dans Tale, un compte autorisé à accéder aux paramètres développeur génère un mot de passe d’application sous **Paramètres > API > WebDAV**. Utilise l’adresse de l’organisation `https://<ton-hôte-tale>/dav/<slug-org>/documents/`, l’e-mail du compte comme nom d’utilisateur et le mot de passe d’application ([Ouvrir les documents Tale avec WebDAV](/fr/platform/connectors/webdav)). Sur le NAS, crée une tâche Cloud Sync pour un service compatible WebDAV. Selon Synology, une tâche Cloud Sync est bidirectionnelle, en téléchargement seul ou en envoi seul ; l’envoi seul pousse les changements du NAS vers Tale. Cloud Sync utilise HTTP sur le port 80 sauf si l’URL indique https ou un port : écris donc `https://` dans l’adresse.

Ce que Synology documente sur Cloud Sync et WebDAV ([aide de Synology](https://kb.synology.com/en-us/DSM/help/CloudSync/cloudsync_working_with_different_cloud?version=7)) : les dates de modification des fichiers ne sont pas synchronisées, les chemins de plus de 2 048 caractères et les noms de plus de 255 sont ignorés, le chemin ne doit pas contenir `/./` ni `/../`, il n’y a pas de mises à jour incrémentielles et la période d’interrogation maximale est d’un jour. Le serveur WebDAV de Tale refuse `Depth: infinity` et exige un `Content-Length` pour les envois ([API WebDAV](/fr/develop/webdav-api)) ; nous ne savons pas si les requêtes de Cloud Sync le satisfont.

| Critère                     | Pull : les membres connectent le NAS                                                                            | Push : Cloud Sync vers Tale                                                                                      |
| --------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Qui lance un transfert      | Tale, environ toutes les 15 minutes                                                                             | Le NAS, selon le calendrier de Cloud Sync, au plus un jour d’écart                                               |
| Sens dans le réseau         | Tale joint le NAS                                                                                               | Le NAS joint Tale ; aucun port entrant sur le NAS                                                                |
| Ce qui compte comme modifié | La taille et la date de modification d’un fichier sur le NAS                                                    | Ce que décide Cloud Sync : il ne transfère aucun incrément et ne garde pas les dates de modification pour WebDAV |
| Identifiants                | Un utilisateur DSM en lecture seule, dans la connexion chiffrée de chaque membre                                | Un mot de passe d’application de Tale, conservé sur le NAS et révocable séparément                               |
| Où arrivent les fichiers    | Dans le dossier qu’un membre synchronise, tenu à jour ; un fichier que le NAS signale supprimé quitte le miroir | Dans le centre de documents, comme l’envoi de n’importe quel client WebDAV ; suppressions non testées            |
| Réglages de l’opérateur     | `TALE_WEBDAV_SOURCE_HOSTS`, un certificat de confiance (`TALE_EXTRA_CA_CERTS_B64`)                              | Aucun dans Tale ; l’adresse de Tale doit être en https et joignable depuis le NAS                                |
| Testé par nous              | Contre le module WebDAV d’Apache et le serveur WebDAV de Tale, pas contre DSM                                   | Non                                                                                                              |

## Ce que nous avons vérifié et ce que nous n’avons pas vérifié {#verified}

Nous n’avions pas de matériel Synology. Vérifié du côté de Tale :

- Le client WebDAV de Tale contre `mod_dav` d’Apache et contre le serveur WebDAV de Tale lui-même, y compris un fichier de 27 Mo diffusé en flux depuis le serveur et des noms avec des caractères Unicode.
- Tale ne lit que la taille et la date de modification d’un fichier pour décider s’il a changé. Il n’envoie jamais `Depth: infinity` et n’utilise aucun verrou.
- Les dossiers de gestion interne de Synology sont ignorés, et un hôte privé que l’opérateur n’a pas nommé est refusé.
- Dans un conteneur avec les vraies règles iptables, le pare-feu sortant a rejeté une adresse du LAN. Nommé par son adresse dans `TALE_WEBDAV_SOURCE_HOSTS`, le NAS a répondu tandis que l’adresse voisine restait rejetée ; nommé par un nom d’hôte, il a répondu aussi.
- Le client de Tale contre un serveur HTTPS Apache avec un certificat auto-signé, du genre que DSM peut créer lui-même, a échoué avec une erreur de certificat et a réussi une fois `NODE_EXTRA_CA_CERTS` pointée sur ce certificat. Avec Node 22, une autorité de certification privée créée pour le test a été refusée sans la variable et acceptée avec elle, et un fichier absent n’a produit qu’un avertissement dans le journal.
- L’entrypoint a transformé `TALE_EXTRA_CA_CERTS_B64` en un fichier auquel Node a fait confiance, pour une autorité de certification et pour un certificat auto-signé. Il a refusé une valeur qui contenait une clé privée, ignoré une valeur qui n’était pas le base64 de PEM, et laissé de côté un fichier monté et nommé dans `NODE_EXTRA_CA_CERTS`.
- L’image MinIO fournie a démarré sur un système de fichiers qui refuse les attributs étendus avec `Not supported` (un montage bind macOS sous Docker Desktop), a stocké un objet avec son type de contenu et son ETag et a rendu les mêmes octets. Les exemples Compose fusionnent avec le `compose.yml` du dépôt.
- Mémoire. Dans cette version, Tale lit un fichier en entier avant de le stocker, comme pour tout import, jusqu’à la limite d’envoi de 512 Mio. La synchronisation d’un fichier de 400 Mo a fait passer la mémoire résidente du backend d’environ 0,4 Go à 1,7 Go pendant la lecture du fichier. Un fichier au-delà de la limite a été refusé avant qu’un seul octet soit lu, et la mémoire n’a pas augmenté. Une organisation a jusqu’à quatre synchronisations qui lisent en même temps, tous workers confondus, tandis qu’un worker en exécute au plus `WORKER_CONCURRENCY` (5 par défaut) : donne donc au backend la mémoire des plus gros fichiers de tes partages, ou garde ces fichiers hors des dossiers que tu synchronises.

Non vérifié :

- Tout matériel Synology et toute version de DSM, ainsi que le comportement du WebDAV Server de DSM au-delà de ce que Synology documente : sa réponse à la racine, sa façon d’indiquer les dates de modification et les ETag, son traitement des verrous, de `Depth: infinity` et des très gros fichiers, et le certificat qu’il émet.
- Un workspace `tale deploy` en fonctionnement avec ces variables. Nous avons lu le fichier Compose qu’il génère, qui transmet le `.env` du projet à chaque service qui fait tourner l’image de Tale, mais nous n’en avons pas déployé.
- `object-store-data` placé sur du stockage NFS ou iSCSI, ce que MinIO lui-même recommande pour les systèmes de fichiers réseau, et la sauvegarde du stockage avec Hyper Backup.
- Tale sur Container Manager.
- Cloud Sync vers le serveur WebDAV de Tale.
- WebDAV Server derrière le reverse proxy de DSM.
- Si WebDAV Server de DSM donne un identifiant aux dossiers, le garde à travers un renommage et ne donne jamais l’identifiant d’un dossier supprimé à un nouveau. L’automatisation qui fait un projet de chaque dossier en a besoin ; [Vérifier si le NAS donne un identifiant aux dossiers](#folder-id-check) montre comment interroger.
