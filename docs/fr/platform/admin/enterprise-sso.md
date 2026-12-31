---
title: SSO d’entreprise et provisionnement
description: Connecte ton fournisseur d’identité, teste la connexion et gère les rôles et équipes avec SSO, SCIM ou un proxy de confiance.
---

Le SSO d’entreprise permet aux membres de se connecter via ton fournisseur d’identité (IdP). SCIM lui permet de créer, modifier et désactiver des membres sans attendre leur connexion. Une organisation possède une connexion. En tant qu’admin ou propriétaire, tu peux activer la connexion, le provisionnement ou les deux dans **Paramètres > SSO d'entreprise**.

## Avant de commencer

Il te faut l’autorisation d’enregistrer une application chez ton IdP, ses identifiants client ou métadonnées SAML, ainsi que l’adresse publique de Tale utilisée par les membres. Garde une session admin fonctionnelle ouverte pendant les tests pour corriger la configuration si la connexion échoue.

Choisis un **Nom affiché** reconnaissable. Lorsque plusieurs organisations du déploiement ont activé le SSO, il apparaît dans le choix d’organisation sur la page publique de connexion : évite les informations confidentielles ou purement internes.

<Frame caption="Choisis d'abord le protocole. Tale affiche les champs utiles et l'adresse de rappel à enregistrer chez ton fournisseur d'identité.">

![Paramètres SSO d’entreprise avec Microsoft Entra ID sélectionné, une URL de redirection et les champs de l’émetteur et des identifiants client.](/images/platform/settings-enterprise-sso.webp)

</Frame>

## Choisir le protocole

| Protocole | Quand l’utiliser | Informations à préparer |
| --- | --- | --- |
| **Microsoft Entra ID** | Ton organisation utilise Entra ; la synchronisation facultative des équipes passe par Microsoft Graph. | URL de l’émetteur du tenant, ID client, secret client. |
| **OIDC générique** | Ton fournisseur prend en charge la découverte OpenID Connect. | URL de l’émetteur, ID client, secret client. |
| **OAuth2** | Ton fournisseur n’a pas de document de découverte OIDC. | Identifiants client et URL d’autorisation, de jeton et userinfo. |
| **SAML 2.0** | Ton IdP utilise des assertions SAML. | Métadonnées IdP ou son identifiant d’entité, son URL de connexion et son certificat de signature. |

## Connecter un fournisseur OIDC ou OAuth2

1. Sélectionne le protocole dans Tale et ouvre le **Guide de configuration** pour trouver l’URL de rappel.
2. Enregistre une application web chez ton IdP. Copie exactement l’URL de rappel, avec son schéma, son hôte et son chemin. Enregistre aussi les URL supplémentaires affichées si les membres utilisent plusieurs domaines du déploiement.
3. Renseigne l’ID client et le secret dans Tale. Pour OIDC, saisis l’URL de l’émetteur ; Tale découvre les points de terminaison. Pour OAuth2, saisis toi-même leurs trois URL.
4. Vérifie **Scopes** et **Avancé**. Demande les claims d’identité nécessaires à tes règles de provisionnement. Associe les noms de claims non standard si besoin ; les chemins peuvent contenir des points, comme `realm_access.roles`. Tale lit tel quel un claim dont le nom contient lui-même des points, comme le claim à espace de noms `https://example.com/roles`.
5. Choisis **Tester la connexion**, corrige les erreurs, puis **Enregistrer** dans l’en-tête. Effectue ensuite un vrai test de connexion comme indiqué plus bas.

