# pi-light-kit

Skills, roles, rules and guards for coding agents, for two hosts from one folder: the Pi CLI and Pi Roam.

- **Pi CLI:** a package with the extensions and skills listed under `pi` in `package.json`.
- **Pi Roam:** a plugin (`plugin.json`). It checks every tool call of the agents and changes nothing else.

## The guards in Pi Roam

- `read`, `write`, `edit` and `bash` pass the same guard scripts as in the Pi CLI.
- A reviewed list of harmless tools runs without a check. Everything else needs a person's approval: installing or
  switching plugins, changing Pi Roam's own settings, the `pi-roam` command, sending a subagent to another machine,
  opening a page that is not a plain document, and any tool that is not on the list.
- Agents cannot use terminals. People still can.
- Agents work only on the machine Pi Roam runs on. On any other one `read`, `write`, `edit` and `bash` do not run.
- When a guard is missing, broken or too slow, the call does not run. Only the guard against very large output lets a
  call through then, as in the Pi CLI.

These rules prevent accidents. They are not a sandbox: a script that builds its command or a path at run time can pass
them.

Two things differ from the Pi CLI. `PI_KIT_HOME` does not count: the guards always read their settings below the home
folder. And Pi Roam knows no trusted projects, so the guards treat every folder as one that is not trusted.

### Install it as part of the device policy

Installed like any other plugin, an agent could switch it off, and a broken version would leave sessions unguarded.
Name it in the device policy instead (`/etc/pi/pi.json`, on macOS `/Library/Application Support/Pi/pi.json`):

```json
{
  "plugins": { "sources": ["/opt/pi-light-kit"] },
  "kinds": {
    "pi.mcp.files": { "value": { "machineFile": false, "projectFile": false }, "lock": true }
  }
}
```

That file, the kit's folder and every folder above it must belong to root and be writable by nobody else.

The second part keeps Pi Roam from starting the programs an `mcp.json` names: no tool call starts those, so no guard sees
them, and a subagent that only works in a folder would be enough. Outside servers can still be added in Pi Roam itself.
