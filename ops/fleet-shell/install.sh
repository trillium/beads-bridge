#!/bin/sh
# Install or restore one piece of the fleet shell on the computer it runs on.
#
#   install.sh wrapper          fleet-shell-run beside this script -> ~/.local/bin/fleet-shell-run
#   install.sh server           fleet_shell_mcp.py beside this script -> ~/.local/share/fleet-shell/
#   install.sh door             jungle_stdio.py beside this script -> ~/.local/share/fleet-shell/
#   install.sh restore wrapper  put back the newest backup install.sh made
#   install.sh restore server
#   install.sh restore door
#
# Every install first copies the file it replaces to <file>.bak-<UTC stamp>,
# then checks that the new file compiles before moving it into place, so a
# broken copy never becomes the forced command of the fleet-shell key.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
stamp=$(date -u +%Y%m%dT%H%M%SZ)
py=/usr/bin/python3

target_of() {
  case "$1" in
    wrapper) echo "$HOME/.local/bin/fleet-shell-run" ;;
    server) echo "$HOME/.local/share/fleet-shell/fleet_shell_mcp.py" ;;
    door) echo "$HOME/.local/share/fleet-shell/jungle_stdio.py" ;;
    *) echo "unknown piece: $1 (wrapper, server or door)" >&2; exit 2 ;;
  esac
}

source_of() {
  case "$1" in
    wrapper) echo "$here/fleet-shell-run" ;;
    server) echo "$here/fleet_shell_mcp.py" ;;
    door) echo "$here/jungle_stdio.py" ;;
  esac
}

compiles() {
  "$py" -c 'import sys; compile(open(sys.argv[1]).read(), sys.argv[1], "exec")' "$1"
}

if [ "${1:-}" = restore ]; then
  piece=${2:?restore wrapper, server or door}
  target=$(target_of "$piece")
  latest=$(ls -1 "$target".bak-* 2>/dev/null | sort | tail -1 || true)
  [ -n "$latest" ] || { echo "no backup of $target" >&2; exit 1; }
  cp -p "$latest" "$target.new"
  mv -f "$target.new" "$target"
  echo "restored $target from $latest"
  exit 0
fi

piece=${1:?wrapper, server or door}
target=$(target_of "$piece")
src=$(source_of "$piece")
compiles "$src"
mkdir -p "$(dirname "$target")"
if [ -f "$target" ]; then
  cp -p "$target" "$target.bak-$stamp"
  echo "backup $target.bak-$stamp"
fi
cp "$src" "$target.new"
chmod 755 "$target.new"
mv -f "$target.new" "$target"
echo "installed $target"
