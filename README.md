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

Other plugins of this Pi are trusted. They are code the owner installed, they run in the same process as the kit, and Pi
Roam cannot tell the kit from them. So review a plugin before you install it, and let no agent install one unasked.

### Approvals

A call that needs approval waits, and a card with the exact call appears in the chat and in the Inbox. "Allow once"
covers this one call: when anything about it, its folder, its machine, the file it reaches or the reasons has changed, it
does not run. When somebody refuses, nobody answers within a week, or the agent is stopped, the call does not run and the
agent is told not to try another way. An answer that was not used before its session was archived counts for nothing
after a restore, also when the kit was off meanwhile: Pi Roam keeps the time of its last archive, and an older answer
counts no more. When something else is archived in the moment between an answer and the call, the agent asks once more.

The card shows the whole call: the file and where its links lead, a command's other arguments apart from the command, the
old and the new text of an edit. A long text has to be opened before "Allow once" works. Nobody is asked about a call of
more than 20,000 characters; the agent is told to split it. Characters that a page does not show are written as
`\u{202e}`; where the call has such text itself, its backslash is doubled.

| Question | Who may answer |
| --- | --- |
| Ordinary: writing outside the working folder, deleting work in Git, the network, `pip install` into a project | Editors of the session and above |
| High-risk, see below | Only the owner of this Pi |

High-risk is what the kit recognises by the name of a tool or program, or the place of a file: pushing, merging on the
server, releases, publishing, deploying, everything that changes Pi Roam itself (plugins, settings, sessions, access,
connected servers), access rights elsewhere, credentials and dotenv files, administrator rights, installing for the
whole machine, `ssh`, and any tool or command the kit does not know or cannot read. A script that does one of these under
its own name (`make release`) is not recognised.

Who may view a session sees its transcript, as everywhere in Pi Roam: Viewers read every command and file content an
agent submits and every result it gets, also those only the owner may allow. An approval decides whether a call runs, not
who reads it. So keep work with secrets in a session or project that only the right people can view. The kit's own list
of questions holds one short line of each call. When a new question is stored, the lines of calls that ended more than 30
days ago are deleted.

Agents cannot answer: Pi Roam takes answers from signed-in people only. But an agent's commands run as the same user as
Pi Roam. A program it starts could therefore ask Pi Roam for a sign-in link; the kit asks the owner when a command names
`pi-roam` or its data folder, and does not see what a script does.

### Command rules

The rules for `bash`, `read`, `write` and `edit` are in `hosts/roam/guards/rules/command-rules.ts`. They follow the
permission rules of the Pi CLI; `hosts/roam/guards/test/rule-cases.ts` lists what both do, and under "Where Pi Roam
differs" every difference. The strictest answer of the rules and the guard scripts counts.

A command is judged from every folder it may run in: after `false && cd /tmp`, both. A command the kit cannot read for
sure asks the owner, and so does one with too many possible folders or files, or with a variable that makes another
program run (`LD_PRELOAD`, `GIT_SSH_COMMAND`). What never runs is searched for all the same.

### Before an update, a rollback or a removal

While the kit is off, a call that waits runs unchecked as soon as its session wakes, and agents at work go on unchecked.
So before you change the kit, on the machine Pi Roam runs on and as its user (`pi-roam status` names the data folder),
keep this order:

1. `node hosts/roam/approvals/waiting-calls.mjs refuse <data folder>`: from now on every call of every agent is refused,
   also one that is allowed afterwards. This stays until step 8, through restarts and new versions.
2. Stop the agents at work, and their subagents one by one: stopping the main one does not stop them.
3. `node hosts/roam/approvals/waiting-calls.mjs withdraw <data folder>`: finds the waiting calls of all sessions, starts
   sleeping sessions, withdraws the questions and looks again. Go on only after "CHECKED" and exit code 0. Otherwise it
   says what is left. A call in an archived session cannot be ended there: restore the session, run this again, and
   archive it again. When somebody runs `resume` meanwhile, it stops: questions asked since then are for people.
4. Restart Pi Roam, with calls still refused. A call that was just being checked is checked again then, and refused.
5. `node hosts/roam/approvals/waiting-calls.mjs list <data folder>`: only looks. Again, go on only after "CHECKED".
6. Update, roll back or remove the kit.
7. After an update, ask an agent to run `true`. The answer must be that every call is refused at the moment: that shows
   that the new version checks calls and knows the switch.
8. `node hosts/roam/approvals/waiting-calls.mjs resume <data folder>`. Before a removal, or a rollback to a version
   without approvals, there is nothing to lift: those do not know the switch.

"CHECKED" means: calls were refused all the time, no call the kit knows of waits, and no session reports an agent at work.
It is no proof that nothing is left. Pi Roam offers no way to see a call that was being checked at the moment its session
was archived, sessions report their state with a delay, and programs that earlier calls started may still run. If somebody
runs `resume` in between, start again with step 1.

**Archived sessions** are not looked into. The tool prints how many there are, or that this cannot be told. What to do with
them depends on the change:

- **You update the kit.** Nothing. The gate stays, and the calls of an archived session are checked when it is restored.
- **You remove the kit, or go back to a version without the gate.** Before step 2, restore every archived session that had
  work, stop its agents, and empty it: withdraw what waits and delete messages that are still queued. Or never restore it
  while the kit is not there: its calls would run unchecked.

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
