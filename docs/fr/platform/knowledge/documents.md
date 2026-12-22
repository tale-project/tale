---
title: Documents
description: Importe des fichiers de référence partagés, vérifie leur disponibilité dans la recherche et maintiens les imports et révisions approuvées.
---

Utilise **Connaissances > Documents** pour les fichiers de la bibliothèque commune : politiques, guides, rapports et justificatifs. Les membres lisent les documents auxquels ils ont accès. Les rôles Éditeur et supérieurs peuvent les importer et les gérer. Les contenus propres à un seul projet appartiennent à son [onglet Connaissances](/fr/platform/projects/manage-files).

<Frame caption="La liste réunit le fichier original, sa provenance, son indexation et l’accès par équipe. Le filtre ne conserve que les fichiers chargés et indexés.">

![L’onglet Documents présente les fichiers partagés avec leur taille, source, statut RAG et équipes.](/images/get-started/documents-list.webp)

</Frame>

## Importer depuis ton appareil

1. Ouvre **Connaissances > Documents** et le dossier de destination. Crée-le avec **Nouveau dossier** si nécessaire.
2. Choisis **Téléverser des documents > Depuis ton appareil**, puis les fichiers.
3. Attends la fin de l’import et retrouve les lignes dans le tableau.
4. Ouvre un document pour vérifier son aperçu et ses détails. Consulte le **Statut RAG** avant de poser une question sur son contenu.

Choisis un nom de fichier explicite, avec une date ou une révision si cela aide à distinguer les sources. Importer un autre fichier du même nom crée un document séparé ; cela ne remplace pas l’existant.

## Distinguer stockage et recherche

Un fichier enregistré n’est pas forcément interrogeable. Tale doit pouvoir en extraire le texte avant de l’indexer pour la recherche dans les connaissances.

| Format | Résultat attendu |
| --- | --- |
| PDF avec texte intégré, `.docx`, `.xlsx`, `.pptx`, `.odt`, CSV, texte brut | Extraction et indexation prises en charge. Vérifie le résultat pour le fichier concerné. |
| Anciens formats Office `.doc`, `.xls`, `.ppt` | Stockage et téléchargement possibles. Convertis-les dans un format moderne pour l’indexation. |
| Images comme JPG, PNG, GIF, WEBP | Stockage et téléchargement possibles. L’index de connaissances n’en extrait pas le texte. |
| Pages Microsoft Loop (`.loop`) importées depuis Microsoft 365 | Importées sous la forme du PDF que Microsoft produit à partir de la page, nommé d’après la page suivie de `.pdf`, et indexées comme tout PDF. Une page que Microsoft ne convertit pas, ou qui dépasse 2 Mo, est conservée telle quelle avec le statut **Non pris en charge**. |
| Pages Loop (`.loop`) téléversées à la main, et fichiers `.fluid` | Stockage et téléchargement possibles. Tale ne peut pas en extraire le texte : leur statut est **Non pris en charge**. Pour rendre une page Loop interrogeable, importe-la depuis Microsoft 365. |
| PDF scanné sans texte lisible | Fournis une version traitée par OCR ou contenant du texte pour rendre le contenu recherchable. |

Réindexer plusieurs fois un format non pris en charge ne le rend pas interrogeable. Pour une question sur une image, consulte [Pièces jointes du chat](/fr/platform/chat/attachments) : un modèle de vision disponible peut y lire l’image directement.

## Lire le statut d’indexation

| Statut | Signification et action |
| --- | --- |
| **En file d'attente** | Attend une place d’indexation. Une bibliothèque chargée traite les fichiers progressivement, les plus anciens d’abord ; un fichier joint à un message du chat passe avant quand un message attend son index. |
| **Indexation** | Le texte est préparé pour la recherche. Attends avant de tester la source. |
| **Indexé** | L’indexation est terminée. Pose une question précise et ouvre sa citation. |
| **Réindexation nécessaire** | L’index est périmé. Utilise **Relancer l'indexation** à côté du statut. |
| **En attente d'une limite d'utilisation** | Une limite d’utilisation qui s’applique à la personne pour qui le document est indexé a été atteinte. L’indexation reprend d’elle-même dans l’heure qui suit la réinitialisation ou le relèvement de la limite ; rien n’est à corriger dans le fichier. |
| **Échoué** | Lis l’erreur, résous sa cause, puis réessaie. |
| **Non pris en charge** | Ce contenu ne peut pas être indexé : format incompatible, texte vide ou illisible, ou PDF endommagé, par exemple. Ouvre le badge pour connaître la cause. |
| **Non indexé** | Aucun index terminé n’est disponible. Vérifie le fichier et lance l’indexation lorsque l’action est proposée. |

