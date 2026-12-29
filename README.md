# pi-light-kit

Skills, roles, rules and guards for coding agents, for two hosts from one folder: the Pi CLI and Pi Roam.

- **Pi CLI:** a package with the extensions and skills listed under `pi` in `package.json`.
- **Pi Roam:** a plugin (`plugin.json`). It checks every tool call of the agents and changes nothing else.

## The guards in Pi Roam

- `read`, `write`, `edit` and `bash` pass the same guard scripts as in the Pi CLI, on the machine the session works on.
- A reviewed list of harmless tools runs without a check. Everything else needs a person's approval: installing or
  switching plugins, changing Pi Roam's own settings, the `pi-roam` command, and any tool that is not on the list.
- Agents cannot use terminals. People still can.
- When a guard is missing, broken or too slow, the call does not run. Only the guard against very large output lets a
  call through then, as in the Pi CLI.

These rules prevent accidents. They are not a sandbox: a script that builds its command at run time can pass them.

### Install it as part of the device policy

Installed like any other plugin, an agent could switch it off, and a broken version would leave sessions unguarded.
Name it in the device policy instead (`/etc/pi/pi.json`, on macOS `/Library/Application Support/Pi/pi.json`):

```json
{ "plugins": { "sources": ["/opt/pi-light-kit"] } }
```

That file, the kit's folder and every folder above it must belong to root and be writable by nobody else.

### Other machines

On the machine Pi Roam runs on, the guards find Node and the kit by themselves. Any other machine a session works on
needs both, and the file `pi-light-kit.json` in its device policy folder, with full paths:

```json
{ "node": "/usr/bin/node", "kit": "/opt/pi-light-kit" }
```

Without it, `read`, `write`, `edit` and `bash` are blocked there.
