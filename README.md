# pi-light-kit

Skills, roles, rules and guards for coding agents, for two hosts from one folder: the Pi CLI and Pi Roam.

- **Pi CLI:** a package with the extensions and skills listed under `pi` in `package.json`.
- **Pi Roam:** a plugin (`plugin.json`). It checks every tool call of the agents and changes nothing else.

## The guards in Pi Roam

- `read`, `write`, `edit` and `bash` pass the same guard scripts as in the Pi CLI.
- A reviewed list of harmless tools runs without a check.
- Agents may change Pi Roam itself, and each step asks a person first: plugins, MCP servers, model providers, settings,
  instructions, roles, sessions, projects, the `pi-roam` command and Pi Roam's own files. So does opening a page that is
  not a plain document, changing a widget, and any tool that is not on a list.
- The question shows the tool, its exact arguments, and the names of the things and places whose ids are in them. After a
  yes the call runs once, with exactly those arguments; if another plugin changed them, it does not run. Two limits: some
  tools take a name and look up what has it only while they run, and a tool the kit does not know, such as one of an MCP
  server, has only the question, not the second check.
- Writing a plugin does not ask for every file, also not in Pi Roam's plugin folders, because Pi Roam runs none of it
  yet. It runs at the steps that ask: making or installing the plugin, `apply`, and a restart. A restart that a person or
  the computer makes runs it too, without a question.
- No yes lets an agent change the guards: switch off, remove or replace this plugin, or edit its folder, its settings,
  the device policy or a `pi.json` that names it. A person does that.
- Agents cannot use terminals. People still can.
- Agents work only on the machine Pi Roam runs on. On any other one `read`, `write`, `edit` and `bash` do not run, and no
  agent sends a subagent there.
- When a guard is missing, broken or too slow, the call does not run. Only the guard against very large output lets a
  call through then, as in the Pi CLI.

These rules prevent accidents. They are not a sandbox: a script that builds its command or a path at run time can pass
them. The file a path leads to is looked up once more right before `read`, `write` and `edit` run, but in the instant
between that look and the opening of the file another program could still turn a link. For a command there is no such
second look: only the shell knows which files it opens.

Two things differ from the Pi CLI. `PI_KIT_HOME` does not count: the guards always read their settings below the home
folder. And Pi Roam knows no trusted projects, so the guards treat every folder as one that is not trusted.

### Install it as part of the device policy

Installed like any other plugin, anybody could switch it off by mistake, and a broken version would leave sessions
unguarded. Name it in the device policy instead (`/etc/pi/pi.json`, on macOS `/Library/Application Support/Pi/pi.json`):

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

### Check it after installing or updating

Pi Roam also loads a plugin that does nothing, without a word. So ask an agent of a new session to run this with `bash`:

```sh
pi-light-kit-gate-probe
```

The call is blocked with this answer:

```text
pi-light-kit <version> checks every tool call of this agent. The self-check found every part of the gate.
```

If parts are missing, the answer names them. If the shell answers "command not found", nothing checks this agent: take the
kit out of use until that is repaired.

## Tests

`pnpm run typecheck` and `pnpm test`. The tests run in `scripts/test-sandbox.sh`, where they cannot change a file of this
machine, have an empty home folder and no network. What this does not do:

- It protects files, not secrets: a test can read everything you can read, your home folder too.
- Programs on this machine that listen on a socket file outside `/run` and `/tmp` can still be reached, for example one in
  your home folder.
- It takes only a few harmless variables of your shell along, such as `PATH` and the language.
- One test, `test:policy`, runs outside it, in a small system of its own.

It needs Linux with bubblewrap. **On macOS** `pnpm test` runs nothing. Run `pnpm run typecheck` and `pnpm run test:rules`
there; the second judges commands and files but never runs one. Run the full tests on Linux, for example in a virtual
machine.
