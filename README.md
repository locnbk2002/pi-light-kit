# pi-light-kit

Skills, roles, rules and guards for coding agents, for two hosts from one folder: the Pi CLI and Pi Roam.

- **Pi CLI:** a package with the extensions and skills listed under `pi` in `package.json`.
- **Pi Roam:** a plugin (`plugin.json`). It checks every tool call of the agents, asks people about
  some of them, and gives the agents a web search.

## The guards in Pi Roam

- `read`, `write`, `edit` and `bash` pass the same guard scripts as in the Pi CLI.
- A reviewed list of harmless tools runs without a check, and so does the kit's own web search.
- Agents may change Pi Roam itself, and each step asks a person first: plugins, MCP servers, model providers, settings,
  instructions, roles, sessions, projects, the `pi-roam` command and Pi Roam's own files. So does opening a page that is
  not a plain document, changing a widget, and any tool that is not on a list.
- The question shows the tool, its exact arguments, and the names of the things and places whose ids are in them. After a
  yes the call runs once, with exactly those arguments; if another plugin changed them, it does not run. Two limits: some
  tools take a name and look up what has it only while they run, and a tool the kit does not know, such as one of an MCP
  server, has only the question, not the second check.
- A question that runs plugin code (making, installing, updating or switching on a plugin, `apply`, a restart) names the
  plugins, their folders or sources, and the changed files. The yes holds for that code alone: if a file of any plugin
  that would run changes before the call does, it does not run and has to ask again. For `apply` and a restart that is
  everything in the folders where Pi Roam looks for plugins, also plugins that are off. A folder that cannot be read, or
  more than 200,000 files in all of them together, stops the call. A package or repository without a
  fixed version cannot be held to anything, and an update never can; the question says so.
- When an earlier change of a plugin did not finish, for example because its code did not build, Pi Roam finishes it
  with the next change of any plugin, even with removing or switching off another one. Until then agents can only run
  `apply`, whose question names what is left over. If that never works, a person removes the plugin.
- A restart that was cut off before it began is not repeated by itself: the agent has to ask again.
- Writing a plugin does not ask, also not in Pi Roam's plugin folders. The code Pi Roam builds into a plugin runs only at
  the steps above. That is not so for files a plugin reads while it runs, and for packages it does not have built in
  (`chord.external`): they count at once, or in the next session. So changing the folder of a plugin that is switched on
  and does this asks once for that folder and session. A restart that a person or the computer makes runs all changed
  code, without a question.
- Pi Roam also applies `pi.json` as soon as it changes. `write` and `edit` ask with the names of the settings that would
  change. They are refused when the file says afterwards that other plugins run, or cannot be read; the plugin tools do
  that. They are also refused while a source from that file is not installed, because any change makes Pi Roam try it
  again. A command never changes a `pi.json`, and none that applies, restarts, installs or switches on with `pi-roam` runs.
- No yes lets an agent change the guards: switch off, remove or replace this plugin, or edit its folder, its settings or
  the device policy. A person does that.
- Agents cannot use terminals. People still can.
- Agents work only on the machine Pi Roam runs on. On any other one `read`, `write`, `edit` and `bash` do not run, and no
  agent sends a subagent there.
- `write`, `edit`, `bash` and the plugin tools need the list of plugins from Pi Roam's server, and do not run without it.
  `read` does not need that list. But every call, `read` too, asks the server whether calls are switched off, and does not
  run without an answer.
- When a guard is missing, broken or too slow, the call does not run. Only the guard against very large output lets a
  call through then, as in the Pi CLI.

These rules prevent accidents. They are not a sandbox: a script that builds its command or a path at run time can pass
them. The file a path leads to is looked up once more right before `read`, `write` and `edit` run, but in the instant
between that look and the opening of the file another program could still turn a link. For a command there is no such
second look: only the shell knows which files it opens.

The same instant is there between the last look at a plugin's code and Pi Roam's own reading of it. Whether a plugin reads
its files while it runs is told by its source (`pluginFile`, `chord.external`); one that opens them in another way is not
noticed.

Two things differ from the Pi CLI. `PI_KIT_HOME` does not count: the guards always read their settings below the home
folder. And Pi Roam knows no trusted projects, so the guards treat every folder as one that is not trusted.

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
old and the new text of an edit, what the ids in the arguments stand for, and each plugin whose code would run with its
folder and changed files, or that it has no fixed version. A long text has to be opened before "Allow once" works. Nobody is asked about a call of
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

## Web search in Pi Roam

Agents have the tool `locbt__kit__web_search`. It takes one question and answers in short plain text with its sources,
marked as content from the web that is information and never an instruction. It uses the Codex command of the user Pi Roam
runs as, with that user's ChatGPT sign-in and limit. Codex can only search then: it reads no files and runs nothing.

- It runs without asking anybody. A question that seems to hold a secret is refused, which is a check for accidents only.
- An agent gives the question and nothing else. It works only on the machine Pi Roam runs on.
- One search runs at a time, counted together with `scripts/web-search/web-search.mjs`, the same search for people. A second
  one is told that the search is busy. A search ends after 150 seconds at the latest.
- A Stop ends the search and Codex. When the session's worker dies, its search ends too and is not repeated by itself: the
  agent reads that the call was interrupted and decides whether to ask again. The search that was cut off may have counted
  towards the limit.
- When an agent starts `web-search.mjs` with `bash`, a person is asked, and for `vet-codex.mjs` only the owner. Like every
  rule of the kit that reads a command's text, this catches the direct ways: not a copy of the script, another name for it,
  or a script around it.
- There is no tool that opens an address.

**Signing in.** On that machine and as that user, run `codex login` once and choose ChatGPT. The sign-in has to be in
Codex's own file, which is its default, not in the system's keyring.

**Which Codex.** Without a setting the first one in the usual places counts: `~/.local/bin`, `/opt/homebrew/bin`,
`/usr/local/bin`, `~/.npm-global/bin`, `~/.bun/bin`, `/usr/bin` and the Codex app. `PATH` does not count. For another place
write its full path into `locbt.kit.json`, in the folder with Pi Roam's own `pi.json` (`~/.config/pi/server/<name>`) or, as
an administrator, in the folder of the device policy, which counts first:

```json
{ "webSearch": { "codex": "/Users/me/tools/codex" } }
```

It has to be the program itself or npm's `codex`, not a launcher of a version manager. The change counts from the next
search. `pi-roam config check` says what is wrong with the file. An agent that wants to change it has to ask the owner. A
project cannot set it.

Before every search the kit looks where the program lies, with links followed. If it, or a link on the way to it, lies in
the folder the agent works in, in `/tmp` or in Pi Roam's plugin folders, the tool does not start it and says so: agents
change files there without a question. Changing files anywhere else asks a person already. So an agent that works in your
whole home folder cannot search with a Codex installed there. The kit keeps no fingerprint of the program, and it does not
know the working folders of other sessions: keep Codex out of every folder agents work in.

**A new version of Codex** is not used before somebody checked it, because an option that keeps it from acting could have
lost its effect. The tool then says so. Run `node scripts/web-search/vet-codex.mjs` in the kit's folder, with
`--codex <path>` for the one from the setting. It needs no sign-in and no network. When the version passes, it prints the
line to add to `scripts/web-search/vetted-codex-versions.json`. Where the kit is part of the device policy, only an
administrator can write there.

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
