#!/usr/bin/env bash
# PostToolUse hook: run Prettier on a .ts file after Edit/Write.
set -euo pipefail

project_dir="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "$0")/../.." && pwd)}"
file="$(jq -r '.tool_input.file_path // .tool_response.filePath // empty')"

case "$file" in
  *.ts) ;;
  *) exit 0 ;;
esac

# Only format files inside this project that still exist.
case "$file" in
  "$project_dir"/*) ;;
  *) exit 0 ;;
esac
[ -f "$file" ] || exit 0

"$project_dir/node_modules/.bin/prettier" --write --log-level warn "$file"