Les traitements interrompus reprennent en arrière-plan ou signalent un échec avec une option de relance. Si le statut n’avance pas, transmets le nom du document et l’erreur à un administrateur. Il peut vérifier les services d’indexation et la configuration des embeddings. Les fichiers échoués ou non pris en charge occupent toujours du stockage jusqu’à leur suppression.

## Résoudre un problème d’indexation

Clique sur **Échoué** ou **Non pris en charge** pour lire l’explication. La correction dépend de la cause, pas seulement de l’extension du fichier.

| Cause | Action à entreprendre |
| --- | --- |
| Format non pris en charge ou image | Convertis la source en document pris en charge contenant du texte lisible. Importer une image seule ne lance pas d’OCR pour la recherche dans les connaissances. |
| Texte vide ou PDF scanné sans couche de texte | Ajoute le contenu manquant ou fournis une version traitée par OCR. Un fichier composé uniquement d’espaces et de sauts de ligne est également vide. |
| Données binaires sous une extension de texte | Exporte du texte lisible, de préférence en UTF-8. Renommer un fichier binaire en `.txt` ne le convertit pas. |
| PDF impossible à lire | Vérifie que l’original s’ouvre, retire sa protection par mot de passe si tu y es autorisé, ou exporte un nouveau PDF. Un fichier Office endommagé peut afficher une erreur d’indexation générale ; vérifie l’original avant de multiplier les essais. |
| Le fichier demande plus de mémoire que le serveur n’en accorde à un fichier | Tale lit chaque fichier dans une limite de mémoire, pour qu’un gros fichier ne fasse pas tomber tout le serveur. L’explication nomme la limite et le réglage qui la relève. Transmets le nom du document et l’explication à un administrateur du serveur. Une fois la [limite relevée](/fr/self-hosted/configuration/environment-reference#file-memory), utilise **Relancer l'indexation**. Si la limite ne peut pas être relevée, découpe le fichier, par exemple un tableur par année, et importe les parties. |
| Secret détecté ou règle sur les données personnelles | Retire les identifiants de la source ou demande à un administrateur de vérifier la règle signalée. Importe ensuite le contenu corrigé, ou relance après correction de la configuration. |
| Le document n’a pas pu être vérifié pour les données personnelles | La **Protection des DCP** de l’organisation n’a pas pu analyser le document : Tale ne l’a donc pas indexé, plutôt que de rendre un texte non vérifié accessible à la recherche, que la protection masque, bloque ou tokenise ce qu’elle détecte. L’explication indique si la protection n’a pas pu démarrer ou si une partie du document n’a pas pu être vérifiée ; la cause figure dans le journal de la plateforme. Transmets le nom du document et l’explication à un administrateur. Si la protection n’a pas pu démarrer, Tale remet de lui-même le document en file d’attente dès que la protection fonctionne de nouveau : au démarrage de la plateforme réparée, ou dans l’heure si la réparation n’a pas demandé de redémarrage ; un arriéré important s’étale sur les heures suivantes. Un document dont une partie n’a pas pu être vérifiée n’est pas relancé de lui-même, car il échouerait de la même façon. Enregistrer les réglages de la protection des DCP sous **Paramètres > Gouvernance > Garde-fous**, même sans modification, remet chacun de ces documents en file d’attente au bout d’environ 15 secondes, quelle que soit la cause. Les deux valent aussi pour chaque e-mail que Tale n’a pas pu vérifier de la même façon. Pour un seul document, utilise **Relancer l'indexation**. |
| Modèle d’embedding absent ou compte refusé par le fournisseur | Un administrateur doit configurer le modèle dans **Paramètres > Résidence des données**, ou corriger la clé, l’accès au modèle, l’offre ou le solde du compte. Relance ensuite. |
| Identifiants d’embedding manquants ou inutilisables | Les identifiants qu’utilise le modèle d’embedding ont été supprimés ou désactivés, le fournisseur n’a plus d’identifiants par défaut (**Paramètres > Résidence des données** affiche **Identifiants manquants**), ou leur secret est illisible : il a été enregistré avec une ancienne clé de chiffrement, ou les identifiants renvoient à une variable d’environnement que le serveur ne définit pas. Un administrateur ajoute ou répare les identifiants sous **Paramètres > Fournisseurs IA**, ou en choisit d’autres pour le modèle d’embedding. Chacun de ces enregistrements remet les documents concernés en file d’attente. Si la correction a eu lieu sur le serveur lui-même, par exemple en définissant la variable d’environnement, utilise **Relancer l'indexation**. |
| Panne temporaire du fournisseur ou du service d’indexation | Les traitements en arrière-plan retentent les échecs temporaires. Si l’erreur persiste, transmets le nom du document et le message à un administrateur. Après réparation, utilise **Relancer l'indexation**. |
| Une limite d’utilisation est atteinte | L’indexation transforme le texte en vecteurs avec le modèle d’embedding, ce qui compte dans les limites de la personne pour qui le document est indexé : qui l’a téléversé, le propriétaire d’un lecteur synchronisé, ou l’organisation pour une pièce jointe d’e-mail. Le document affiche **En attente d'une limite d'utilisation** et reprend de lui-même dans l’heure qui suit la réinitialisation de la limite ou son relèvement par un administrateur sous **Paramètres > Gouvernance > Politiques et limites**. |
| Reconstruction ou réparation du moteur de recherche | La reconstruction peut se terminer automatiquement. Si la réparation échoue, l’exploitant doit réparer ou restaurer la base de connaissances avant une nouvelle tentative. |

**Non pris en charge** ne propose pas de relance : traiter les mêmes octets ne corrigerait pas la cause. Un statut **Échoué** peut lui aussi nécessiter une modification de la source ou de la configuration. Une application distingue ces cas avec `indexing.errorCode` ; la [référence API](/fr/develop/api-reference) donne les codes stables.

<Frame caption="Le dialogue explique que ce document ne contient aucun texte à indexer. Ajoute du contenu lisible avant de l’importer à nouveau.">

![Le dialogue en anglais signale un document vide ou un scan sans couche de texte et recommande une version texte lisible.](/images/platform/document-indexing-unsupported.webp)

</Frame>

## Si les documents ne se chargent pas

**Documents** liste les dossiers et les documents à partir de deux chargements distincts. Quand les documents ne peuvent pas être chargés, Tale ne fait pas passer les dossiers pour l’ensemble du contenu :

- Les dossiers restent listés et tu peux toujours les ouvrir. Un avis au-dessus du tableau indique que les documents n’ont pas pu être chargés et propose **Réessayer**, qui relance le chargement sans que tu aies à recharger la page.
- Le décompte sous le tableau précise que seuls les premiers éléments sont affichés et que la suite n’a pas pu être chargée. Une recherche ne porte que sur ce qui est listé.
- Si des documents étaient déjà affichés quand une actualisation a échoué, ils restent en place, et l’avis indique que la liste est peut-être incomplète ou obsolète.
- Pendant la nouvelle tentative, les lignes restent affichées, et ta recherche, tes filtres et une boîte de dialogue ouverte sont conservés.
- Si rien ne peut être chargé, le tableau affiche l’erreur et **Réessayer** au lieu de l’état vide.

Un dossier qui ne contient vraiment aucun document affiche ses sous-dossiers sans avis. Si **Réessayer** échoue à chaque fois, demande à un administrateur de vérifier que les services de Tale fonctionnent.

## Choisir qui peut lire le document

Les documents de la bibliothèque sont accessibles à **Toute l'organisation** par défaut. Utilise **Assigner une équipe** dans le menu de la ligne pour restreindre l’accès aux équipes choisies : les membres de l’une d’elles peuvent lire le document, et les propriétaires et admins le peuvent toujours. Sauf si tu es propriétaire ou admin, tu ne peux choisir que des équipes dont tu fais partie. Un document rangé dans un dossier d’équipe reprend les équipes du dossier et ne peut pas en nommer une autre ; déplacer un document dans un tel dossier lui applique les équipes du dossier. Ces restrictions s’appliquent aussi à la recherche : un agent ne peut pas y rendre visible un document inaccessible.

La racine de la bibliothèque affiche les dossiers et les documents qui ne sont rangés dans aucun dossier. Ouvre un dossier pour consulter son contenu : les documents qu’il contient n’apparaissent pas aussi comme lignes de fichiers à la racine.

Les dossiers organisent la bibliothèque ; pour en renommer un, utilise **Renommer** dans son menu de ligne. Un dossier synchronisé, les dossiers qu’il contient et ceux qui le contiennent gardent leur nom, car chaque synchronisation reconstruit ce chemin. Vérifie l’accès dans **Équipes** et la provenance dans **Source**. Le filtre **Équipes** restreint la liste aux éléments accessibles à **Toute l'organisation**, à **Mes équipes** (tout ce qu’une de tes équipes peut voir) ou à une équipe par son nom ; la sélection fait partie de l’adresse de la page, ce qui permet de mettre une liste filtrée en favori. Le filtre **Téléversé par** avec **Moi** regroupe en une liste les documents que tu as téléversés, de tous les dossiers : les fichiers derrière ta jauge de stockage dans **Paramètres > Utilisation**. Les fichiers de projet ont leur propre périmètre et n’apparaissent pas dans cette bibliothèque. Consulte [Connaissances](/fr/platform/knowledge/overview) pour choisir où conserver une source.

## Importer depuis Microsoft 365 ou Google Drive

Choisis **Depuis Microsoft 365** ou **Depuis Google Drive** sous **Téléverser des documents**. À la première utilisation, connecte ton compte et autorise l’import. Si Tale indique qu’il n’est pas configuré, un administrateur doit préparer le service dans [Connectors](/fr/platform/admin/connectors). Si Tale ne parvient pas à vérifier si l’import est configuré, la boîte de dialogue l’indique et propose **Réessayer** à la place du bouton de connexion. Tu pourras te connecter dès que la vérification aboutira.

Sélectionne les fichiers ou dossiers, puis le mode d’import :

| Mode | Résultat |
| --- | --- |
| **Importation unique** | Copie une fois la sélection en conservant les dossiers. Les changements ultérieurs de la source ne modifient pas cette copie. |
| **Importation synchronisée** | Maintient la sélection prise en charge à jour. Les nouveaux fichiers arrivent lors d’un prochain passage ; les fichiers modifiés sont réindexés ; ceux supprimés à la source disparaissent de la copie. |

Dans la bibliothèque, la colonne **Source** indique la provenance de chaque fichier. Un fichier importé porte le logo de OneDrive, SharePoint ou Google Drive, ou une icône de serveur quand il vient d’un serveur WebDAV. Des flèches circulaires à côté du logo signifient qu’une importation synchronisée tient le fichier à jour ; elles figurent aussi sur le dossier synchronisé lui-même. Les mêmes flèches barrées signalent une importation unique. Les fichiers téléversés, ceux qu’un agent ou une automatisation a créés, les entrées de connaissances et les imports par API ont chacun leur propre icône. Survole une icône pour lire la source en toutes lettres.

Démarrer la synchronisation d’un dossier peut aussi réorganiser un import antérieur. Si le même fichier source existe déjà dans Tale, la synchronisation reprend ce document et le déplace dans le dossier synchronisé correspondant, même si son contenu n’a pas changé. La correspondance repose sur l’identité du fichier source, pas uniquement sur son nom. Une synchronisation sans dossier de destination conserve l’emplacement existant.

Pour Microsoft 365, choisis **Mon OneDrive** ou **Sites SharePoint**. La synchronisation concerne les dossiers OneDrive personnels ; SharePoint s’importe une seule fois. Pour Google Drive, sélectionne dans Mon Drive. Les Docs, Sheets et Slides natifs sont ignorés : exporte-les d’abord en PDF ou au format Office.

Si un dossier est trop grand pour être listé entièrement, Tale refuse l’import. Sélectionne des sous-dossiers plus petits ou utilise la synchronisation lorsqu’elle est disponible. Si le dossier ou le fichier source sélectionné est supprimé, sa copie est retirée et la synchronisation prend fin.

À la fin d’un import, un avis indique le résultat. **Importation terminée** compte les fichiers que cet import a apportés, ainsi que ceux qu’un import précédent avait déjà apportés sans changement. Si certains fichiers n’ont pas pu être importés, un avertissement comme **3 sur 4 fichiers importés** s’affiche à la place. Quand le premier fichier en échec a une raison à montrer, par exemple un fichier qui dépasse la limite de téléversement, l’avertissement nomme ce fichier et cette raison. Si aucun fichier n’a pu être importé, l’avis indique **Échec de l'importation**. Si le sélecteur est encore ouvert, relance l’import pour réessayer les fichiers en échec. Les fichiers déjà importés sont ignorés.

Si l’accès à ton compte Microsoft 365 ou Google Drive prend fin pendant un import, par exemple parce que la connexion a été retirée ou a expiré, Tale ouvre **Reconnecter Microsoft 365** ou **Reconnecter Google Drive** au lieu d’un avis tant que le sélecteur d’import est encore ouvert. Le dialogue indique combien de fichiers ont été importés avant la fin de l’accès ; ces fichiers restent en place. Reconnecte ton compte, puis importe à nouveau les mêmes fichiers ou dossiers pour récupérer le reste. Les fichiers déjà importés ne sont pas importés une seconde fois.

Fermer le sélecteur n’annule pas un import déjà lancé. Son résultat apparaît dans un avis. Un sélecteur ouvert entre-temps reste ouvert et ta nouvelle sélection est conservée. Si l’accès a pris fin, ouvre à nouveau l’import pour reconnecter ton compte.

Une synchronisation s’exécute environ toutes les 15 minutes, avec le compte du membre qui l’a configurée. Un fichier ajouté à la source apparaît dans son dossier dans ce délai, puis est indexé comme un fichier déposé. Quand un passage n’atteint pas la source, la cellule **Source** de la ligne du dossier remplace les flèches circulaires par un panneau d’avertissement rouge dont l’infobulle indique **Sync en échec**, ou par une prise débranchée rouge indiquant **À reconnecter** si la connexion Microsoft 365, Google Drive ou WebDAV de ce membre a expiré. L’icône ouvre la cause, le début des échecs et le compte utilisé par la synchronisation ; les fichiers déjà synchronisés restent en place. Ce membre est aussi prévenu par la cloche et par e-mail : immédiatement pour une connexion expirée, sinon dès que la synchronisation échoue depuis une heure. Reconnecter le compte, ce que le dialogue propose à ce membre, relance la synchronisation au passage suivant. Tout membre autorisé à importer des documents peut plutôt lancer une nouvelle importation synchronisée du même élément pour l’exécuter avec son propre compte. L’avis disparaît au passage réussi suivant.

Pour conserver les fichiers sans nouvelles mises à jour, choisis **Arrêter la synchronisation** sur la ligne du fichier ou du dossier. Supprimer l’élément importé arrête aussi sa synchronisation. Ces actions ne touchent pas les originaux dans OneDrive, Google Drive ou sur ton serveur WebDAV. **Déconnecter Google Drive** dans le dialogue d’import révoque la connexion ; reconnecte-toi pour importer à nouveau.

## Importer depuis un serveur WebDAV

Choisis **Depuis un serveur WebDAV** sous **Téléverser des documents** pour importer depuis ton propre serveur WebDAV, comme un NAS Synology. Tu saisis l’adresse du serveur et un compte au lieu d’autoriser un compte cloud, puis le même choix entre **Importation unique** et **Importation synchronisée** suit. La colonne **Source**, les marques **Sync en échec** et **À reconnecter** et **Arrêter la synchronisation**, décrites plus haut, valent aussi pour lui. [Importer depuis un serveur WebDAV ou un NAS Synology](/fr/platform/knowledge/webdav-import) couvre la connexion, ce qu’une synchronisation lit et retire, et que faire quand elle s’arrête.

## Réviser un document maîtrisé

Utilise un document maîtrisé quand l’approbation doit rester liée au fichier exact que le relecteur a vu. Remplacer le fichier de son brouillon met à jour l’enregistrement existant ; téléverser un autre fichier du même nom crée toujours un document distinct.

<Steps>

<Step title="Choisir le document maîtrisé">

Pour un téléversement ordinaire, ouvre le menu de la ligne et clique sur **Marquer comme document maîtrisé**. L’enregistrement passe à `v1 · Brouillon`. Un document approuvé propose **Remplacer le fichier** et **Nouvelle révision**. Utilise **Nouvelle révision** seulement si tu veux ouvrir le brouillon suivant sans remplacer son fichier.

</Step>

<Step title="Remplacer le fichier actuel">

Ouvre le menu de la ligne d’un brouillon ou d’un document approuvé et clique sur **Remplacer le fichier**, puis choisis un fichier au même format. Un brouillon garde sa révision actuelle. Pour un document approuvé, Tale conserve la vN approuvée et n’ouvre le brouillon vN+1 qu’une fois le remplacement terminé ; si tu annules ou si le téléversement échoue, la vN reste approuvée. Une conservation légale bloque les deux parcours.

<Frame caption="La boîte de dialogue accepte un seul fichier au format actuel du document.">

![La boîte de dialogue « Remplacer le fichier » d’un document texte maîtrisé, avec un sélecteur de fichier au même format et un rappel que les versions approuvées restent dans l’historique.](/images/platform/controlled-document-replace-file.webp)

</Frame>

</Step>

<Step title="Vérifier et soumettre la révision">

Ouvre l’aperçu du document et vérifie qu’il affiche le fichier de remplacement. Ouvre ensuite le menu de la ligne et clique sur **Soumettre à la relecture**. Le sélecteur ne propose que les membres qui peuvent réellement ouvrir le document — un fichier de projet exige l’accès en édition au projet — et jamais toi. Seul le relecteur que tu désignes peut approuver ou demander des modifications, chaque relecture est donc un second regard.

Tale fige le brouillon pendant que le relecteur statue sur ce fichier exact ; le relecteur est prévenu par la cloche et par e-mail, et la décision te revient par la cloche — une demande de modifications porte le retour du relecteur, que la boîte de dialogue de soumission affiche aussi avant ta prochaine tentative.

Si le relecteur ne peut plus statuer — il a quitté l’organisation, a été désactivé ou a perdu l’accès au document —, ouvre le menu de la ligne et clique sur **Changer de relecteur** : la demande en attente passe au membre que tu désignes, et l’enregistrement reste figé sur le même fichier.

</Step>

</Steps>

## Examiner le contenu avant de supprimer

**Supprimer** retire le document et son contenu indexé. La confirmation explique les conséquences ; garde une copie si tu auras besoin du fichier plus tard. Un nouvel import crée un nouveau document.

<Warning>

Supprimer un dossier retire définitivement ses fichiers et sous-dossiers. Pour un dossier synchronisé, cela retire aussi la configuration et l’historique de synchronisation. Les originaux dans Microsoft 365, Google Drive ou sur un serveur WebDAV restent intacts.

</Warning>

Un document maîtrisé avec une version approuvée est protégé contre la suppression, y compris pendant la préparation d’un nouveau brouillon. Son menu affiche **Document maîtrisé protégé**. Un dossier qui en contient un ne peut pas non plus être supprimé. Une conservation légale peut également bloquer les modifications ou la suppression. Demande à un administrateur de vérifier la restriction au lieu de la contourner par des imports en double.
