---
title: Use a Synology NAS with Tale
description: Keep Tale's files on NAS storage, or sync the documents that live on a Synology NAS into the knowledge base. What each route needs and what we have not tested.
---

A Synology NAS can serve a Tale deployment in two ways, and each has its own answer. As a place for Tale's own data it works only in part: DSM 7 has no S3 server for Tale's file store to use, so the files reach the NAS as a volume that the Docker host mounts. As a source of documents it is supported: a member connects the NAS's WebDAV server, and Tale copies the folders they choose into the knowledge base, once or kept in sync.

| You want to                                  | What works                                                                                                                                                                             | Section                                                     |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Keep Tale's data on the NAS                  | The file store on iSCSI or NFS storage from the NAS, or on an S3-compatible service you run. The databases stay on local disks or on an iSCSI LUN. | [Keep the instance's data on the NAS](#keep-data)           |
| Make the files already on the NAS searchable | Members connect the NAS's WebDAV server and import files once or keep a folder in sync.                                                                                                | [Sync the NAS's files into the knowledge base](#sync-files) |
| Turn every folder on the NAS into a project | An automation reads one NAS folder and keeps a project for each folder in it, if the NAS gives its folders an id. | [Turn every NAS folder into a project](#project-per-folder) |

## Before you start

Three roles meet in this guide: the DSM administrator who runs the NAS, the Tale operator who owns the deployment's environment and containers, and the members who connect the NAS under **Knowledge > Documents**. One person can hold all three. DSM menu names are those of its English interface; DSM shows them in your language.

Ask which DSM version the NAS runs and which version of the WebDAV Server package is installed. Synology publishes version 2.4.9 of the package for DSM 7.2 and later, and 2.4.8 for DSM 7.0 and 7.1.

We had no Synology hardware. Everything this guide says about DSM comes from Synology's documentation, and [the last section](#verified) lists what we checked on Tale's side and what we did not.

## Keep the instance's data on the NAS {#keep-data}

Tale keeps three kinds of data, and [moving one does not move the others](/self-hosted/configuration/data-residency):

| Data                                                           | In the packaged stack                                      | Setting                  |
| -------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------ |
| Application records: users, chats, runs, audit data            | Database `tale_app` in the `db` service, volume `db-data`  | `DATABASE_URL`           |
| Knowledge: extracted text, embeddings, search indexes          | Database `tale_knowledge`, in the same service and volume  | `KNOWLEDGE_DATABASE_URL` |
| Original files: documents, attachments, audio, generated media | The `object-store` service (MinIO), volume `object-store-data` | `OBJECT_STORE_*`         |

The original files are the natural candidate for a NAS: they need a file system or an S3 endpoint and nothing else.

### What a Synology offers and what it does not {#nas-offers}

Tale's file store speaks S3, and DSM has no S3 server for it:

- Package Center on DSM 7.x has no S3, MinIO or object-storage package. Synology's only S3 server, [S3 API Server](https://www.synology.com/en-us/releaseNote/S3APIServer), is for the GS3400 cluster: DSM Enterprise on at least five nodes.
- Do not plan on installing MinIO on the NAS as Tale's file store. Synology publishes no MinIO package, and MinIO's [community repository](https://github.com/minio/minio) is archived and distributed as source only. Tale's own stack already runs a MinIO container, the `object-store` service; the next section gives its volume a home on the NAS. Synology's C2 Object Storage speaks S3, but it is a paid cloud service and not software on your NAS.

What a NAS does offer is storage that a Linux host mounts over the network: iSCSI and NFS. The next section builds on that.

### Put the file store on NAS storage {#blob-on-nas}

Run Tale on a Linux Docker host of its own, and give the volume `object-store-data`, where the bundled object store writes, a home on the NAS. Keep the databases (`db-data`) on the host's local disks or on an iSCSI LUN. We advise against NFS for the databases: Postgres relies on every write it has flushed being on stable storage, and a network file system can cache writes or lose its connection in ways a local disk does not. That is our recommendation, not Synology's.

The host can reach NAS storage in two ways:

- **iSCSI.** In DSM, the SAN Manager package provides it: create a LUN and a target, and allow the Docker host as an initiator. iSCSI uses port 3260. The host logs in to the target, creates a file system on the LUN and mounts it, so the file system is your choice.
- **NFS.** Turn NFS on under **Control Panel > File Services > NFS**, then give the Docker host access to the shared folder under **Control Panel > Shared Folder > Edit > NFS Permissions > Create**. The share is exported as `/<volume>/<share>`, for example `/volume1/tale-blobs`. Synology lists NFS versions 2, 3, 4 and 4.1, and 4.1 only on specific models. NFSv3 needs the firewall rule "Mac/Linux file server", NFSv4 needs the ID-mapping domains of NAS and host to match, and shares on HFS+ or exFAT cannot be exported.

<Warning>

We have not run Tale's bundled object store on NAS storage, so treat this layout as untested. One thing we did check: MinIO does not need extended attributes. On a file system that reported `Not supported` for them (a macOS bind mount under Docker Desktop), the bundled MinIO image started, stored an object with its content type and ETag, and returned the same bytes; it keeps an object's metadata in a file next to it (`xl.meta`). What we did not check: MinIO on an NFS share or an iSCSI LUN, and what MinIO itself recommends for network file systems. Read that before you rely on NFS. The container runs as root (the image reports `uid=0`), so the export or the file system must let root write.

</Warning>

Mount the storage on the Docker host, then check that root can write to it, as the container will. Replace `/mnt/tale-blobs` with your path:

```bash
docker run --rm -v /mnt/tale-blobs:/data alpine:3.22 sh -c '
  touch /data/write-test && rm /data/write-test && echo writable'
```

A mount that root can write to prints `writable`. Any error means the object store cannot write there either.

Then attach the storage to the volume in a Compose file you maintain; [Run Compose yourself](/self-hosted/install/own-compose) lists the shipped layout. Both variants below are examples. Docker Compose accepts them merged with the repository's `compose.yml`, but we have not mounted a Synology with either.

<Tabs>

<Tab title="iSCSI LUN or any mounted directory">

```yaml
# compose.override.yml (example)
volumes:
  object-store-data:
    driver: local
    driver_opts:
      type: none
      o: bind
      device: /mnt/tale-blobs
```

`/mnt/tale-blobs` is where the host mounts the LUN's file system. Mount it before Docker starts the stack, and make the start depend on that mount: with the mount missing, the directory is empty and the object store would write to the host's own disk. `db-data` takes the same override, with a LUN only.

</Tab>

<Tab title="NFS export">

```yaml
# compose.override.yml (example)
volumes:
  object-store-data:
    driver: local
    driver_opts:
      type: nfs
      o: addr=192.168.1.20,nfsvers=4.1,rw,hard
      device: ':/volume1/tale-blobs'
```

`addr` is the NAS and `device` the export path. Set `nfsvers` to a version your NAS offers: `4.1` is the highest that Synology lists, and only on specific models. A mount that cannot be made fails when the stack starts. Docker mounts the share from the Docker host, so that host needs an NFS permission on the share.

</Tab>

</Tabs>

Set this up before the first upload. A Docker volume's options are fixed when it is created, so an existing `object-store-data` keeps the storage it has, and moving the files it holds is a migration of its own; [Choose and move data stores](/self-hosted/configuration/data-residency) says how files move between stores. `tale deploy` generates its own Compose file and reads `compose.override.yml` only in `tale dev`, so this layout needs a Compose file of your own.

### Use an S3-compatible service instead {#s3-service}

Tale can keep original files in any S3-compatible service, for the whole deployment (`OBJECT_STORE_*`) or for one organization (**Settings > Data residency > Object storage**). [Choose and move data stores](/self-hosted/configuration/data-residency) has the steps. Three things matter next to a NAS:

- Members' browsers upload and download through presigned URLs, so the service must be reachable from the browsers, not only from the backend. For the deployment default that address is the one in `OBJECT_STORE_PUBLIC_ENDPOINT`; for an organization's bucket it is the endpoint saved in its connection. Give it an https address with a certificate the browsers trust: a browser refuses to send files from an https page to a plain http address.
- A bucket on a private network is refused with `PRIVATE_HOST_BLOCKED` unless the operator sets `TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1`. That setting lifts Tale's own check only. On Docker, the backend containers' egress fence also rejects private addresses, and this setting does not open it. We have not tested a bucket on the LAN; [Admit the NAS in Tale](#admit-nas) describes what opens the fence for a listed address.
- A service whose certificate no public authority signed needs its authority trusted by the backend: see [Give the NAS a certificate Tale trusts](#nas-certificate).

<Warning>

`TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1` is not specific to one bucket. It lets the backend call model providers and S3 endpoints on every private address. Read the private-network opt-ins in [Harden a production deployment](/self-hosted/operate/security/hardening) before you set it. The WebDAV file source does not need it: `TALE_WEBDAV_SOURCE_HOSTS` passes the NAS through the fence by itself.

</Warning>

We recommend no particular server. None of them keeps the files on the NAS unless it stores its objects on NAS storage, which is the layout above with a service in between.

### Run Tale on the NAS itself {#tale-on-nas}

We have not run Tale on a NAS and do not promise that it works. These are the constraints Synology documents for Container Manager ([release notes](https://www.synology.com/en-us/releaseNote/ContainerManager)), and the ones Tale adds:

- Compose projects need DSM 7.2 or later. The `docker compose` command line comes with Container Manager 24.0.2-1543, which is DSM 7.2.1 and later; builds 1606 and 1706 need DSM 7.3 and 7.4.
- Container Manager is not limited to Plus models. The ARM models it supports are a short list, for example DS420j, DS223, DS220j, DS120j and DS423; older models such as DS218, DS118 and DS418 are not on it.
- Synology documents no RAM minimum. Tale's documentation names none for this version either, and we have not measured what a NAS needs.
- The settings of a container cannot be changed after it is created; Synology says to duplicate the container to change them.
- Tale needs Docker Engine 24.0 or later with Compose, the Docker socket for the sandbox spawner, and `NET_ADMIN` for the backend services ([Run Compose yourself](/self-hosted/install/own-compose)). We did not check whether Container Manager provides them.

### Back up what lives on the NAS {#nas-backups}

A NAS that holds Tale's data adds a second place to back up. [Backups and restore](/self-hosted/operate/backups-and-restore) lists what a recoverable instance needs. With a Compose file of your own, your backup process covers those stores, and the NAS's copy of `object-store-data` is one of them.

- The CLI's snapshot captures the volume `object-store-data` by name. We have not checked whether a Hyper Backup copy of a running store restores cleanly: restore a test copy into a fresh volume and read a file through Tale before you rely on it.
- An S3-compatible service, an organization's own bucket and an external database are outside the CLI's snapshot. Backing them up is yours.
- Hyper Backup can send a share to local shared folders, a remote NAS, rsync servers, C2, Dropbox, Google Drive, Azure, S3 and other S3-compatible services. A multi-version backup can be read only with Hyper Backup, Hyper Backup Explorer or Hyper Backup Vault; only local shared folders and rsync servers can hold single-version backups as plain files. Plan a restore with that in mind.
- Hyper Backup does not understand a live database directory. This is our recommendation, not Synology's: do not let it copy a LUN that holds a running Postgres. Dump `tale_app` and `tale_knowledge` with `pg_dump` from the `db` container into a shared folder on a schedule, and back that folder up. Tale's documented restore is the CLI snapshot's, so test restoring a dump before you rely on it.

## Sync the NAS's files into the knowledge base {#sync-files}

Tale can read a NAS directly. A member connects the NAS's WebDAV server under **Upload documents > From a WebDAV server** in **Knowledge > Documents**, browses it, and imports files once or keeps a folder in sync. A sync scans the NAS about every 15 minutes. Tale only reads: it lists folders and downloads files, and never writes, renames or deletes anything on the NAS. [Import from a WebDAV server or a Synology NAS](/platform/knowledge/webdav-import) covers the member's side. This section covers what the DSM administrator and the Tale operator set up first.

### Turn on WebDAV Server and create a user {#dsm-webdav}

1. Install the **WebDAV Server** package from Package Center ([Synology's tutorial](https://kb.synology.com/en-us/DSM/tutorial/How_to_access_files_on_Synology_NAS_with_WebDAV)). WebDAV is this separate package: Synology documents no WebDAV endpoint in Synology Drive Server.
2. In the package's HTTP/HTTPS settings, note the ports: by default 5005 for HTTP and 5006 for HTTPS ([Synology's help](https://kb.synology.com/en-us/DSM/help/WebDAVServer/webdav_server?version=7)). Tale connects to the HTTPS port.
3. Create a DSM user for Tale alone. On its **Applications** tab, set **WebDAV Server** to **Allowed**. On its **Permissions** tab, give it **Read** on the shared folders Tale should see and on nothing else. DSM's share permissions apply to WebDAV ([Synology's troubleshooting page](https://kb.synology.com/en-us/DSM/tutorial/How_to_fix_WebDAV_connection_issues)).
4. Leave anonymous WebDAV off.

A dedicated read-only user suits Tale because it only reads. It also limits the damage of a leaked password, which matters here: Synology lists WebDAV Server among the services that do not support two-factor authentication ([Synology's list](https://kb.synology.com/en-us/DSM/tutorial/OTP_packages_supportability)). Give the user a long random password.

Decide whose DSM account members use. Each member types a user name and password into their own connection. With one shared account, whoever knows the password can sync everything it can read. With an account per member, DSM keeps deciding who may read what, and each account needs **WebDAV Server** allowed. Either way, what a sync brings in becomes a copy in Tale, and Tale's rules govern it, not DSM's: documents are visible organization-wide by default ([Choose who can read it](/platform/knowledge/documents#choose-who-can-read-it)).

### Give the NAS a certificate Tale trusts {#nas-certificate}

Tale checks the NAS's certificate as a browser does, and no per-connection setting turns that off. A certificate that no public authority signed, such as a self-signed one, makes the connection fail: the member is told that Tale does not trust the server's security certificate. There are two ways out, and the first needs nothing in Tale.

**Use a certificate from a public authority.** In DSM, open **Control Panel > Security > Certificate**, choose **Add**, and pick **Get a certificate from Let's Encrypt**. For your own domain, Let's Encrypt must reach the NAS on port 80 from the internet (the HTTP-01 challenge); a wildcard certificate is available only for Synology DDNS names such as `name.synology.me`. Such a certificate is valid for 90 days and DSM renews it. Then assign it to WebDAV Server under **Settings** on the same page: the package's HTTPS port uses the certificate that DSM assigns to it. Members enter the name on the certificate, for example `https://name.synology.me:5006`.

**Trust the NAS's own certificate.** Use this when the NAS has no public name. A self-signed certificate that DSM creates is valid for one year. When it expires, every sync fails until the NAS has a valid certificate again, and until Tale trusts the new one if its authority changed. Two things to know first. The address must use a name the certificate lists, so a certificate for `nas.lan` does not cover `192.168.1.20`. And what you hand to Tale is trusted for every outbound TLS connection the backend makes, not for the NAS alone: hand over the NAS's own certificate, or a private authority you control, never a broad bundle.

Give Tale the certificate of the authority that signed the NAS's certificate. A server certificate that an authority signed is not accepted on its own; a self-signed certificate is its own authority and is.

<Warning>

DSM's certificate export contains the NAS's private key. Synology describes the exported file as holding the certificate, the private key and the self-signed root certificate. Take only the certificate files out of the archive, and never put the private key into `.env`, into a file Tale reads or into a container. A private key's first line reads `-----BEGIN PRIVATE KEY-----` or `-----BEGIN RSA PRIVATE KEY-----`, a certificate's `-----BEGIN CERTIFICATE-----`. As a last safeguard, Tale refuses a value that holds a private key.

</Warning>

1. Export the certificate in DSM with **Action > Export certificate** on the certificate page, and keep the root certificate, a PEM file.
2. Turn the file into one line of base64:

   ```bash
   base64 < nas-cert.pem | tr -d '\n'
   ```

3. Put the line in the deployment's `.env` as `TALE_EXTRA_CA_CERTS_B64`:

   ```dotenv .env
   TALE_EXTRA_CA_CERTS_B64=<the line from step 2>
   ```

4. Recreate the services that run the Tale image: in a workspace, run `tale deploy`; in a Compose file of your own, recreate `backend-api` and `backend-worker`. When a container starts, its entrypoint decodes the value into a file and points Node's `NODE_EXTRA_CA_CERTS` at it, and the container's log says `Trusting the certificate authority in TALE_EXTRA_CA_CERTS_B64 for outbound TLS`.

A value that is not the base64 of PEM certificates, or that holds a private key, is refused whole: the log says `TALE_EXTRA_CA_CERTS_B64 is not the base64 of PEM certificates, or it holds a private key — ignored`, and the service starts without it. A file you mounted and named in `NODE_EXTRA_CA_CERTS` takes precedence over the value, and the log says that too. A workspace deployed with `tale deploy` hands the project's `.env` to every service that runs the Tale image, so the value reaches all of them. On Kubernetes, add the key to the `tale-env` Secret, which the backend Deployments read with `envFrom`.

**Mount the file instead.** In a Compose file you maintain, you can mount the PEM file and set `NODE_EXTRA_CA_CERTS`, Node's own variable, on `backend-api` and `backend-worker`. Keep the file readable by the user the backend runs as (mode `0644`):

```yaml
# compose.override.yml (example)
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

Node reads the variable once, when the process starts. It does not stop when the file is missing or unreadable: it logs `Ignoring extra certs from` and the path, and goes on without them. If members still see the certificate error, look for that line in the log of `backend-api`.

### Admit the NAS in Tale {#admit-nas}

Tale's backend dials the NAS on a member's word, from inside your network, so you decide which servers a member may reach. A host on the public internet is reached over https with no further setting. A host on a private network, such as a NAS at `192.168.1.20` or `nas.lan`, and any plain `http://` address are refused until you list the host in `TALE_WEBDAV_SOURCE_HOSTS` in the backend environment:

```dotenv .env
TALE_WEBDAV_SOURCE_HOSTS=192.168.1.20,nas.lan
```

- Separate entries with commas; semicolons, spaces and line breaks work too. Each is a bare host name or IP address: no `https://`, no port, no path, no wildcard and no network range.
- An entry matches exactly, ignoring case. `192.168.1.20` does not admit `192.168.1.21`, and `nas.lan` does not admit `files.nas.lan`. Write the host as members will type it. A name counts as private when it resolves to a private address.
- A listed host can also be reached over plain `http://`, on port 5005. The password then travels unencrypted with every request, so keep plain http to a network you trust.
- Cloud metadata addresses stay refused whatever the list says, and so do the rest of the link-local range (`169.254.0.0/16`), `0.0.0.0/8` and the multicast and reserved ranges, when an entry is such an address itself. A loopback address (`127.0.0.1`, `localhost`) can be listed, since a test server sits there, but a NAS never needs it and it lets members reach the backend's own services: leave it out.
- The list applies to the whole deployment: every member who can write to the knowledge base, in every organization, can ask Tale to connect to a listed host, with any credentials they type.
- Take a host off the list and the syncs that used it fail with a message that names the host. The documents they brought in stay, and nobody is asked to reconnect.

Two places read the list. The backend reads it each time a member connects and each time a sync runs. On Docker, the container's entrypoint reads it once more, when the container starts, because the backend containers carry an egress fence of their own: a firewall that rejects the private IPv4 ranges `10.0.0.0/8`, `172.16.0.0/12` and `192.168.0.0/16`, except the networks the container is attached to and DNS to its resolvers, and always rejects link-local addresses, which include the cloud metadata address. A NAS on your LAN sits in one of those ranges, so for each IPv4 address in the list, and for the addresses each host name resolves to at that moment, the entrypoint adds a rule that lets it through, ahead of the rejections, and writes `TALE_WEBDAV_SOURCE_HOSTS: <host> passes the egress fence` to the container's log (`<name> (<address>)` for a host name). Nothing else of the private space opens, and no rule is made for a link-local, loopback or `0.0.0.0/8` address. IPv6 entries need no rule, since the fence is IPv4 only. `TALE_ALLOW_PRIVATE_PROVIDER_HOSTS=1` is not needed for the WebDAV file source, and it does not change the fence.

Because the entrypoint resolves a name once, at start:

- A NAS whose address changes needs a fixed address, such as a DHCP reservation, or a restart of the container so that it resolves the name again.
- A name that does not resolve at start logs `TALE_WEBDAV_SOURCE_HOSTS: <name> does not resolve — no pass-rule for it`, and the service starts anyway. Members then see that Tale can't reach the server until the container restarts with the name resolving.
- The rule opens the address, not a name or a port: whatever answers on that address is reachable from the container.

Apply a change by recreating `backend-api` and `backend-worker`, or, in a workspace, by running `tale deploy`. Both the backend and the entrypoint read the environment the container was created with, and `docker compose restart` keeps the old one. On Kubernetes the NetworkPolicy takes the place of the fence: extend its last rule to the NAS's address, as [Deploy on Kubernetes](/self-hosted/install/kubernetes) describes.

### Make the NAS reachable from Tale {#reach-nas}

- **Same network.** A NAS on the Docker host's own network, or on a VPN they share, needs nothing beyond the settings above.
- **QuickConnect does not carry WebDAV**, nor SMB, NFS, FTP or third-party apps. A QuickConnect address is no use here.
- **A Tale host elsewhere**, in a data center for example, reaches the NAS through a public name with port forwarding (Synology DDNS or your own domain, forwarding port 5006 to the NAS), or through a VPN between the two. The DSM 7.4 package catalogue includes VPN Server and Tailscale. A VPN address is private for Tale's purposes, so list it in `TALE_WEBDAV_SOURCE_HOSTS`. Forwarding a port exposes the NAS's WebDAV login to the internet: restrict it to your Tale host's address where your router or firewall can.
- **DSM's reverse proxy** under **Control Panel > Login Portal > Advanced > Reverse Proxy** can forward HTTPS on port 443 to the WebDAV ports. We have not tested WebDAV behind it.

### Connect and check {#connect-check}

A member who can write to the knowledge base connects the NAS: they open **Knowledge > Documents**, choose **Upload documents > From a WebDAV server**, and enter the address, the DSM user name and the password. The address is `https://<nas>:5006`, or `https://<nas>:5006/<share>` to start inside one share. Tale asks the server for its top folder with those credentials before it keeps anything, so a mistyped password, an address that is no WebDAV server or a certificate Tale cannot verify stores nothing.

The connection belongs to the member: one per member and organization. The dialog shows the address and the user name and never the password, which Tale stores encrypted with `ENCRYPTION_SECRET_HEX`. Replacing that key makes every saved connection unreadable, and members connect again, so keep it stable ([Environment reference](/self-hosted/configuration/environment-reference)).

Check the whole path with one small file imported once, then a small folder kept in sync. The first run is queued at once and later changes follow about every 15 minutes. Tale skips what a share keeps for itself and what editors leave behind: `@eaDir`, `#recycle`, `#snapshot` and similar folders, `.DS_Store`, `Thumbs.db`, `desktop.ini`, `~$` lock files and temporary downloads.

If Tale says the address answers but not as a WebDAV server, put a share in the address: `https://<nas>:5006/<share>`. One third-party WebDAV app reports that DSM's WebDAV Server answers 405 at its root. We could not check that.

### When connecting fails {#connect-fails}

| What the member sees                                    | What it usually means                                                                                                                                                                                                                                                    | What to do                                                                                                                                                                                                                      |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "This Tale installation doesn't allow that address."    | The host is not in `TALE_WEBDAV_SOURCE_HOSTS`, or is spelled differently from the address typed.                                                                                                                                                                         | List the host exactly as typed, without a port, and recreate the backend services.                                                                                                                                              |
| "Tale can't reach the server."                          | A wrong address or port, a NAS that is off, WebDAV Server not running, a QuickConnect address, a `.local` name that containers usually cannot resolve, or, on Docker, a listed name that did not resolve when the container started, or an address that has moved since. | Test from the backend container, as below. Use an IP address or a DNS name your resolver knows. Look for `does not resolve` in the backend log, give the NAS a fixed address, and restart the container once the name resolves. |
| "Tale doesn't trust the server's security certificate." | A self-signed or privately signed certificate, an expired one, or a name in the address that the certificate does not list.                                                                                                                                              | See [Give the NAS a certificate Tale trusts](#nas-certificate).                                                                                                                                                                 |
| "The address answers, but not as a WebDAV server."      | The DSM address was used instead of WebDAV Server's port, WebDAV Server is not installed or not running, or the root is not served.                                                                                                                                      | Use port 5006, check the package, and put a share in the address.                                                                                                                                                               |
| "The server rejected the username or password."         | A mistyped user name or password.                                                                                                                                                                                                                                        | Check both. A password that changed on the NAS means the member connects again.                                                                                                                                                 |
| "The server refused access."                            | The user cannot read that folder, or may not use WebDAV Server.                                                                                                                                                                                                          | Check the DSM user's **Permissions** and **Applications** tabs.                                                                                                                                                                 |
| **Reconnect needed** on a synced folder                 | The NAS refused the saved password, because it changed, or `ENCRYPTION_SECRET_HEX` was replaced.                                                                                                                                                                         | The member connects the server again; their documents stay.                                                                                                                                                                     |
| **Sync failed** on a synced folder                      | The NAS was away, a certificate expired, the host left the list, or a folder is too large to list.                                                                                                                                                                       | Select the icon to read the cause. A NAS that is only away is retried at the next run and is never blamed on the password.                                                                                                      |

To test the path from where Tale connects, run `curl` inside the backend container. Any HTTP status, such as 401, shows that the name resolves and the connection opens. `-k` skips the certificate check, because `curl` does not read `NODE_EXTRA_CA_CERTS`; the certificate is a separate question, answered above. A `curl` error 6 means the name did not resolve, 7 that the connection failed and 28 that it timed out. In a workspace deployed with `tale deploy`, run the same `curl` with `docker exec` in the container that runs the backend:

```bash
docker compose exec backend-api \
  curl -ksS -o /dev/null -w '%{http_code}\n' https://nas.lan:5006/
```

When you ask for help, give the DSM version, the WebDAV Server package version and the sentence the dialog showed. Never send the password.

### Turn every NAS folder into a project {#project-per-folder}

An automation can turn the folders inside one NAS folder into projects and keep them in step: a new folder gets a project, a renamed folder renames its project, and each project receives only its own folder's files. [Turn every folder of your NAS into a project](/platform/automations/projects-from-folders) covers the member's side. The automation reads the NAS with one member's connection, so everything above applies to that connection: the address in `TALE_WEBDAV_SOURCE_HOSTS`, a certificate Tale trusts, and a DSM user that may read the folders. What it adds is that the NAS must give every folder an id, because Tale follows a folder through a rename by that id and never by its path. Each project's sync follows its folder the same way, so a renamed folder, a renamed base folder and a NAS you connect again under another address, such as its host name once it has a certificate, keep their files, and their projects too when the NAS gives the base folder an id ([what each change does](/platform/automations/projects-from-folders#follows)). Library syncs made for the old address still fail until you connect it again. Each project's sync scans its own folder about every 15 minutes, like any WebDAV sync, so a base folder with 40 folders means 40 scans each time.

### Check whether the NAS gives folders an id {#folder-id-check}

Tale looks for `oc:fileid`, `DAV:resource-id` or `oc:id` in the answer to a `PROPFIND`. Synology documents none of them for WebDAV Server, and we have had no Synology device to ask. To see what yours answers, ask it about one folder with `curl`, after setting `DSM_USER` to the name of the DSM user. `--user` without a password makes `curl` ask for it, so the password stays out of your shell history, and `-k` skips the certificate check for this test only:

```bash
DSM_USER=tale-reader
curl -k --user "$DSM_USER" -X PROPFIND \
  -H 'Depth: 0' -H 'Content-Type: application/xml' \
  --data '<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><d:resource-id/><oc:fileid/><oc:id/></d:prop></d:propfind>' \
  'https://nas.lan:5006/Projects/Acme/'
```

A property that comes back under `200 OK` with a value is an id the NAS gives; one under `404 Not Found` is not offered. Rename the folder in DSM, ask again with its new address and compare: an id that stays the same is one Tale can follow. When every property is missing, the automation refuses the NAS with **The server gives its folders no id** and changes nothing. It cannot tell an id that changes with the folder's name from one that stays: if the value changed after the rename, do not use this NAS for the automation, because Tale would make a second project for the renamed folder and, if you chose that, archive the first.

Check one more thing, which a rename does not show: that an id is never handed out twice. Delete a test folder in DSM, make another folder of the same name and ask again: the id must be a different one. Tale trusts an id completely, so on a server that gives a new folder the id of a deleted one, as an id that is a recycled file-system number may, the project of the deleted folder would take in the files of the new folder, and nothing would say so.

### Push instead: Cloud Sync into Tale's WebDAV server {#push-route}

When Tale cannot reach the NAS, the NAS can reach Tale. Tale runs a WebDAV server of its own, and Synology's Cloud Sync supports WebDAV-compatible services as a target. A Cloud Sync task can then push a share into the Document Hub. Synology documents the pieces; we have not run this combination.

On Tale, an account with access to developer settings generates an app password under **Settings > API > WebDAV**. Use the organization's address `https://<your-tale-host>/dav/<org-slug>/documents/`, the account's email as the user name and the app password ([Open Tale documents through WebDAV](/platform/connectors/webdav)). On the NAS, create a Cloud Sync task for a WebDAV-compatible service. Synology's tasks are bi-directional, one-way download-only or one-way upload-only; upload-only pushes the NAS's changes to Tale. Cloud Sync uses HTTP on port 80 unless the URL carries https or a port, so write `https://` in the address.

What Synology documents about Cloud Sync and WebDAV ([Synology's help](https://kb.synology.com/en-us/DSM/help/CloudSync/cloudsync_working_with_different_cloud?version=7)): file modified times are not synced, paths over 2,048 characters and names over 255 are skipped, the path must not contain `/./` or `/../`, there are no incremental updates, and the longest polling period is one day. Tale's WebDAV server refuses `Depth: infinity` and needs a `Content-Length` on uploads ([WebDAV API](/develop/webdav-api)); we do not know whether Cloud Sync's requests satisfy that.

| Aspect                 | Pull: members connect the NAS                                                          | Push: Cloud Sync into Tale                                                                     |
| ---------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Who starts a transfer  | Tale, about every 15 minutes                                                           | The NAS, on Cloud Sync's schedule, at most a day apart                                         |
| Network direction      | Tale reaches the NAS                                                                   | The NAS reaches Tale; no inbound port on the NAS                                               |
| What counts as changed | A file's size and modified time on the NAS                                             | Whatever Cloud Sync decides: it transfers no increments and keeps no modified times for WebDAV |
| Credentials            | A DSM user, read-only, in each member's sealed connection                              | A Tale app password, kept on the NAS and revocable on its own                                  |
| Where files land       | The folder a member syncs, kept in step; a file the NAS reports gone leaves the mirror | The Document Hub, like any WebDAV client's upload; deletions untested                          |
| Operator settings      | `TALE_WEBDAV_SOURCE_HOSTS`, a trusted certificate (`TALE_EXTRA_CA_CERTS_B64`)          | None in Tale; Tale's address must be https and reachable from the NAS                          |
| Tested by us           | Against Apache's WebDAV module and Tale's WebDAV server, not against DSM               | No                                                                                             |

## What we verified and what we did not {#verified}

We had no Synology hardware. Verified on Tale's side:

- Tale's WebDAV client against Apache's `mod_dav` and against Tale's own WebDAV server, including a 27 MB file streamed from the server and names with Unicode characters.
- Tale reads only a file's size and modified time to decide whether it changed. It never sends `Depth: infinity` and uses no locks.
- Synology's housekeeping folders are skipped, and a private host that the operator did not name is refused.
- In a container with the real iptables rules, the egress fence rejected a LAN address. Named in `TALE_WEBDAV_SOURCE_HOSTS` by address, the NAS answered while the neighbouring address stayed rejected; named by host name, it answered too.
- Tale's client against an Apache HTTPS server with a self-signed certificate, the kind DSM can create for itself, failed with a certificate error and succeeded once `NODE_EXTRA_CA_CERTS` pointed at that certificate. With Node 22, a private certificate authority we created for the test was refused without the variable and accepted with it, and a missing file only logged a warning.
- The entrypoint turned `TALE_EXTRA_CA_CERTS_B64` into a file that Node trusted, for a certificate authority and for a self-signed certificate. It refused a value that held a private key, ignored a value that was not the base64 of PEM, and left a mounted `NODE_EXTRA_CA_CERTS` file alone.
- The bundled MinIO image, on a file system that reports `Not supported` for extended attributes (a macOS bind mount under Docker Desktop), started, stored an object with its content type and ETag and returned the same bytes. The Compose examples merge with the repository's `compose.yml`.
- Memory. In this release Tale reads a file whole before it stores it, as it does for every import, up to the upload limit of 512 MiB. Syncing a 400 MB file raised the backend's resident memory from about 0.4 GB to 1.7 GB while the file was read. A file above the limit was refused before a byte was read, and memory did not rise. An organization has up to four syncs reading at the same time, across all workers, while one worker runs at most `WORKER_CONCURRENCY` of them (5 by default), so give the backend memory for the largest files your shares hold, or keep such files out of the folders you sync.

Not verified:

- Any Synology hardware or DSM version, and the behavior of DSM's WebDAV Server beyond what Synology documents: how it answers at its root, how it reports modified times and ETags, how it handles locks, `Depth: infinity` and very large files, and the certificate it issues.
- A running `tale deploy` workspace with these variables. We read the Compose file it generates, which hands the project's `.env` to every service that runs the Tale image, but did not deploy one.
- `object-store-data` on NFS or iSCSI storage, what MinIO itself recommends for network file systems, and backing the store up with Hyper Backup.
- Tale on Container Manager.
- Cloud Sync into Tale's WebDAV server.
- WebDAV Server behind DSM's reverse proxy.
- Whether DSM's WebDAV Server gives folders an id, keeps it through a rename and never gives a deleted folder's id to a new one. The automation that makes a project of every folder needs one, and [Check whether the NAS gives folders an id](#folder-id-check) shows how to ask.
