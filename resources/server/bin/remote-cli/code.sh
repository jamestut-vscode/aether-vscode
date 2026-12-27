#!/bin/sh

# Resolve script's path so that we can resolve script's root dir
case $0 in
    # if $0 has a slash (rel/abs path), use as-is
    */*) SCRIPT=$0 ;;
    # if invoked by name only (e.g. from $PATH), resolve the lookup path
    *) SCRIPT=$(command -v -- "$0") || exit 1 ;;
esac

ROOT=$(cd "$(dirname "$SCRIPT")/../.." && pwd) || exit 1

APP_NAME="@@APPNAME@@"
VERSION="@@VERSION@@"
IPCVERSION="@@IPCVERSION@@"
COMMIT="@@COMMIT@@"
EXEC_NAME="@@APPNAME@@"
CLI_SCRIPT="$ROOT/out/server-cli.js"
exec "$ROOT/node" "$CLI_SCRIPT" "$APP_NAME" "$VERSION" "$IPCVERSION" "$COMMIT" "$EXEC_NAME" "$@"
