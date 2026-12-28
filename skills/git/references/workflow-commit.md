# Commit workflow

1. From the repository root, inspect `git status --short`, `git diff --cached` and
   `git diff`. Identify the authorized paths **and hunks**. If a selected path is
   already partially staged, preserve the existing split. Stage new whole files
   with `git add -- <paths>` or selected hunks with `git add -p -- <paths>` as
   appropriate. An unrelated staged hunk in the same path requires a separate
   selection in an isolated worktree; never reset or restage the user's index to
   manufacture a clean scope.
2. Review `git --literal-pathspecs diff --cached -- <paths>` and scan those
   staged changes using `safety-protocols.md`. Run the project's required checks
   and group commits by coherent behavior. Include both paths of a rename.
3. If the **whole index** is authorized for this commit, `git commit -m "<message>"`
   uses the staged contents and preserves unstaged edits. If other paths are
   already staged, use the installed skill's script from the repository root:

   ```sh
   sh "<git skill dir>/scripts/commit-staged.sh" "<message>" "path one" "path two"
   ```

   The helper commits the selected paths from the index, preserving unrelated
   staged paths and unstaged hunks. It runs normal Git commit hooks. Plain
   `git commit --only -- <paths>` reads worktree contents, including unstaged
   hunks, so it is unsuitable for this operation.
4. Check `git show --stat HEAD`, `git diff --cached` and `git diff`. If a hook
   reformatted files, inspect what was committed and the remaining diffs before
   reporting. Push only when the user requested a push.
