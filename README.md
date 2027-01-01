# pi-light-kit

Skills, roles, rules and guards for coding agents, for two hosts from one folder: the Pi CLI and Pi Roam.

- **Pi CLI:** a package with the extensions and skills listed under `pi` in `package.json`.
- **Pi Roam:** a plugin (`plugin.json`). It checks every tool call of the agents, asks people about
  some of them, and has them follow the kit's workflow.

## The guards in Pi Roam

- `read`, `write`, `edit` and `bash` pass the same guard scripts as in the Pi CLI.
- A reviewed list of harmless tools runs without a check.
- The web search of the optional plugin `locbt.web-search` runs without a question to a person, after the gate has checked
  what it sends. See [Web search in Pi Roam](#web-search-in-pi-roam).
- The questions agents ask you with the optional plugin `locbt.ask-user` need no approval. Without that plugin, agents are
  told to use Pi Roam's own tool, which takes no other answer once it has options.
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
  Of two allowed changes of the same `pi.json` in one session, the second waits for the first and is then refused, because
  the content is another one. Between two sessions only the look right before the change tells that.
- A session without a project works in a folder that Pi Roam makes in its data folder (`scratch`). That one counts as an
  ordinary working folder.
- No yes lets an agent change the guards: switch off, remove or replace this plugin, or edit its folder, its settings or
  the device policy. A person does that.
- Agents cannot use terminals. People still can.
- Agents work only on the machine Pi Roam runs on. On any other one `read`, `write`, `edit` and `bash` do not run, and no
  agent sends a subagent there.
- `write`, `edit`, `bash` and the plugin tools need the list of plugins from Pi Roam's server, and do not run without it.
  `read` does not need that list. But every call, `read` too, asks the server whether calls are switched off, and does not
  run without an answer.
- When a guard is missing, broken or too slow, the call does not run. Only the guard against very large output lets a
  call through then, as in the Pi CLI. A `package.json` that is broken, for example during a merge, keeps no guard from
  starting.

These rules prevent accidents. They are not a sandbox: a script that builds its command or a path at run time can pass
them. The file a path leads to is looked up once more as the last thing before `read`, `write` and `edit` run, and they
open the place found then. In the instant between, another program could still put a link in the place of a folder. For a
command there is no such second look: only the shell knows which files it opens.

A tool that waits by itself and goes on later does not pass the last look again: its start was checked. It only does not
go on while calls are switched off. None of Pi Roam 1.12.0's own tools that ask does that. One of another plugin or an
MCP server could; the kit does not know it, so it goes on without that check too, and could start something new then.

The same instant is there between the last look at a plugin's code and Pi Roam's own reading of it. Whether a plugin reads
its files while it runs is told by its source (`pluginFile`, `chord.external`); one that opens them in another way is not
noticed.

Two things differ from the Pi CLI. `PI_KIT_HOME` does not count: the guards always read their settings below the home
folder. And Pi Roam knows no trusted projects, so the guards treat every folder as one that is not trusted.

Other plugins of this Pi are trusted. They are code the owner installed, they run in the same process as the kit, and Pi
Roam cannot tell the kit from them. A plugin that Pi Roam loads before the kit can also wrap a tool inside the kit's lock,
and change a call of `bash` or another tool after it was checked. The kit does not see that. So review a plugin before you install it, and let no agent install one unasked.

### Approvals

A call that needs approval waits, and a card with the exact call appears in the chat and in the Inbox. "Allow once"
covers this one call: when anything about it, its folder, its machine, the file it reaches or the reasons has changed, it
does not run. When somebody refuses, nobody answers within a day, or the agent is stopped, the call does not run and the
agent is told not to try another way. An answer that was not used before its session was archived counts for nothing
after a restore, also when the kit was off meanwhile: Pi Roam keeps the time of its last archive, and an older answer
counts no more. When something else is archived in the moment between an answer and the call, the agent asks once more.
Both times come from the computer's clock, so an answer can count wrongly when somebody sets that clock back in between.

**Questions of subagents.** The card stands in the conversation that made the call, so in the subagent's own tab, and in
the Inbox. So that nobody has to look for it, the main conversation shows a button below the message field, such as
"reviewer waits for your approval". It opens the same cards with the same buttons. It is there for everybody who may
answer the question now and may write in the session. One question stays one question: an answer in any place settles it
in all of them.

The main agent hears of it too, when the question is open for five seconds and the agent is idle: a message under the
subagent's name that starts with "[Written by pi-light-kit" says that it waits, and starts a turn in which the agent can
tell you. The message names no command, because that is the subagent's text. The agent cannot answer, and the message
permits nothing. Each question is told at most once. An agent that works hears nothing before its turn ends, also while its script
waits for the subagent: the button shows all the same. So the message never comes into a turn that your own words started
and never ends what they allow there ("push main to origin", see [the workflow](#the-workflow-in-pi-roam)). What you
send while the agent answers such a message joins that turn, as with a subagent's report: a push in it asks you first.

An answer wakes the call at once. When that signal gets lost, the session finds the stored answer within about a minute.
For that, and to end the call when its day is over, Pi Roam keeps the session's worker process running while a call
waits.

The card shows the whole call: the file and where its links lead, a command's other arguments apart from the command,
the old and the new text of an edit, what the ids in the arguments stand for, and each plugin whose code would run with
its folder and changed files, or that it has no fixed version. The changed files are those that could be told; the yes
holds for all code of these plugins. A long text has to be opened before "Allow once" works. Nobody is asked about a
call of more than 20,000 characters; the agent is told to split it. Characters that a page does not show are written as
`\u{202e}`; where the call has such text itself, its backslash is doubled.

**"Allow in this session"** stands beside "Allow once" for ordinary questions of `bash`, `write` and `edit` (see the table),
and for a command that is high-risk only because nobody can tell what it does. The card says what it covers before anybody
presses it, and a card without the button says why:

- A command: exactly the same text and options, in the same folder on the same machine.
- `write` and `edit`: every file in the folder the file really is in, and below it, on the same machine. Links are
  followed at every call. It is not offered for `/`, the home folder and those above it, folders of the system, of Pi or
  of Pi Roam, and folders with secrets or with settings of the guards. The same is looked at for every later file, in its
  own folder and in each one up to the allowed one: while one of them holds such a file, the call asks again.

A command that nobody can read for sure, such as `cd $1` or `rm "$X"`, stays the owner's question: only the owner can
allow it for the session, and only that very text. The same text can do something else each time, because files and
programs decide it, and the kit cannot check that. So the button is left out when the command names anything that is asked
about every time (a push, a merge, a release, publishing, deploying, `ssh`, sign-ins, files with secrets, administrator
rights, `pi-roam`), when a part of a known program is unknown (`git $X` may be a push), and for every other risk. A push
that a script or a variable hides under another name is not recognised, as everywhere in the kit. Such a yes ends when who
gave it is not the owner any more.

It holds for the session's subagents too, and for no other session. Every check still runs on every call. A reason of a
kind that was not in the question asks again, and so does another place outside the working folder that a command would
write to; a risk asks the owner; what never runs is refused. A call runs only by the one answer that allowed it: when that
is taken back, another that says the same does not save it. This is the last thing the server is asked before the call
runs; after it only the folder and the file are looked at. A command does not run either when its folder leads elsewhere
by then, also after "Allow once". A call that runs this way says so in one line of its result and of the guards' log
(`~/.pi/agent/pi-light-kit/logs/hook-log.jsonl`).

The answered card then says "Allowed in this session" and has "Take back". The whole list is a view of the session: "+"
beside its tabs, then "Approvals". Everybody in the session can see it; its Editors and above can take back
each entry, also what others allowed. That counts for the very next call, and for one that is just about to run. A session
holds at most 100 of them; after that the card offers only "Allow once", until one is taken back. The list looks again
when it opens, when you come back to the page and when an entry ends.

It ends by itself, for good, when the person who gave it may no longer answer such questions there, when the session is
archived or removed, when every call is refused (`waiting-calls.mjs refuse`), and when the kit was off during a plugin
change. It stays through a restart. Two limits: Pi Roam does not say what was archived, so archiving anything in this Pi
ends all of them. And when Pi Roam is stopped, started without the kit, stopped again and started with it, without any
plugin change while it ran, nothing shows that; so follow the steps for a removal below, which end them all.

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

### Approve automatically

The owner can switch all questions off, for one session or for every session: "+" beside the session's tabs, then
"Approvals". It is off at first. While it is on, everything that would ask runs at once, also for subagents:

| Call | Off | On |
| --- | --- | --- |
| Ordinary questions | asks | runs |
| High-risk ones: pushes, merges, releases, deployments, changes to Pi Roam itself, tools nobody reviewed | asks the owner | runs |
| Files with secrets: dotenv files, folders of keys | asks the owner | refused |
| A web search whose question seems to hold a secret | refused | refused |
| An upload of a file named like one with secrets (dotenv files, keys) in the browser plugin `rolandkakonyi.browser` | refused | refused |
| What the guards and rules refuse | refused | refused |

The result of such a call says that nobody was asked, and what would have asked. **No card then stops a mistaken push, a
deployment or a change of who has access, only the agent's instructions do.** A page or an issue an agent reads can lead it
to such a call, and code of a plugin that it installs can work around the guards. This is how the Pi CLI works with
`--auto-approve`.

- It counts only while nobody but this Pi's owner can send messages in the session. Once somebody else is a Participant there
  or more, the next call asks again. Viewers change nothing.
- Only an owner can switch it, on the page. No tool of an agent can.
- Off counts from the next call on. A question that waits already still needs its answer, also after switching it on.
- When the server does not say whether it is on, the call asks. While every call is refused, it changes nothing.

### The owner's own words

A high-risk question is left out for one call when the owner typed exactly that call. This holds for pushing, merging,
releases, publishing, deploying and reading a dotenv file. Whenever one of these is not certain, the card asks:

- The message is nothing but the request: `push main`, `push feat/login to origin`, `squash and merge PR 12`, or the
  command itself. "Commit and push main" asks, because the commit may fail, and so does any option the words do not name, also `-u`. A push that names
  no remote means `origin`, and a merge that names no way means a plain merge.
- The message started the agent's turn, the agent routed it as work, and nothing else came in since, whoever it is from.
  So send it when the agent is idle. Later turns, a report of a subagent and a Stop end it.
- The main agent makes the call itself, in the folder the session worked in when the message came. Subagents always ask.
- Prompt templates were known to be off for the session's agents for a minute without a break when Pi Roam accepted the
  message. A filled-in template reads like typed words, so nobody can tell later. Nothing is known before the session's
  worker runs. It stops after about five idle minutes, so the first minute of a new or sleeping session asks.
- The workflow is switched on, and nothing in this Pi was archived since the message.

The words count for one call, also when it fails, and its result says that it ran this way. An answer to an agent's
question never replaces the card. What the guards refuse stays refused, and changes to Pi Roam itself ask each time.

Limits: Git's own configuration can send a push elsewhere or add tags (`remote.<name>.push`, `push.followTags`), and a tag
with the branch's name can be meant instead; the kit does not look at that. Code in Pi Roam is trusted: another plugin that
rewrites messages as they are sent would not be noticed.

### Command rules

The rules for `bash`, `read`, `write` and `edit` are in `hosts/roam/guards/rules/command-rules.ts`. They follow the
permission rules of the Pi CLI; `hosts/roam/guards/test/rule-cases.ts` lists what both do, and under "Where Pi Roam
differs" every difference. The strictest answer of the rules and the guard scripts counts.

A command is judged from every folder it may run in: after `false && cd /tmp`, both. A command the kit cannot read for
sure asks the owner, and so does one with too many possible folders or files, or with a variable that makes another
program run (`LD_PRELOAD`, `GIT_SSH_COMMAND`). What never runs is searched for all the same. The guards' own files and
Pi Roam's settings are looked for from the same folders, also behind `env -C`, `make -C` or in a subshell. Where only the
shell knows the folder or the end of a name, and what is known of it leads to the guards, the command does not run.

A variable counts as its value when the command itself sets it once, to a fixed text, and nothing else in the command could
change it: `W=~/code/work; cd $W` is judged like `cd ~/code/work`, and `W=/; rm -rf $W` never runs. When it is set twice,
perhaps (`if`, `&&`, a loop, a function) or in another way (`read`, `eval`, `export`), it stays unknown and the owner is asked.

These do not ask either: the name `pi-roam` as a search word, a package name or an argument of `which`;
`GH_TOKEN=$(gh auth token) gh …` in front of the commands of `gh` that only ask the server, such as `repo view` or `api`, but not
in front of an extension, `gh pr checkout` or `--web` (the Git and the pager that `gh` starts by itself count as `gh`); `ssh -T git@github.com` and the same for GitLab, Bitbucket and Codeberg, with
whatever your own SSH settings add; and reading in a skills folder with the usual programs, `sed` and `awk` only in their plain form.

`pip install` and `uv pip install` are for the owner, unless the command itself names a place in the project:
`.venv/bin/pip install x`, `uv pip install --python .venv/bin/python x`. An environment that is switched on proves
nothing, because it may be anywhere. `uv add` and `uv sync` in the project do not ask. Like `npm`, `uv` may find a project
above the working folder and change its files; the kit does not look for that.

The names a command hands to `xargs` or `parallel` count as part of the command where they stand in its text: in a
here-document, a here-string, or an `echo` or `printf '%s\n'` of plain words before the pipe. How `xargs` puts a name
together with other text is not looked at. Names that only the run knows ask the question of the command they go to, an
ordinary one if it would ask none; a few programs that can only read, such as `cat` and `grep`, get them without one.

### Before an update, a rollback or a removal

While the kit is off, a call that waits can run unchecked as soon as its session wakes, and agents at work go on unchecked.
In tests with Pi Roam 1.12.0, a call that waited in a running session was refused instead. That was observed, not promised.
So before you change the kit, on the machine Pi Roam runs on and as its user (`pi-roam status` names the data folder),
keep this order. Do not run `resume` while `withdraw` runs: it can still withdraw a question that was asked after that.

1. `node hosts/roam/approvals/waiting-calls.mjs refuse <data folder>`: from now on every call of every agent is refused,
   also one that is allowed afterwards. This stays until step 8, through restarts and new versions. The last look at this
   comes right before a call runs; one that passed it counts as started, and step 2 is what ends it.
2. Stop the agents at work, and their subagents one by one: stopping the main one does not stop them.
3. `node hosts/roam/approvals/waiting-calls.mjs withdraw <data folder>`: finds the waiting calls of all sessions, starts
   sleeping sessions, withdraws the questions and looks again. Go on only after "CHECKED" and exit code 0. Otherwise it
   says what is left. A call in an archived session cannot be ended there: restore the session, run this again, and
   archive it again. When somebody runs `resume` meanwhile, it stops: questions asked since then are for people.
4. Restart Pi Roam, with calls still refused. A call that was just being checked is checked again then, and refused.
5. `node hosts/roam/approvals/waiting-calls.mjs list <data folder>`: only looks. Again, go on only after "CHECKED".
6. Update, roll back or remove the kit. To remove it, first take it out of the device policy, and then delete its folder:
   Pi Roam does not start while the policy names a folder that is missing.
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

Give agents the kit's skills with a link: `ln -s /opt/pi-light-kit/skills ~/.config/pi/skills/kit`. A script in there then
runs without a question about its place, by the link or by its real path, because an agent cannot have changed it. This
holds only for the word that names the script to run, for example `node ~/.config/pi/skills/kit/worktree/scripts/worktree.cjs info`,
or `cd` into the skill's folder and `node scripts/worktree.cjs info`. All else in the command is checked as always, and so
are the kit's files outside `skills`. When the kit belongs to you and not to root, each of its scripts asks, like any other
script outside the working folder. Options and programs in front of the script end this too, such as `node -r` or `env`; `timeout`, `--no-warnings` and a
few others that run nothing do not.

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

## The workflow in Pi Roam

Agents get the same workflow as in the Pi CLI (`core/routing`), as sections of their prompt: the tool map and rules, the
day and the paths for plans and reports, the workflow, and the ID of the request they work on. Only that last, short one
changes with a message, so the provider's prompt cache keeps the rest. Subagents get the first two.

The main agent says with `locbt__kit__routing__route` how it understands a request, and learns which skill to read. The
kit checks that it names the newest message a person typed, by its ID and exact text; a subagent's report, a plugin, a
widget or another session cannot be routed. An approved task goes on after a subagent's report. A new message suspends
it, until the agent routes that message and says that it leaves the task running. As in the Pi CLI, whether a request is
a question or work is the agent's judgement, and nothing stops an edit that nobody asked for.

The tool is a switch in Settings, "Workflow". Where it is off, agents get no workflow, and the owner's messages allow no
high-risk call, also one that was routed already.

## Web search in Pi Roam

The search is a plugin of its own, `locbt.web-search` in
[pi-light-roam](https://github.com/locnbk2002/pi-light-roam/tree/main/plugins/web-search). There is how it searches and with
which model. The kit works without it: agents then read that they have no web search, and nothing names the tool.

| Kit | Plugin 0.1.0 or newer | Agents have |
| --- | --- | --- |
| up to 0.15.0 | off or not installed | the kit's own search, `locbt__kit__web_search` |
| up to 0.15.0 | on | the same; the plugin stays quiet |
| 0.16.0 or newer | off or not installed | **no search**, and they are told so |
| 0.16.0 or newer | on | the plugin's search, `locbt__web_search__search` |

**Update pi-light-roam first, and the kit after it.** Then the plugin's search takes over with the new kit, and at no moment
does a main agent have two searches or none. In the other order there is none until pi-light-roam is updated too. To go
back, take the old kit first.

**A subagent from before the update loses the search**, if it was given `locbt__kit`. It reads that it has none and works
on. To search again it needs `locbt__web_search` from the main agent, or the main agent starts a new one. Going back it is
the other way round.

**The gate checks each question.** It looks for what seems to be a secret, and refuses such a question itself. That never
becomes a question to a person, so "Approve automatically" cannot answer it with yes. Then it opens the tool for one run
with exactly the question it checked. When the check does not run, nothing is sent. The plugin's tool can be used only
through this lock, so without the kit nobody can search with it. The lock also gives the plugin the checked question, once,
and the plugin sends no other. So nothing goes out when another plugin changes a question on its way or asks it twice.

Why the check is here:

- **Not in the plugin.** An agent may change the plugin's files after a yes, and with automatic approvals nobody is asked.
  The kit's own files the gate refuses to every agent, whatever was approved.
- **Not a question to a person for each search.** People would stop reading it, and automatic approvals would answer it.

What this does not protect:

- **The plugin's code.** Code of a plugin runs in Pi Roam, reads the session and reaches the network without any tool call.
  A changed `locbt.web-search`, or any other plugin, could send anything, also by pretending that its question was the
  checked one. The only thing in the way is the owner's question before plugin code changes or runs, and **with automatic
  approvals nobody is asked**.
- **The kit's files from a script.** The gate refuses calls that name them, but does not see what a script does. Only a kit
  that belongs to root is safe from that.
- **What does not look like a secret.** Private text without the form of a key, a token or a password passes.

## Web search on the command line

`node scripts/web-search/web-search.mjs "a question"` searches with the Codex command and your ChatGPT sign-in. Run
`codex login` once before. In Pi Roam a person is asked when an agent starts it with `bash`, and for `vet-codex.mjs` only
the owner. Like every rule of the kit that reads a command's text, this catches the direct ways: not a copy of the script,
another name for it, or a script around it.

Codex loads your own `~/.codex/AGENTS.md` at every start. The script hides it to save tokens. Where it cannot, for example
because the file is a link, Codex sends it to your OpenAI account as in normal use, and the answer has a warning.

A new version of Codex is not used before somebody checked it, because an option that keeps it from acting could have lost
its effect. Run `node scripts/web-search/vet-codex.mjs`. It needs no sign-in and no network. When the version passes, it
prints the line to add to `scripts/web-search/vetted-codex-versions.json`.

## Tests

`pnpm run typecheck` and `pnpm test`. The tests run in `scripts/test-sandbox.sh`, where they cannot change a file of this
machine, have an empty home folder and no network. No test starts a Pi Roam server: the plugin is checked in a running one
([AGENTS.md](AGENTS.md)). What the sandbox does not do:

- It protects files, not secrets: a test can read everything you can read, your home folder too.
- Programs on this machine that listen on a socket file outside `/run` and `/tmp` can still be reached, for example one in
  your home folder.
- It takes only a few harmless variables of your shell along, such as `PATH` and the language.

It needs Linux with bubblewrap. **On macOS** `pnpm test` runs nothing. Run `pnpm run typecheck` and `pnpm run test:rules`
there; the second judges commands and files but never runs one. Run the full tests on Linux, for example in a virtual
machine.
