#!/usr/bin/env bash
# Real ROS 2 messaging test with a synthetic action server, not DDS-security proof.
# Run only against a synthetic endpoint in a dedicated simulation-only environment.
set -euo pipefail
cd "$(dirname "$0")/.."
export ROS_DOMAIN_ID=77 ROS_LOCALHOST_ONLY=1 RMW_IMPLEMENTATION=rmw_fastrtps_cpp
unset ROS_SECURITY_ENABLE ROS_SECURITY_STRATEGY ROS_SECURITY_KEYSTORE ROS_SECURITY_ENCLAVE_OVERRIDE
umask 077
lab="$(mktemp -d)"
pid=""
cleanup() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  rm -rf -- "$lab"
}
trap cleanup EXIT
python3 ros_security/controller.py "$lab/goals.jsonl" >"$lab/controller.log" 2>&1 &
pid=$!
for i in $(seq 1 50); do
  if grep -q CONTROLLER_READY "$lab/controller.log"; then break; fi
  if ! kill -0 "$pid" 2>/dev/null; then cat "$lab/controller.log"; exit 1; fi
  sleep 0.2
done
if ! grep -q CONTROLLER_READY "$lab/controller.log"; then cat "$lab/controller.log"; exit 1; fi
PYTHONPATH="$PWD:${PYTHONPATH:-}" python3 ros_security/verify_gate.py "$lab/audit.jsonl"
python3 - "$lab/goals.jsonl" <<'PY'
import json, sys
from pathlib import Path
goals = [json.loads(line) for line in Path(sys.argv[1]).read_text().splitlines()]
assert goals == [{"x": 1.0, "y": 0.5}, {"x": 2.0, "y": 1.0}], goals
print("VERIFIED_REAL_ROS_TRANSPORT_GOALS", goals)
print("TRANSPORT_ONLY_NO_DDS_SECURITY")
PY
