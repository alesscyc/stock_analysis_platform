#!/usr/bin/env bash

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." || exit 1

# Keep job control off so setsid can create each process group without forking.
set +m
servers=()
signal_status=0

cleanup() {
    for pid in "${servers[@]}"; do
        kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
    done
    wait "${servers[@]}" 2>/dev/null
}

trap cleanup EXIT
trap 'signal_status=130' INT
trap 'signal_status=143' TERM

echo 'Frontend: http://localhost:5173 | Backend: http://localhost:3001'
echo 'Press Ctrl+C to stop both services.'

for area in backend frontend; do
    setsid npm --prefix "$area" run dev </dev/null &
    servers+=("$!")
done

while (( signal_status == 0 )); do
    for pid in "${servers[@]}"; do
        if ! kill -0 "$pid" 2>/dev/null; then
            wait "$pid"
            status=$?
            echo "Development server exited (code $status). Stopping both services." >&2
            exit "$status"
        fi
    done
    sleep 0.2
done

exit "$signal_status"
