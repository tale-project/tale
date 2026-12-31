---
title: Enterprise-SSO und Bereitstellung
description: Verbinde deinen Identitätsanbieter, teste die Anmeldung und verwalte Rollen und Teams über SSO, SCIM oder einen vertrauenswürdigen Proxy.
---

Mit Enterprise-SSO melden sich Mitglieder über deinen Identitätsanbieter (IdP) an. Über SCIM kann er Mitglieder anlegen, aktualisieren und deaktivieren, ohne auf deren Anmeldung zu warten. Jede Organisation hat eine Verbindung. Als Admin oder Inhaber kannst du unter **Einstellungen > Enterprise-SSO** die Anmeldung, die Bereitstellung oder beides aktivieren.

## Bevor du beginnst

Du brauchst die Berechtigung, beim IdP eine Anwendung zu registrieren, deren Client-Zugangsdaten oder SAML-Metadaten sowie die öffentliche Tale-Adresse deiner Mitglieder. Lass während der Tests eine funktionierende Admin-Sitzung offen, damit du die Verbindung bei einem Anmeldefehler korrigieren kannst.

Trage unter **Anzeigename** einen Namen ein, den Mitglieder erkennen. Haben mehrere Organisationen der Installation SSO aktiviert, erscheint er in der Organisationsauswahl auf der öffentlichen Anmeldeseite. Verwende dafür keine vertraulichen oder rein internen Angaben.

<Frame caption="Wähle zuerst das Protokoll. Tale zeigt die passenden Felder und die Callback-Adresse für deinen Identitätsanbieter.">

![Enterprise-SSO-Einstellungen mit Microsoft Entra ID, Weiterleitungs-URL sowie Feldern für Issuer und Client-Zugangsdaten.](/images/platform/settings-enterprise-sso.webp)

</Frame>

## Das Protokoll wählen

| Protokoll | Wann es passt | Was du vorbereitest |
| --- | --- | --- |
| **Microsoft Entra ID** | Deine Organisation nutzt Entra; die optionale Team-Synchronisierung verwendet Microsoft Graph. | Tenant-spezifische Issuer-URL, Client-ID, Client-Secret. |
| **Generisches OIDC** | Dein Anbieter unterstützt OpenID-Connect-Discovery. | Issuer-URL, Client-ID, Client-Secret. |
| **OAuth2** | Dein Anbieter hat kein OIDC-Discovery-Dokument. | Client-Zugangsdaten und URLs für Autorisierung, Token und Userinfo. |
| **SAML 2.0** | Dein IdP verwendet SAML-Assertions. | IdP-Metadaten oder Entity-ID, Anmelde-URL und Signaturzertifikat. |

## Einen OIDC- oder OAuth2-Anbieter verbinden

1. Wähle das Protokoll in Tale und öffne den **Einrichtungsleitfaden**, um die Callback-URL zu finden.
2. Registriere beim IdP eine Webanwendung. Kopiere die Callback-URL exakt, einschließlich Schema, Host und Pfad. Registriere auch jede zusätzliche Callback-URL, die Tale für weitere Deployment-Domains anzeigt.
3. Trage Client-ID und Client-Secret in Tale ein. Bei OIDC gibst du die Issuer-URL an; Tale ermittelt die Endpunkte. Bei OAuth2 trägst du die drei Endpunkt-URLs selbst ein.
4. Prüfe **Scopes** und **Erweitert**. Fordere die Identitäts-Claims an, die deine Bereitstellungsregeln brauchen. Ordne abweichende Claim-Namen bei Bedarf zu. Claim-Pfade können Punkte enthalten, etwa `realm_access.roles`. Einen Claim, dessen eigener Name Punkte enthält, etwa den Namespace-Claim `https://example.com/roles`, liest Tale unter genau diesem Namen.
5. Wähle **Verbindung testen**, behebe mögliche Fehler und wähle oben **Speichern**. Teste danach eine echte Anmeldung wie unten beschrieben.

