#!/bin/sh

case "$1" in
    --inspect*) INSPECT="$1"; shift;;
esac

case $0 in
    # if $0 has a slash (rel/abs path), use as-is
    */*) SCRIPT=$0 ;;
    # if invoked by name only (e.g. from $PATH), resolve the lookup path
    *) SCRIPT=$(command -v "$0") || exit 1 ;;
esac

ROOT=$(cd "$(dirname "$SCRIPT")/.." && pwd) || exit 1

exec "$ROOT/node" ${INSPECT:-} "$ROOT/out/server-main.js" "$@"