Lorsqu’une connexion associe le claim d’e-mail, la réponse du fournisseur doit contenir ce claim. Tale associe la personne à cette seule adresse : une connexion dont la réponse n’a pas le claim est refusée et ne modifie rien, et Tale ne se rabat pas sur le claim simple `email` ou `preferred_username`, qu’une personne peut parfois modifier elle-même chez le fournisseur. Sans association, Tale lit `email`, puis `preferred_username`. L’opérateur du déploiement peut aussi déclarer la connexion avec la CLI Tale, y compris un réglage qui marque l’adresse associée comme vérifiée ; voir [connecter les personnes via un fournisseur OpenID Connect](/fr/self-hosted/install/cli-install#managed-oidc-sign-in). Cette page n’affiche pas ce réglage. L’enregistrement du formulaire le conserve tant que l’association de l’e-mail subsiste ; si tu l’effaces, le réglage disparaît, et la CLI le rétablit.

Pour Entra, utilise un émetteur propre au tenant, comme `https://login.microsoftonline.com/{tenant-id}/v2.0`, enregistre le rappel comme URI de redirection Web et copie la valeur du secret client, pas son ID. Le [guide Microsoft d’enregistrement d’application](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app) décrit la configuration côté fournisseur. La synchronisation groupes-équipes exige l’autorisation Microsoft Graph `GroupMember.Read.All` et le consentement admin. Les rôles d’application que tu définis dans l’inscription d’application et que tu attribues à des utilisateurs ou groupes dans l’application d’entreprise arrivent dans le jeton de connexion. Une règle **Rôle d'application** correspond donc à la **Valeur** (Value) du rôle, par exemple `Administrator`, sans autorisation Graph supplémentaire.

Pour Google, choisis **OIDC générique** avec l’émetteur `https://accounts.google.com` ; consulte la [configuration OpenID Connect de Google](https://developers.google.com/identity/openid-connect/openid-connect). L’OIDC standard de Google ne fournit pas les appartenances aux groupes. La connexion Google seule ne permet donc pas de synchroniser les groupes avec les équipes.

<Note>
L’import de fichiers Microsoft 365 possède son propre parcours de consentement dans les connaissances. N’ajoute pas `Files.Read` ou `Sites.Read.All` aux scopes SSO pour permettre une simple connexion. Configure l’accès à l’import via les [apps OAuth des connectors](/fr/platform/admin/connectors).
</Note>

## Connecter un fournisseur SAML

1. Choisis **SAML 2.0**. Copie l’**URL des métadonnées SP** et l’**URL ACS (réponse)** dans l’application SAML de ton IdP. Utilise les métadonnées du fournisseur de service pour son identifiant d’entité/audience et choisis l’adresse e-mail comme format Name ID.
2. Sous **Importer les métadonnées de l'IdP**, importe l’URL des métadonnées de l’IdP ou choisis **Téléverser le XML**. Vérifie l’identifiant d’entité, l’URL de connexion et le certificat de signature remplis par l’import. Tu peux aussi les saisir manuellement.
3. Sous **Avancé**, associe l’e-mail, le nom et les groupes si l’IdP utilise d’autres noms d’attributs. Garde **Exiger des assertions signées** activé.
4. Enregistre la connexion, puis teste une connexion via l’IdP.

Si ton IdP chiffre les assertions, ajoute un **Certificat SP (PEM)** et une **Clé privée SP (PEM)** correspondants sous **Avancé**. Le certificat est publié dans les métadonnées SP ; la clé privée est conservée comme secret et ne sera plus affichée. Configure le chiffrement dans l’IdP avant d’activer **Exiger des assertions chiffrées**. Tale refuse ce réglage sans clé de déchiffrement et rejette ensuite les assertions non chiffrées.

SAML peut être lancé par l’IdP ou par Tale. Pour une connexion commencée dans Tale, termine dans le même navigateur afin que le rappel puisse vérifier le cookie créé au départ.

## Attribuer les rôles et équipes à la connexion

| Réglage | Ce qu’il contrôle |
| --- | --- |
| **Rôle par défaut** | Rôle des nouveaux membres lorsqu’aucune règle ne correspond ; Membre au départ. |
| **Attribuer automatiquement les rôles depuis l'IdP** | Associe des groupes, rôles d’application, intitulés de poste ou claims aux rôles Tale. Vérifie qui pourrait correspondre à une règle admin avant de l’activer. |

Les règles de rôle sont vérifiées de haut en bas, et la première qui correspond détermine le rôle. Une personne qui correspond à plusieurs règles, par exemple avec les rôles d’application `Administrator` et `Employee`, reçoit le rôle de la règle placée le plus haut, pas forcément le rôle qui donne le plus de droits. Place donc en premier les règles les plus privilégiées : fais glisser une règle par sa poignée ou utilise ses flèches **Monter** et **Descendre**, puis enregistre.

Une règle de source **Groupe IdP** reconnaît un seul groupe par son **ID du groupe**, jamais par son nom, car plusieurs groupes peuvent porter le même nom. Pour Entra, saisis l’ID d’objet du groupe. Pour OIDC générique, OAuth2 et SAML, saisis la valeur que l’IdP envoie dans le claim ou l’attribut des groupes, exactement comme elle est envoyée ; les caractères génériques ne s’appliquent pas. Si ton IdP peut y envoyer des noms ou des ID, configure-le pour envoyer des ID.

Les règles de groupe enregistrées avant que Tale ne compare les ID continuent de s’appliquer au nom et sont signalées pour vérification. Pour chacune, vérifie dans ton IdP de quel groupe il s’agit, choisis **Utiliser l’ID du groupe**, saisis l’ID et enregistre. D’ici là, une telle règle peut seulement être déplacée ou supprimée. Commence par les règles admin.

Une règle de source **Claim** lit la valeur indiquée par son **Chemin du claim**, où les points mènent vers des claims imbriqués, comme dans `realm_access.roles`. Tale cherche d’abord le nom tel qu’il est écrit, si bien qu’un claim ou un attribut SAML dont le nom contient lui-même des points, comme `https://example.com/roles` ou `urn:oid:1.3.6.1.4.1.5923.1.1.1.1`, est lu en entier. Si la connexion ne fournit pas le claim d’une règle, cette règle ne correspond à personne et Tale passe à la suivante.

Les équipes suivent des liens entre un groupe de l’IdP et une équipe, jamais des noms. À la connexion, une personne rejoint les équipes liées à ses groupes, et quitte une équipe qu’un lien lui avait donnée dès qu’aucun de ses groupes n’y est plus lié. Tale ne crée ni ne supprime aucune équipe à la connexion, ignore un groupe sans lien et ne retire jamais une appartenance accordée par toi ou par SCIM. La page de paramètres ne permet pas encore de créer ces liens : d’ici là, gère les [membres des équipes](/fr/platform/admin/teams) à la main ou par SCIM.

Un lien compare le même ID de groupe qu’une règle de source **Groupe IdP**. Pour Entra, les groupes imbriqués dans d’autres groupes comptent pour les équipes, tandis que les règles de rôle ne lisent que les appartenances directes. Si Tale ne peut pas lire les groupes, ou si l’IdP les omet parce qu’ils sont trop nombreux, les appartenances aux équipes ne changent pas.

Les versions précédentes rapprochaient les équipes par nom de groupe, avec les réglages **Synchroniser les groupes de l'IdP avec les équipes** et **Exclure des groupes**. Tous deux ont disparu et n’ont plus d’effet. Les équipes et appartenances ainsi créées restent en place, et tu les gères comme toute autre équipe.

## Provisionner les membres par SCIM

1. Dans **Provisionnement SCIM**, choisis **Générer un jeton** et copie-le immédiatement : il n’est affiché qu’une fois.
2. Renseigne ce jeton comme identifiant Bearer et l’**URL de base SCIM** affichée dans la configuration de provisionnement de ton IdP.
3. Provisionne un utilisateur et un groupe de test. Vérifie que le membre et l’équipe apparaissent dans Tale, puis teste les modifications et la désactivation avant d’élargir le déploiement.

Les Users SCIM correspondent aux membres et les Groups aux équipes. La désactivation (`active: false`) bloque l’accès du membre ; la réactivation restaure son rôle précédent. Supprimer un utilisateur SCIM retire son appartenance à l’organisation mais conserve son compte. Un nouveau provisionnement lui attribue le rôle par défaut de la connexion.

Le propriétaire de l’organisation ne peut pas être désactivé ni retiré par SCIM. Les groupes ne peuvent contenir que des membres de cette organisation. Un changement de nom d’utilisateur est refusé si la nouvelle adresse e-mail est déjà utilisée ou si le compte appartient à plusieurs organisations, afin de protéger son identité de connexion partagée.

Tale recherche les Users par `userName` et les Groups par `displayName`, avec l’opérateur `eq`. Garde ces attributs comme attributs de correspondance de ton IdP. Tale refuse tout autre filtre avec l’erreur `invalidFilter`.

## Connecter les membres via un proxy d’authentification

Une application qui authentifie déjà ses utilisateurs peut les faire entrer dans cette organisation via son reverse proxy, sans que les membres voient le formulaire de connexion de Tale. La carte **En-têtes de confiance**, sur la même page, regroupe l’interrupteur, le plafond de rôle et les clés que le proxy présente.

1. Active **Accepter les connexions d’un proxy de confiance** et choisis le **Rôle le plus élevé qu’un proxy peut attribuer**. L’en-tête de rôle est plafonné à ce rôle ; le rôle Propriétaire ne peut jamais être attribué. À chaque connexion, le siège du membre suit le rôle attribué, à deux exceptions près : un siège Propriétaire ne change jamais, et un membre désactivé reste désactivé et sa connexion est refusée.
2. Sélectionne **Créer une clé**, nomme-la d’après le proxy qui la détiendra et copie-la immédiatement : elle ne s’affiche qu’une fois. Une organisation détient au plus 10 clés actives.
3. Configure le proxy pour qu’il envoie ses connexions à l’**URL de passage**, avec la clé dans l’en-tête de clé et les en-têtes d’identité listés sous **Noms des en-têtes**. Un membre qui arrive par le proxy est connecté dès la première requête de l’application et ne voit jamais de page de connexion ; l’application ne lui propose pas de déconnexion, puisque le proxy possède cette session. Faire pointer `/log-in` du proxy vers la même adresse reste possible.

Pour afficher les pages dans la page de l’application elle-même, active **Autoriser l’affichage dans un cadre** sous **Intégration dans un cadre** et liste l’origine de la page sous **Origines autorisées** ; Tale admet alors cette origine comme ancêtre de cadre. Un cadre ne porte la session connectée que si la page englobante est sur le même site que Tale.

La clé détermine l’organisation : un membre est connecté, une adresse que Tale n’a jamais vue devient un nouveau membre avec le rôle attribué, et un compte existant d’une autre organisation est refusé. Désactiver l’interrupteur refuse toutes les clés sans en révoquer aucune. **Révoquer** marque une clé afin que le proxy ne puisse plus connecter personne ; les sessions déjà ouvertes restent connectées. La [configuration de l’authentification](/fr/self-hosted/configuration/authentication) côté opérateur décrit les noms d’en-têtes et les exigences du proxy.

Un membre dont le rôle est **Désactivé** ne peut se connecter à cette organisation ni par SSO ni par le proxy, quel que soit le rôle envoyé par l’IdP ou le proxy. La page de connexion lui indique que son accès est désactivé. Pour le rétablir, un propriétaire ou un admin lui choisit un rôle, ou SCIM le réactive.

## Vérifier et résoudre les problèmes

Ouvre une session de navigateur séparée et choisis **Continuer avec SSO**. Le choix d’organisation n’apparaît que si plusieurs organisations du déploiement ont activé le SSO ; sélectionnes-y l’organisation grâce à son nom d’affichage. Sinon, le bouton ouvre directement le fournisseur d’identité de la seule organisation activée, et une adresse saisie dans le champ e-mail n’est transmise que comme indice de connexion : Tale n’oriente pas selon le domaine de l’e-mail. Termine la connexion et vérifie le rôle et les équipes obtenus. **Tester la connexion** vérifie les paramètres de connexion, sans prouver qu’une personne reçoit les bons accès.

| Symptôme | Points à vérifier |
| --- | --- |
| Redirection incorrecte, notamment `AADSTS50011` | Compare le rappel enregistré à l’URL exacte de Tale : domaine, schéma, chemin et barre oblique finale. |
| La connexion échoue avec « L’authentification unique n’a pas pu aboutir en raison d’une erreur serveur » | La page de connexion n’en donne pas la raison. Ouvre le [journal d’audit](/fr/platform/admin/governance/audit-logs) et ouvre l’événement en échec affiché « sso login failed » (`sso_login_failed` dans un export) et lis son champ **Erreur**. Si elle indique « carries no email for the signed-in user », vérifie que le fournisseur envoie le claim que la connexion associe à l’e-mail, et que les scopes demandés l’incluent. Une personne sans ce claim ne peut pas se connecter. |
| Échec du test de connexion | Vérifie l’émetteur/les points de terminaison, l’ID client, la valeur et l’expiration du secret, ainsi que le consentement requis chez le fournisseur. |
| Erreur de liaison au navigateur | Recommence dans le même navigateur et autorise les cookies nécessaires aux redirections. |
| Mauvais rôle ou équipe absente | Vérifie les claims réellement fournis, les règles de rôles et leur ordre, les exclusions et les autorisations de groupes. Une règle **Rôle d'application** correspond à la valeur du rôle d’application, pas à son nom d’affichage ni à son ID. |
| SCIM ne se connecte pas | Vérifie l’URL de base, le jeton Bearer et l’activation du provisionnement. |
| L’IdP signale une erreur `invalidFilter` | Règle son attribut de correspondance sur `userName` pour les Users et sur `displayName` pour les Groups. |
| La connexion par proxy est refusée | Vérifie que la carte est activée, que la clé n’est pas révoquée et que le proxy envoie l’en-tête d’e-mail et la clé dans la requête de passage. |
| Un membre de plusieurs organisations lit « Cette session est limitée à l’organisation qui t’a connecté. » | Une connexion par SSO ou par le proxy ne vaut que pour l’organisation à laquelle elle a connecté le membre. **Se connecter à cet espace de travail** met fin à la session et ouvre la page de connexion, où le membre se connecte avec un mot de passe ou avec le SSO de l’autre organisation. Un membre connecté par le proxy ne voit pas ce bouton : le proxy le reconnecterait à la même organisation. |
| La clé API d’un membre est refusée dans une autre organisation avec `403 ORG_FORBIDDEN` | Une clé qu’un membre crée pour lui-même après une connexion par SSO ou par le proxy ne fonctionne que dans l’organisation qui l’a connecté : dans la liste du membre, son **Appartient à** affiche **Toi — cette organisation uniquement**, et les propriétaires et admins de cette organisation la voient sous le nom du membre. Ils la trouvent dans **Paramètres > API > REST** et peuvent l’y révoquer, sauf qu’un admin ne peut pas révoquer la clé d’un propriétaire. Une clé créée après une connexion par mot de passe fonctionne dans chacune des organisations du membre [où il peut détenir une clé](/fr/platform/admin/api-keys#where-your-key-works) ; [Ta clé après une connexion par SSO](/fr/platform/admin/api-keys#your-key-after-sso) donne les détails. |
| URL de rappel absente ou avertissement de configuration serveur | Demande à l’opérateur de vérifier la [configuration de l’authentification](/fr/self-hosted/configuration/authentication). |

**Désactiver la connexion** empêche les nouvelles connexions SSO mais conserve les sessions actives. **Supprimer** efface la configuration de la connexion et ses identifiants. Prévois une autre méthode de connexion fonctionnelle avant d’utiliser l’une de ces actions.
