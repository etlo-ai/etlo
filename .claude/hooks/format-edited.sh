#!/bin/bash
# Formats each file Claude edits as it is written, so the format step of `bun run check` has nothing to find.
# oxlint --fix runs between two passes of oxfmt: oxfmt can split a braceless `if` over two lines, which the
# `curly` rule then rejects, and the fix adds the braces the second pass lays out. Files the repo leaves
# unformatted (Markdown, generated connector.json) are skipped by oxfmt's own ignore patterns.
file=$(jq -r '.tool_input.file_path // empty')
case "$file" in
  *.ts | *.tsx | *.mts | *.cts | *.js | *.jsx | *.mjs | *.cjs) lint=true ;;
  *.json | *.jsonc | *.css) lint=false ;;
  *) exit 0 ;;
esac
[ -f "$file" ] || exit 0

# The checkout the file is in, a worktree or the main one, has its own node_modules once installed.
root=$(git -C "$(dirname "$file")" rev-parse --show-toplevel 2>/dev/null) || exit 0
bin="$root/node_modules/.bin"
[ -x "$bin/oxfmt" ] || exit 0

cd "$root" || exit 0
"$bin/oxfmt" "$file" >/dev/null 2>&1
if [ "$lint" = true ]; then
  "$bin/oxlint" --fix "$file" >/dev/null 2>&1
  "$bin/oxfmt" "$file" >/dev/null 2>&1
fi
exit 0
