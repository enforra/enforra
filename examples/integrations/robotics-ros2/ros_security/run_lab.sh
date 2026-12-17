#!/usr/bin/env bash
# Run only on an isolated simulation-only machine/VM, with ROS 2 Jazzy and SROS2 sourced.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$#" -gt 1 || ( "$#" -eq 1 && "$1" != "--warehouse" ) ]]; then
  echo "Usage: bash ros_security/run_lab.sh [--warehouse]" >&2
  exit 2
fi
export ROS_DOMAIN_ID=77 ROS_LOCALHOST_ONLY=1 RMW_IMPLEMENTATION="${RMW_IMPLEMENTATION:-rmw_fastrtps_cpp}"
export ROS_SECURITY_ENABLE=true ROS_SECURITY_STRATEGY=Enforce
umask 077
lab="$(mktemp -d)"
pid=""
cleanup() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  rm -rf -- "$lab"
}
trap cleanup EXIT
ros2 security create_keystore "$lab/admin"
for role in controller gateway limited; do
  ros2 security create_enclave "$lab/admin" "/enforra/$role"
  ros2 security create_permission "$lab/admin" "/enforra/$role" ros_security/policy.xml
  mkdir -p "$lab/$role/enclaves/enforra"
  cp -Lr "$lab/admin/enclaves/enforra/$role" "$lab/$role/enclaves/enforra/"
done
# Never distribute the administrator keystore/CA private key to a role process.
# In this single-user test the trusted runner owns everything; production needs an
# actual OS credential separation boundary in addition to DDS permissions.
env ROS_SECURITY_KEYSTORE="$lab/controller" ROS_SECURITY_ENCLAVE_OVERRIDE=/enforra/controller \
  python3 ros_security/controller.py "$lab/goals.jsonl" >"$lab/controller.log" 2>&1 &
pid=$!
for i in $(seq 1 50); do
  if grep -q CONTROLLER_READY "$lab/controller.log"; then break; fi
  if ! kill -0 "$pid" 2>/dev/null; then cat "$lab/controller.log"; exit 1; fi
  sleep 0.2
done
if ! grep -q CONTROLLER_READY "$lab/controller.log"; then cat "$lab/controller.log"; exit 1; fi
if [[ "${1:-}" == "--warehouse" ]]; then
  test -s .enforra/visual/node_modules/three/build/three.module.min.js || {
    echo "Install the optional Three.js renderer first (see README)." >&2
    exit 1
  }
  env ROS_SECURITY_KEYSTORE="$lab/limited" ROS_SECURITY_ENCLAVE_OVERRIDE=/enforra/limited \
    python3 ros_security/probe.py
  echo "Open /warehouse on the printed loopback URL. Ctrl+C ends this temporary lab."
  env ROS_SECURITY_KEYSTORE="$lab/gateway" ROS_SECURITY_ENCLAVE_OVERRIDE=/enforra/gateway \
    python3 dashboard.py --ros-transport --loading 1 0.5 --maintenance 2 1 --audit "$lab/audit.jsonl"
  exit 0
fi
env ROS_SECURITY_KEYSTORE="$lab/gateway" ROS_SECURITY_ENCLAVE_OVERRIDE=/enforra/gateway \
  PYTHONPATH="$PWD:${PYTHONPATH:-}" python3 ros_security/verify_gate.py "$lab/audit.jsonl"
env ROS_SECURITY_KEYSTORE="$lab/limited" ROS_SECURITY_ENCLAVE_OVERRIDE=/enforra/limited \
  python3 ros_security/probe.py
env -u ROS_SECURITY_KEYSTORE -u ROS_SECURITY_ENCLAVE_OVERRIDE \
  ROS_SECURITY_ENABLE=false python3 ros_security/no_credentials_probe.py
python3 - "$lab/goals.jsonl" <<'PY'
import json, sys
from pathlib import Path
goals = [json.loads(line) for line in Path(sys.argv[1]).read_text().splitlines()]
assert goals == [{"x": 1.0, "y": 0.5}, {"x": 2.0, "y": 1.0}], goals
print("VERIFIED_CONTROLLER_GOALS", goals)
PY