Ordnet eine Verbindung den E-Mail-Claim zu, muss die Antwort des Anbieters diesen Claim enthalten. Tale ordnet die Person allein anhand dieser Adresse zu: Eine Anmeldung, deren Antwort den Claim nicht enthält, wird abgelehnt und verändert nichts, und Tale weicht nicht auf den einfachen Claim `email` oder `preferred_username` aus, den eine Person beim Anbieter womöglich selbst ändern kann. Ohne Zuordnung liest Tale `email` und danach `preferred_username`. Die Verbindung kann auch von der Betreiberin oder dem Betreiber des Deployments mit der Tale-CLI deklariert werden, einschließlich einer Einstellung, die die zugeordnete Adresse als bestätigt markiert; siehe [Personen über einen OpenID-Connect-Anbieter anmelden](/de/self-hosted/install/cli-install#managed-oidc-sign-in). Diese Einstellung zeigt die Seite nicht an. Speichern im Formular behält sie, solange die E-Mail-Zuordnung bestehen bleibt; entfernst du die Zuordnung, entfällt die Einstellung, und die CLI setzt sie wieder.

Verwende für Entra eine Tenant-spezifische Issuer-URL wie `https://login.microsoftonline.com/{tenant-id}/v2.0`, registriere den Callback als Web-Weiterleitungs-URI und kopiere den Wert des Client-Secrets statt seiner ID. Microsoft erklärt die Einrichtung in der [Anleitung zur App-Registrierung](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app). Die Gruppen-Team-Synchronisierung braucht die Microsoft-Graph-Berechtigung `GroupMember.Read.All` und Admin-Zustimmung. App-Rollen, die du in der App-Registrierung definierst und in der Unternehmensanwendung Benutzern oder Gruppen zuweist, stehen im Anmeldetoken. Eine **App-Rolle**-Regel passt daher auf den **Wert** (Value) der Rolle, etwa `Administrator`, und braucht keine Graph-Berechtigung.

Wähle für Google **Generisches OIDC** mit dem Issuer `https://accounts.google.com`; siehe Googles [OpenID-Connect-Einrichtung](https://developers.google.com/identity/openid-connect/openid-connect). Googles Standard-OIDC liefert keine Gruppenmitgliedschaften. Eine Google-Anmeldung allein ermöglicht deshalb keine Gruppen-Team-Synchronisierung.

<Note>
Der Microsoft-365-Dateiimport hat einen eigenen Zustimmungsablauf im Wissensbereich. Füge `Files.Read` oder `Sites.Read.All` nicht zu den SSO-Scopes hinzu, wenn Mitglieder sich nur anmelden sollen. Richte den Import über [OAuth-Apps für Connectors](/de/platform/admin/connectors) ein.
</Note>

## Einen SAML-Anbieter verbinden

1. Wähle **SAML 2.0**. Übernimm **SP-Metadaten-URL** und **ACS-URL (Antwort)** in die SAML-Anwendung deines IdP. Verwende die Service-Provider-Metadaten für Entity-ID/Audience und die E-Mail-Adresse als Name-ID-Format.
2. Importiere unter **IdP-Metadaten importieren** die Metadaten-URL des IdP oder wähle **XML hochladen**. Prüfe die übernommenen Werte für Entity-ID, Anmelde-URL und Signaturzertifikat. Du kannst sie auch manuell eintragen.
3. Ordne unter **Erweitert** E-Mail, Name und Gruppen zu, falls der IdP andere Attributnamen nutzt. Lass **Signierte Assertions verlangen** aktiviert.
4. Speichere die Verbindung und teste eine Anmeldung über den IdP.

Verschlüsselt dein IdP Assertions, ergänze unter **Erweitert** ein passendes **SP-Zertifikat (PEM)** und **Privater SP-Schlüssel (PEM)**. Das Zertifikat erscheint in den SP-Metadaten; der private Schlüssel wird als Secret gespeichert und nicht erneut angezeigt. Richte die Verschlüsselung im IdP ein, bevor du **Verschlüsselte Assertions verlangen** aktivierst. Tale akzeptiert diese Einstellung nur mit einem Entschlüsselungsschlüssel und weist danach unverschlüsselte Assertions ab.

SAML kann vom IdP oder von Tale aus gestartet werden. Wenn du in Tale beginnst, schließe die Anmeldung im selben Browser ab. So kann der Callback das zu Beginn angelegte Cookie prüfen.

## Rollen und Teams bei der Anmeldung zuweisen

| Einstellung | Was sie steuert |
| --- | --- |
| **Standardrolle** | Rolle für neu angelegte Mitglieder, wenn keine Rollenregel passt; anfangs Mitglied. |
| **Rollen automatisch vom IdP zuweisen** | Ordnet Gruppen, App-Rollen, Jobtitel oder Claims Tale-Rollen zu. Prüfe vor dem Aktivieren, wer eine Admin-Regel erfüllen könnte. |

Rollenregeln werden von oben nach unten geprüft, und die erste passende Regel bestimmt die Rolle. Passt jemand auf mehrere Regeln – etwa mit den App-Rollen `Administrator` und `Employee` –, gilt die Rolle der Regel, die weiter oben steht, und nicht automatisch die mit den meisten Rechten. Stell die Regeln mit den meisten Rechten deshalb nach oben: Zieh eine Regel an ihrem Griff oder nutze ihre Pfeile **Nach oben** und **Nach unten**, und speichere dann.

Eine Regel mit der Quelle **IdP-Gruppe** erkennt genau eine Gruppe an ihrer **Gruppen-ID** und nie am Namen, denn mehrere Gruppen können gleich heißen. Gib für Entra die Objekt-ID der Gruppe ein. Für generisches OIDC, OAuth2 und SAML gibst du den Wert ein, den der IdP im Gruppen-Claim oder -Attribut sendet, genau wie gesendet; Platzhalter gelten hier nicht. Kann dein IdP dort Namen oder IDs senden, stell ihn auf IDs ein.

Gruppenregeln aus der Zeit, bevor Tale IDs verglichen hat, gelten weiter für den Namen und sind zur Prüfung markiert. Prüfe bei jeder in deinem IdP, welche Gruppe du meinst, wähle **Gruppen-ID verwenden**, gib die ID ein und speichere. Bis dahin lässt sich eine solche Regel nur verschieben oder entfernen. Prüfe Admin-Regeln zuerst.

Eine Regel mit der Quelle **Claim** liest den Wert unter ihrem **Claim-Pfad**. Punkte führen dabei in verschachtelte Claims, etwa bei `realm_access.roles`. Tale sucht zuerst nach dem Namen, wie er geschrieben ist, und liest so auch einen Claim oder ein SAML-Attribut als Ganzes, dessen eigener Name Punkte enthält, etwa `https://example.com/roles` oder `urn:oid:1.3.6.1.4.1.5923.1.1.1.1`. Liefert die Anmeldung den Claim einer Regel nicht, passt diese Regel auf niemanden, und Tale prüft die nächste.

Teams richten sich nach Verknüpfungen zwischen einer IdP-Gruppe und einem Team, nie nach Namen. Bei der Anmeldung kommt eine Person in die Teams, die mit ihren Gruppen verknüpft sind. Ein Team, in das eine Verknüpfung sie gebracht hat, verlässt sie, sobald keine ihrer Gruppen mehr damit verknüpft ist. Tale erstellt und löscht bei der Anmeldung kein Team, ignoriert Gruppen ohne Verknüpfung und entfernt nie eine Mitgliedschaft, die du oder SCIM vergeben hat. Auf der Einstellungsseite lassen sich diese Verknüpfungen noch nicht anlegen; verwalte [Teammitglieder](/de/platform/admin/teams) bis dahin von Hand oder über SCIM.

Eine Verknüpfung vergleicht dieselbe Gruppen-ID wie eine Regel mit der Quelle **IdP-Gruppe**. Bei Entra zählen für Teams auch Gruppen, die in anderen Gruppen verschachtelt sind; Rollenregeln lesen nur direkte Mitgliedschaften. Kann Tale die Gruppen nicht lesen oder lässt der IdP sie weg, weil es zu viele sind, bleiben die Teammitgliedschaften, wie sie sind.

Frühere Versionen ordneten Teams nach Gruppennamen zu, mit den Einstellungen **IdP-Gruppen mit Teams synchronisieren** und **Gruppen ausschließen**. Beide sind entfallen und wirken nicht mehr. Die damit entstandenen Teams und Mitgliedschaften bleiben bestehen, und du verwaltest sie wie jedes andere Team.

## Mitglieder über SCIM bereitstellen

1. Wähle unter **SCIM-Bereitstellung** die Aktion **Token generieren** und kopiere das Token sofort. Es wird nur einmal angezeigt.
2. Hinterlege das Token als Bearer-Zugangsdaten und die angezeigte **SCIM-Basis-URL** in der Bereitstellungskonfiguration deines IdP.
3. Stelle einen Testbenutzer und eine Testgruppe bereit. Prüfe, ob Mitglied und Team in Tale erscheinen, und teste Aktualisierung und Deaktivierung, bevor du weitere Personen einbeziehst.

SCIM-Users werden zu Mitgliedern, Groups zu Teams. Eine Deaktivierung (`active: false`) sperrt den Zugang des Mitglieds; die Reaktivierung stellt seine vorherige Rolle wieder her. Das Löschen eines SCIM-Users entfernt seine Organisationsmitgliedschaft, erhält aber sein Konto. Bei erneuter Bereitstellung gilt die Standardrolle der Verbindung.

Der Inhaber lässt sich über SCIM weder deaktivieren noch entfernen. Gruppen dürfen nur Mitglieder dieser Organisation enthalten. Eine Änderung des Benutzernamens wird abgelehnt, wenn die neue E-Mail-Adresse schon vergeben ist oder das Konto mehreren Organisationen angehört. So bleibt seine gemeinsame Anmeldeidentität geschützt.

Tale sucht Users über `userName` und Groups über `displayName`, jeweils mit dem Operator `eq`. Behalte diese Attribute als Abgleichsattribute deines IdP bei. Jeden anderen Filter lehnt Tale mit dem Fehler `invalidFilter` ab.

## Mitglieder über einen Authentifizierungsproxy anmelden

Eine Anwendung, die ihre Nutzer bereits authentifiziert, kann sie über ihren Reverse-Proxy in diese Organisation weiterreichen, sodass Mitglieder das Anmeldeformular von Tale nie sehen. Die Karte **Vertrauenswürdige Header** auf derselben Seite enthält den Schalter, die Rollen-Obergrenze und die Schlüssel, die der Proxy vorlegt.

1. Schalte **Anmeldungen über einen vertrauenswürdigen Proxy annehmen** ein und wähle die **Höchste Rolle, die ein Proxy zuweisen darf**. Der Rollen-Header wird auf diese Rolle begrenzt; Inhaber lässt sich nie zuweisen. Bei jeder Anmeldung folgt der Sitz des Mitglieds der zugewiesenen Rolle, mit zwei Ausnahmen: Ein Inhaber-Sitz ändert sich nie, und ein deaktiviertes Mitglied bleibt deaktiviert und wird abgewiesen.
2. Wähle **Schlüssel erstellen**, benenne ihn nach dem Proxy, der ihn erhält, und kopiere den Schlüssel sofort, denn er wird nur einmal angezeigt. Eine Organisation hält höchstens 10 gültige Schlüssel.
3. Richte den Proxy so ein, dass er Anmeldungen an die **Übergabe-URL** sendet, mit dem Schlüssel im Schlüssel-Header und den Identitäts-Headern unter **Header-Namen**. Ein Mitglied, das über den Proxy kommt, wird mit der ersten Anfrage der App angemeldet und sieht nie eine Anmeldeseite; die App bietet ihm keine Abmeldung an, da der Proxy diese Sitzung besitzt. Dass der Proxy `/log-in` auf dieselbe Adresse leitet, bleibt möglich.

Sollen die Seiten in der Seite der Anwendung selbst erscheinen, schalte unter **Einbettung** die Option **Einbettung in einem Frame erlauben** ein und trage die Herkunft der Seite unter **Erlaubte Herkünfte** ein; Tale lässt diese Herkunft dann als Frame-Vorfahren zu. Ein Frame trägt die angemeldete Sitzung nur, wenn die umgebende Seite zur selben Site wie Tale gehört.

Der Schlüssel bestimmt die Organisation: Ein Mitglied wird angemeldet, eine Adresse, die Tale noch nie gesehen hat, wird zum neuen Mitglied mit der zugewiesenen Rolle, und ein bestehendes Konto aus einer anderen Organisation wird abgewiesen. Schaltest du den Schalter aus, wird jeder Schlüssel abgewiesen, ohne dass einer widerrufen wird. **Widerrufen** stempelt einen Schlüssel, sodass der Proxy niemanden mehr anmelden kann; bereits gestartete Sitzungen bleiben angemeldet. Die [Authentifizierungskonfiguration](/de/self-hosted/configuration/authentication) des Betreibers beschreibt Header-Namen und Anforderungen an den Proxy.

Ein Mitglied mit der Rolle **Deaktiviert** kann sich weder über SSO noch über den Proxy in dieser Organisation anmelden, gleich welche Rolle der IdP oder der Proxy sendet. Die Anmeldeseite sagt ihm, dass sein Zugang ausgeschaltet ist. Um ihn wiederherzustellen, wählt ein Inhaber oder Admin eine Rolle für das Mitglied, oder SCIM reaktiviert es.

## Prüfen und Fehler beheben

Öffne eine separate Browsersitzung und wähle **Weiter mit SSO**. Die Organisationsauswahl erscheint nur, wenn mehrere Organisationen der Installation SSO aktiviert haben; wähle dort die Organisation anhand ihres Anzeigenamens. Andernfalls öffnet die Schaltfläche direkt den Identitätsanbieter der einen aktivierten Organisation, und eine in das E-Mail-Feld eingetragene Adresse wird nur als Anmeldehinweis weitergegeben – Tale leitet nicht nach E-Mail-Domain weiter. Melde dich an und prüfe Rolle und Teammitgliedschaften. **Verbindung testen** prüft die Verbindungsdaten, aber nicht, ob eine echte Person die vorgesehenen Zugriffsrechte erhält.

| Symptom | Was du prüfst |
| --- | --- |
| Abweichende Weiterleitung, etwa `AADSTS50011` | Vergleiche den registrierten Callback exakt mit Tales URL: Domain, Schema, Pfad und abschließender Schrägstrich. |
| Anmeldung scheitert mit „Single Sign-On ist wegen eines Serverfehlers fehlgeschlagen“ | Die Anmeldeseite nennt den Grund nicht. Öffne das [Audit-Log](/de/platform/admin/governance/audit-logs) und öffne das fehlgeschlagene Ereignis „sso login failed“ (`sso_login_failed` in einem Export) und lies sein Feld **Fehler**. Steht dort „carries no email for the signed-in user“, prüfe, ob der Anbieter den Claim sendet, den die Verbindung als E-Mail zuordnet, und ob die angeforderten Scopes ihn enthalten. Wer diesen Claim nicht hat, kann sich nicht anmelden. |
| Verbindungstest schlägt fehl | Prüfe Issuer/Endpunkte, Client-ID, Wert und Ablaufdatum des Secrets sowie nötige Zustimmungen beim Anbieter. |
| Fehler bei der Browserbindung | Starte die Anmeldung im selben Browser neu und erlaube die bei Weiterleitungen benötigten Cookies. |
| Falsche Rolle oder fehlendes Team | Prüfe die tatsächlichen IdP-Claims, die Rollenregeln und ihre Reihenfolge, Ausschlüsse und Gruppenberechtigungen. Eine **App-Rolle**-Regel passt auf den Wert der App-Rolle, nicht auf ihren Anzeigenamen oder ihre ID. |
| SCIM kann sich nicht verbinden | Prüfe Basis-URL, Bearer-Token und ob die Bereitstellung aktiviert ist. |
| Der IdP meldet den Fehler `invalidFilter` | Setze sein Abgleichsattribut für Users auf `userName` und für Groups auf `displayName`. |
| Die Proxy-Anmeldung wird abgelehnt | Prüfe, ob die Karte eingeschaltet ist, der Schlüssel nicht widerrufen wurde und der Proxy E-Mail-Header und Schlüssel bei der Übergabe-Anfrage sendet. |
| Ein Mitglied mehrerer Organisationen liest „Diese Sitzung ist auf die Organisation beschränkt, die dich angemeldet hat.“ | Eine Anmeldung über SSO oder den Proxy gilt nur für die Organisation, bei der sie das Mitglied angemeldet hat. **Bei diesem Arbeitsbereich anmelden** beendet die Sitzung und öffnet die Anmeldeseite; dort meldet sich das Mitglied mit Passwort oder über das SSO der anderen Organisation an. Mitglieder, die der Proxy angemeldet hat, sehen diese Schaltfläche nicht: Der Proxy würde sie wieder bei derselben Organisation anmelden. |
| Der API-Schlüssel eines Mitglieds wird in einer anderen Organisation mit `403 ORG_FORBIDDEN` abgewiesen | Einen Schlüssel, den ein Mitglied nach einer Anmeldung über SSO oder den Proxy für sich selbst erstellt, nimmt nur die Organisation an, die es angemeldet hat: In der eigenen Liste des Mitglieds steht unter **Gehört zu** **Dir — nur diese Organisation**, die Inhaber und Admins dieser Organisation sehen ihn unter dem Namen des Mitglieds. Sie finden ihn unter **Einstellungen > API > REST** und können ihn dort widerrufen, nur kann ein Admin den Schlüssel eines Inhabers nicht widerrufen. Ein Schlüssel, der nach einer Anmeldung mit Passwort entsteht, gilt in jeder Organisation des Mitglieds, [in der es einen Schlüssel haben darf](/de/platform/admin/api-keys#where-your-key-works); Näheres beschreibt [Dein Schlüssel nach einer Anmeldung über SSO](/de/platform/admin/api-keys#your-key-after-sso). |
| Fehlende Callback-URL oder Server-Konfigurationswarnung | Bitte den Betreiber, die [Authentifizierungskonfiguration](/de/self-hosted/configuration/authentication) zu prüfen. |

**Anmeldung deaktivieren** stoppt neue SSO-Anmeldungen; aktive Sitzungen bleiben bestehen. **Entfernen** löscht die Verbindungskonfiguration samt Zugangsdaten. Sorge vor beiden Aktionen für eine andere funktionierende Anmeldemethode.
