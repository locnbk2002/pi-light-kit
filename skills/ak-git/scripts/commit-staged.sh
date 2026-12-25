#!/bin/sh
# Commit selected paths exactly as staged, keeping the real index intact.
set -eu

if [ "$#" -lt 2 ]; then
  echo 'Usage: sh commit-staged.sh <message> <staged-path> [staged-path ...]' >&2
  exit 2
fi
message=$1
shift

if [ -n "$(git rev-parse --show-prefix)" ]; then
  echo 'Run from the repository root with root-relative paths.' >&2
  exit 2
fi
for state in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-apply rebase-merge sequencer; do
  if [ -e "$(git rev-parse --git-path "$state")" ]; then
    echo 'A Git operation is in progress. Finish it using its existing staged changes.' >&2
    exit 1
  fi
done

# Use Git's index lock so a second invocation or git add/commit cannot race the
# selection and its hook updates. A pre-existing lock always belongs to someone else.
index=$(git rev-parse --git-path index)
case "$index" in /*) ;; *) index="$PWD/$index" ;; esac
if [ ! -f "$index" ]; then
  echo 'Stage the selected changes before committing.' >&2
  exit 1
fi
temp_dir=$(mktemp -d)
lock="$index.lock"
if ! (set -C; : > "$lock") 2>/dev/null; then
  rmdir "$temp_dir"
  echo 'The Git index is busy. Retry after its owner finishes.' >&2
  exit 1
fi
cleanup() {
  if [ -n "$lock" ]; then rm -f "$lock" "$lock.lock"; fi
  rm -f "$temp_dir/index" "$temp_dir/index.lock" "$temp_dir/changed" "$temp_dir/staged" "$temp_dir/kept"
  rmdir "$temp_dir"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

cp -p "$index" "$lock"
staged_tree=$(GIT_INDEX_FILE="$lock" git write-tree)
base=$(git rev-parse --verify -q HEAD) || base=''
export GIT_INDEX_FILE="$temp_dir/index"
if [ -n "$base" ]; then
  git read-tree "$base"
else
  git read-tree --empty
fi
git --literal-pathspecs restore --source="$staged_tree" --staged -- "$@"
expected_tree=$(git write-tree)
current=$(git rev-parse --verify -q HEAD) || current=''
if [ "$current" != "$base" ]; then
  echo 'HEAD changed during preparation. Review the staged diff again.' >&2
  exit 1
fi
git commit -m "$message"

# A hook can change selected blobs or add other files to the commit. Reflect every
# path it changed in the real index, or the next commit would silently revert it.
# An unselected entry the user staged keeps the user's version, also when the hook
# swapped a file and a directory around it.
committed_tree=$(git rev-parse 'HEAD^{tree}')
if [ "$committed_tree" != "$expected_tree" ]; then
  [ -n "$base" ] || base=$(git hash-object -t tree /dev/null)
  git diff --name-only --no-renames --ignore-submodules=none -z "$base" "$staged_tree" >"$temp_dir/staged"
  git diff --name-only --no-renames --ignore-submodules=none -z "$expected_tree" "$committed_tree" >"$temp_dir/changed"
  # Shared by the inner shells: the file entry at an exact path (never a
  # directory), and whether the user staged that path without selecting it.
  entries='
    entry() {
      found=$(git --literal-pathspecs ls-tree --full-tree "$1" -- "$2")
      case $found in "040000 "*) found= ;; esac
      printf %s "$found"
    }
    user_staged() {
      now=$(entry "$staged" "$1")
      [ "$(entry "$base" "$1")" != "$now" ] && [ "$(entry "$expected" "$1")" != "$now" ]
    }
  '
  export base staged="$staged_tree" expected="$expected_tree" committed="$committed_tree"
  # Files the user staged that still hold content to lose.
  # shellcheck disable=SC2016 # expanded by the inner shell
  xargs -0 sh -c "$entries"'
    for path; do
      if user_staged "$path" && [ -n "$(entry "$staged" "$path")" ]; then
        printf "%s\0" "$path"
      fi
    done
  ' sh <"$temp_dir/staged" >"$temp_dir/kept"
  # shellcheck disable=SC2016 # expanded by the inner shell
  GIT_INDEX_FILE="$lock" kept="$temp_dir/kept" xargs -0 sh -c "$entries"'
    for path; do
      if user_staged "$path"; then
        [ "$(entry "$staged" "$path")" = "$(entry "$committed" "$path")" ] ||
          printf "Warning: a hook committed its own version of %s; your staged version is still staged.\n" "$path" >&2
      elif xargs -0 sh -c '\''
        path=$1
        shift
        for other; do
          case $other in "$path"/*) exit 255 ;; esac
          case $path in "$other"/*) exit 255 ;; esac
        done
      '\'' sh "$path" <"$kept" 2>/dev/null; then
        git --literal-pathspecs reset -q "$committed" -- "$path" || exit 1
      else
        printf "Warning: a hook committed %s; it conflicts with a path you staged, so your staged version is kept.\n" "$path" >&2
      fi
    done
  ' sh <"$temp_dir/changed"
  trap '' HUP INT TERM
  mv -f "$lock" "$index"
  lock=''
  trap 'exit 1' HUP INT TERM
fi
