# Apply lanes

Steps for each lane once a proposal is accepted (`--apply`, or the user's yes under
`--ask`) and passed the proposal gate. Run a lane's checks before reporting it applied.

## Source lane (pi-light-kit skill)

The installed copy under the Pi agent directory is replaced on every package update,
and Pi loads it for every session on this machine. Never edit it. The change goes to
the source checkout, on a branch, so it is reviewed and can be reverted with git.

1. **Locate the source checkout.** Use `$PI_LIGHT_KIT_REPO` when it is set. Otherwise
   ask the user for the path with the `ask_user capability` and suggest exporting
   `PI_LIGHT_KIT_REPO` in their shell profile. Accept a path only when it is a git work
   tree whose `package.json` is named `pi-light-kit` and it is not inside the Pi agent
   directory. When no checkout is available, the proposal stays proposal only.
2. **Isolate the change** in a new worktree on a new branch from the checkout's
   default branch: `git -C <repo> worktree add <dir> -b dogfood/<slug>`. Never edit
   the checkout's current working tree and never switch its branch; another session
   or the user may be working in it.
3. **Edit** `skills/<skill>/` in the worktree. Keep the change to the accepted hunk
   and bump `metadata.version` (patch for a fix, minor for new behavior).
4. **Validate** in the worktree, and include the output in the report:
   - `python3 extensions/kit-runtime/scripts/validate-skill-crossrefs.py skills --mentions skills agents rules extensions --allow-file scripts/agentkit-name-map.json`
   - the package tests (`pnpm test`) when a script or anything under `extensions/`
     changed. When dependencies are not installed in the worktree, report the tests as
     `not run` with that reason.
5. **Commit locally** on the branch with a conventional message that describes the
   behavior, for example `fix(ak-plan): state the default report path`. Nothing from
   the session goes into the diff or the message: no excerpt, path, session id or
   event id.
6. **Stop.** Report the worktree path, the branch and the commit. Pushing, opening a
   pull request, merging and releasing are the user's own steps, and the installed
   copy changes only when the user updates the package.

## In-place lane (user or project authored skill)

1. Copy the files the change touches to a scratch folder outside the skill, and name
   that folder in the report so the change can be undone.
2. Apply the hunk and bump `metadata.version` when the skill has one.
3. Check that every file the skill text refers to exists, and that the frontmatter
   still parses (`name` and `description` present).
4. When the skill is inside a git work tree, leave the change uncommitted unless the
   user asked for a commit.

## Proposal-only lane (another package or third-party skill)

Do not edit the installed files. Give the hunk in the report and, when the user wants
it, offer an upstream issue or a user-owned copy under a different name.
