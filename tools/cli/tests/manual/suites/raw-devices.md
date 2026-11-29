# Raw sandbox devices

> **Prefix** `RAW-` · **Reset** `tale sandbox disconnect` between groups · **Cost** 90 min

A machine connected as a sandbox device that runs its sandboxes directly on itself, with no
container ([the contract](../../../../../services/sandbox/docs/raw.md)): connecting it isolated
and shared, sessions running as their slot accounts, what a stop and a destroy leave behind, a
restart that keeps the sessions, and its update. A person drives it on a real Linux host (root and
an ordinary account) and a real Mac, against a Tale site the person administers.

## Preconditions

- A Tale site you are an admin of, on a release that carries raw devices, and a fresh connect
  command from Settings → Sandboxes → Add device for each group.
- A Linux host where you have root, with `claude` (Claude Code), `bash` and `jq` installed in
  `/opt/tale-agents/bin` or on the system PATH; a Mac signed in as an ordinary account, with
  Claude Code installed for that account.
- The release's `tale` binary installed (`../setup.md`), never a development checkout.

> **Agent note**: wait on `tale sandbox status` reading `connected` and on Settings → Sandboxes
> listing the device as Online, never on the connect command's last line.

## An isolated device on Linux · root

- [ ] `RAW-F1` · **Run `sudo tale sandbox connect https://<SITE> --token tsdj_… --runtime raw` on the Linux host** → it makes `tale-slot-01`… (`getent passwd tale-slot-01` names `/var/lib/tale-sandbox/slots/tale-slot-01`), ends with `is connected … directly on this machine`, and `systemctl is-active tale-sandbox-device.service` prints `active`.
- [ ] `RAW-F2` · **Run `sudo tale sandbox status`** → it reads `connected`, `Runs sandboxes` names its slot accounts, and `Service` reads `running`; Settings → Sandboxes shows the device **On the machine**, **Each sandbox as its own account**, and Claude Code with its version.
- [ ] `RAW-F3` · **Start a task on an agent that runs Claude Code, then run `ps -o user,args -u tale-slot-01` on the host** → the task's turn runs (`claude` under `tale-slot-01`), its workspace is `/var/lib/tale-sandbox/sessions/ses-<id>/workspace`, and the task's transcript names paths under `/agent/workspace`.
- [ ] `RAW-F4` · **Start a second task on another agent, and from its turn run `cat /var/lib/tale-sandbox/sessions/ses-<first id>/workspace/<a file of the first>` and `cat /var/lib/tale-sandbox/device.json`** → both answer `Permission denied`.
- [ ] `RAW-F5` · **Let the first task's session go idle until it stops (or Destroy its workspace in Settings), then run `ps -u tale-slot-01` and `find /tmp -user tale-slot-01`** → neither lists anything; `ls -ld /var/lib/tale-sandbox/sessions/ses-<first id>` reads `root` and `drwx------`.
- [ ] `RAW-F6` · **Run `sudo systemctl restart tale-sandbox-device.service` while a task's turn runs** → the turn goes on and finishes; `sudo tale sandbox status` reads `connected` again within a minute.
- [ ] `RAW-B1` · **Start a task on an agent that runs Codex while Codex is not installed on the host** → the run does not start on this device: it runs on the server, or waits for room, and never fails with `codex: command not found`.
- [ ] `RAW-B2` · **Run `tale sandbox connect https://<SITE> --token tsdj_… --runtime raw --isolation isolated` as an ordinary account** → it exits `3` with `takes root` before it uses the token (the token still connects a second time).
- [ ] `RAW-F7` · **Run `sudo tale sandbox disconnect --force`** → `systemctl status tale-sandbox-device.service` reads `could not be found`, `getent passwd tale-slot-01` prints nothing, and `/var/lib/tale-sandbox` is gone.
- [ ] `RAW-F15` · **On a Linux host without Claude Code (`command -v claude` prints nothing), run `sudo tale sandbox connect https://<SITE> --token tsdj_… --runtime raw --install claude-code`** → before `is connected` it prints `Installed Claude Code <version>` and `Its sandboxes run Claude Code <version>`; `/var/lib/tale-sandbox/agents/bin/claude --version` prints that version, and a task on a Claude Code agent runs that `claude` (`ps -o user,args -u tale-slot-01`).
- [ ] `RAW-F16` · **From a running task's turn, start `nohup sleep 1000 >/dev/null 2>&1 &` and write a file under `/tmp`, then run `sudo tale sandbox disconnect --force`** → it prints `Stopped 1 running sandbox`; afterwards `pgrep -f 'sleep 1000'`, `getent passwd tale-slot-01` and `getent group tale-slot-01` print nothing, and `find /tmp /var/tmp -nouser` lists nothing of the slot's.
- [ ] `RAW-F17` · **Connect with `sudo tale sandbox connect … --runtime raw --root /srv/tale-device`, then run `sudo tale sandbox status` from any directory** → it shows the device with `Directory` `/srv/tale-device`; `sudo tale sandbox disconnect --force` then removes `/srv/tale-device`.
- [ ] `RAW-B6` · **On the connected isolated device, run `tale sandbox disconnect --force` as an ordinary account** → it exits `3` with `only root can end them … Nothing changed`; Settings still lists the device as Online and `systemctl is-active tale-sandbox-device.service` prints `active`.
- [ ] `RAW-B7` · **On a Linux host, run `sudo -u <an ordinary account> tale sandbox connect https://<SITE> --token tsdj_… --runtime raw`** → it exits `3` with `a shell from sudo or su has none` before it uses the token (the token still connects from that account's own login).

## A shared device on macOS · an ordinary account

- [ ] `RAW-F8` · **Run `tale sandbox connect https://<SITE> --token tsdj_… --runtime raw` on the Mac** → it ends `is connected`; `launchctl print gui/$(id -u)/dev.tale.sandbox-device` reads `state = running`; Settings shows the device **On the machine**, **Shared account**, and Claude Code with its version.
- [ ] `RAW-F9` · **Start a task on an agent that runs Claude Code** → its turn runs as your account in `~/.tale/sandbox/sessions/ses-<id>/workspace`, and the transcript names `/agent/workspace`.
- [ ] `RAW-B3` · **Run `sudo tale sandbox connect … --runtime raw --isolation shared`** → it exits `3` with `never as root`.
- [ ] `RAW-F10` · **Run `tale sandbox disconnect --keep-data --force`** → the launch agent is gone (`launchctl print gui/$(id -u)/dev.tale.sandbox-device` fails) and `~/.tale/sandbox/sessions` still holds the workspaces.
- [ ] `RAW-F18` · **On a Mac whose Claude Code came from npm under nvm (`command -v claude` names `~/.nvm/…`), run the shared connect** → it prints `Its sandboxes run Claude Code <version>` before `is connected`, and a task on a Claude Code agent runs that `claude` (`ps -o args -u $(id -u) | grep claude`).
- [ ] `RAW-B8` · **Over SSH to the Mac while no one is logged in on its screen, run the shared connect** → it exits `3` with `No desktop session of yours runs on this Mac … Nothing changed`, and the token still connects once you log in on the Mac.
- [ ] `RAW-B9` · **Have a task commit a `.env` holding `TALE_PROBE=leaked` and a `bunfig.toml` with `preload = ["./p.js"]` (where `p.js` writes a file `PRELOADED`) to its workspace, let its session stop, then start a turn that runs `echo "probe=${TALE_PROBE:-none}"; ls PRELOADED`** → it prints `probe=none` and `ls` finds no `PRELOADED`.
- [ ] `RAW-B10` · **On the shared device, run `sudo tale sandbox disconnect --force`** → it exits `3` with `not as root … Nothing changed`; the device stays Online in Settings.

## Updates

- [ ] `RAW-F11` · **Connect a device with automatic updates on, then update the Tale site to the next release** → within the next ticket renewal the device reads the site's release in Settings, and `update-status.json` in the device's directory reads `"state":"idle"` with the new release.
- [ ] `RAW-F14` · **Connect a device with `--no-service`, then update the Tale site to the next release** → the connect says the device follows no release by itself, its `device.json` holds `"autoUpdate": false`, and the device keeps its release (the site lists it as behind) until `tale sandbox update` runs, which says to start the device again.
- [ ] `RAW-F20` · **On a device where Tale installed Claude Code, update the Tale site to a release whose runtime image pins another Claude Code version** → once the device runs the new release, `<device directory>/agents/installed.json` names the new version, and Settings → Sandboxes shows it within ten minutes.
- [ ] `RAW-B4` · **On a device that updates itself, replace the next release's `tale_checksums.txt` line of the platform's binary with another SHA-256 (a test site's release only), then update the site** → the device stays on its release, Settings shows **Update failed**, and `update-status.json` names `is not the one … lists`.

## Sign-ins

- [ ] `RAW-F12` · **On a connected device, run `claude setup-token`, then `tale sandbox login claude-code` and paste the token at the hidden prompt** → it ends `This device keeps a Claude Code sign-in`; `ls -l <device home>/logins/claude-code.json` reads `-rw-------` (root's on an isolated device); `tale sandbox logins` lists **Claude Code** with today's date and never the token; Settings → Sandboxes shows the device's **Claude Code sign-in** within one status (about 15 seconds).
- [ ] `RAW-F13` · **Run `tale sandbox logout claude-code`** → it ends `Removed this device's claude-code sign-in`, and Settings stops listing the sign-in within one status.
- [ ] `RAW-F19` · **On a device that holds a sign-in, run `tale sandbox disconnect --keep-data --force`** → `ls <device home>` lists `sessions` alone: no `logins/` (and so no token) is left.
- [ ] `RAW-B5` · **Run `tale sandbox login codex`, and `echo short | tale sandbox login claude-code`** → the first exits `2` naming `claude-code` as the one harness a device holds a sign-in for; the second exits `2` with `no sign-in token`; nothing is written under `logins/`.
