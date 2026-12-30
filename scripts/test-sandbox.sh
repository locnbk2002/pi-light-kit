#!/bin/sh
# Runs a command, meant for the tests, where a mistake in a script cannot touch this machine: every file is
# read-only, the home folder too. Writable are only /tmp and the home folder the command gets there; both are empty and
# gone at the end. There is no network but the sandbox's own, and every process ends with the command. Of the variables
# only the harmless ones below come in.
#
# It is against accidents, not against a program that means harm:
# - It can read everything this user can read, the real home folder with its keys too.
# - It can reach programs of this machine that listen on a socket file, except in /run and /tmp: read-only does not stop
#   that.
#
#   scripts/test-sandbox.sh <command> [arguments]
#
# Needs Linux and bubblewrap (bwrap). Without it nothing runs: a test that expects this protection must not start without it.
set -eu
[ $# -gt 0 ] || { echo "usage: $0 <command> [arguments]" >&2; exit 2; }
command -v bwrap >/dev/null || { echo "$0: needs bwrap (bubblewrap); nothing was run" >&2; exit 127; }

home=/tmp/home
count=$#
# Each folder of the root is added by itself, so that the root and /tmp belong to this user: in a sandbox root's own files
# belong to nobody, and Pi Roam refuses a folder below such a one.
for path in /*; do
  case $path in
    /dev | /proc | /tmp | /run) ;;
    *) if [ -L "$path" ]; then set -- "$@" --symlink "$(readlink "$path")" "$path"
       elif [ -e "$path" ]; then set -- "$@" --ro-bind "$path" "$path"; fi ;;
  esac
done
for name in PATH LANG LC_ALL TZ TERM CI NO_COLOR FORCE_COLOR; do
  if value=$(printenv "$name"); then set -- "$@" --setenv "$name" "$value"; fi
done
set -- "$@" --
while [ "$count" -gt 0 ]; do first=$1; shift; set -- "$@" "$first"; count=$((count - 1)); done
exec bwrap \
  --dev /dev --proc /proc \
  --tmpfs /tmp --dir "$home" --tmpfs /run --tmpfs /dev/shm \
  --unshare-user --unshare-pid --unshare-ipc --unshare-net --new-session --die-with-parent \
  --clearenv --setenv HOME "$home" --setenv TMPDIR /tmp --setenv TEST_SANDBOX 1 \
  --chdir "$PWD" "$@"
