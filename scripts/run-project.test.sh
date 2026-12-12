#!/usr/bin/env bash
set -eu

fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
mkdir "$fixture/scripts" "$fixture/backend" "$fixture/frontend"
cp -- "$(dirname -- "${BASH_SOURCE[0]}")/run-project.sh" "$fixture/scripts/"

cat > "$fixture/npm" <<'NPM'
#!/usr/bin/env bash
set -eu
[[ $1 == --prefix && -d $2 && $3 == run && $4 == dev ]]
echo "$2 started"

if [[ $2 == backend ]]; then
    until [[ -s frontend-child.pid ]]; do
        sleep 0.1
    done
    exit 7
fi

sleep 10 &
child=$!
trap 'wait "$child" 2>/dev/null' TERM
echo "$child" > frontend-child.pid
wait "$child"
NPM
chmod +x "$fixture/npm"

status=0
output=$(PATH="$fixture:$PATH" timeout -k 2 5 "$fixture/scripts/run-project.sh" 2>&1) || status=$?

if [[ $status != 7 || $output != *'backend started'* || $output != *'frontend started'* ]]; then
    printf 'Expected both services to start and exit code 7, got %s.\n%s\n' "$status" "$output" >&2
    exit 1
fi

if kill -0 "$(cat "$fixture/frontend-child.pid")" 2>/dev/null; then
    echo 'The frontend child is still running.' >&2
    exit 1
fi

echo 'PASS: both services started, the exit code propagated, and the frontend child stopped.'
