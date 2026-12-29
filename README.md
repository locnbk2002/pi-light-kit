# pi-light-kit

Skills, roles, rules and guards for coding agents, for two hosts from one folder: the Pi CLI and Pi Roam.

- **Pi CLI:** a package with the extensions and skills listed under `pi` in `package.json`.
- **Pi Roam:** a plugin (`plugin.json`). It checks every tool call of the agents and asks people about some of them.

## The guards in Pi Roam

- `read`, `write`, `edit` and `bash` pass the same guard scripts as in the Pi CLI, on the machine the session works on.
- A reviewed list of harmless tools runs without a check. Everything else needs a person's approval: installing or
  switching plugins, changing Pi Roam's own settings, the `pi-roam` command, and any tool that is not on the list.
- Agents cannot use terminals. People still can.
- When a guard is missing, broken or too slow, the call does not run. Only the guard against very large output lets a
  call through then, as in the Pi CLI.

These rules prevent accidents. They are not a sandbox: a script that builds its command at run time can pass them.

### Approvals

A call that needs approval waits, and a card with the exact call appears in the chat and in the Inbox. "Allow once"
covers this one call: when anything about it, its folder, its machine or the reasons has changed, it does not run. When
somebody refuses, nobody answers within a week, or the agent is stopped, the call does not run and the agent is told not
to try another way.

| Question | Who may answer |
| --- | --- |
| Ordinary: writing outside the working folder, deleting work in Git, the network, installing programs | Editors of the session and above |
| High-risk, see below | Only the owner of this Pi |

High-risk is what the kit recognises by the name of a tool or program, or the place of a file: pushing, merging on the
server, releases, publishing, deploying, everything that changes Pi Roam itself (plugins, settings, sessions, access,
connected servers), access rights elsewhere, credentials and dotenv files, administrator rights, and any tool or command
the kit does not know or cannot read. A script that does one of these under its own name (`make release`) is not
recognised.

Agents cannot answer: Pi Roam takes answers from signed-in people only. But an agent's commands run as the same user as
Pi Roam. A program it starts could therefore ask Pi Roam for a sign-in link; the kit asks the owner when a command names
`pi-roam` or its data folder, and does not see what a script does.

### Command rules

The rules for `bash`, `read`, `write` and `edit` are in `hosts/roam/guards/rules/command-rules.ts`. They follow the
permission rules of the Pi CLI; `hosts/roam/guards/test/rule-cases.ts` lists what both do, and under "Where Pi Roam
differs" every difference. The strictest answer of the rules and the guard scripts counts, and a command the kit cannot
read asks.

### Before an update, a rollback or a removal

While the kit is off, a call that waits runs unchecked as soon as its session wakes. So before you change the kit, on the
machine Pi Roam runs on and as its user (`pi-roam status` names the data folder):

1. Stop the agents at work, and their subagents one by one: stopping the main one does not stop them.
2. `node hosts/roam/approvals/waiting-calls.mjs refuse <data folder>`: from now on every call of every agent is refused,
   also one that is allowed afterwards. This stays until step 5, through restarts and new versions.
3. `node hosts/roam/approvals/waiting-calls.mjs withdraw <data folder>`: finds the waiting calls of all sessions, starts
   sleeping sessions, withdraws the questions and looks again. Go on only after "CONFIRMED" and exit code 0. Otherwise
   it says what is left. A call in an archived session cannot be ended there: restore the session, run this again, and
   archive it again.
4. Update, roll back or remove the kit, and check that the guards work.
5. `node hosts/roam/approvals/waiting-calls.mjs resume <data folder>`. Before a removal, or a rollback to a version
   without approvals, there is nothing to lift: those do not know the switch.

`waiting-calls.mjs list <data folder>` only looks.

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
