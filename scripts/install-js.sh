#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
  echo "usage: $0 <plugins-directory>" >&2
  exit 2
fi

plugin_name=me.iany.js.ulanziPlugin
repo_root=$(cd "$(dirname "$0")/.." && pwd -P)
source_dir=$repo_root/$plugin_name

node_major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$node_major" -lt 18 ]; then
  echo "The widget bridge requires Node.js 18 or newer." >&2
  exit 1
fi

if ! (cd "$source_dir" && node -e "require('@napi-rs/canvas'); require('ws')") >/dev/null 2>&1; then
  (cd "$source_dir" && npm install --omit=dev --ignore-scripts)
fi

mkdir -p "$1"
plugins_root=$(cd "$1" && pwd -P)
destination=$plugins_root/$plugin_name
if [ "$destination" = "$source_dir" ]; then
  echo "Installation cannot overwrite the source folder" >&2
  exit 1
fi

ps -A -o pid= -o command= | while read -r pid command; do
  case $command in
    *"$destination/bridge/server.cjs"* | *"$destination/plugin/main.js"*)
      kill "$pid" 2>/dev/null || true
      ;;
  esac
done

rm -rf "$destination"
mkdir -p "$destination"
cp -R "$source_dir"/. "$destination"/

echo 'Installed widgets. Restart Ulanzi Studio to launch the plugin and its shared server.'