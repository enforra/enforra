#!/usr/bin/env bash
# Optional development setup only. All runtime assets remain local.
set -euo pipefail
cd "$(dirname "$0")"
python3 -c 'import rclpy, nav2_msgs, tf2_ros, lifecycle_msgs; from ament_index_python.packages import get_package_prefix as find; find("nav2_planner"); find("nav2_navfn_planner")'
python3 -m pip install -r requirements-edge.txt ../../../packages/sdk-python
mkdir -p .enforra/model
npm install --prefix .enforra/visual --ignore-scripts --no-fund --no-audit three@0.170.0
repo=https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/resolve/main
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
curl --proto '=https' --proto-redir '=https' -fLsS "$repo/onnx/model_quint8_avx2.onnx" -o "$tmp/model.onnx"
curl --proto '=https' --proto-redir '=https' -fLsS "$repo/tokenizer.json" -o "$tmp/tokenizer.json"
python3 - "$tmp" <<'PY'
from hashlib import sha256
from pathlib import Path
import sys
from intent import HASHES
for name, digest in HASHES.items():
    if sha256((Path(sys.argv[1])/name).read_bytes()).hexdigest()!=digest:
        raise SystemExit(f"Unexpected upstream file: {name}. Review before updating its pin.")
PY
cp "$tmp/model.onnx" "$tmp/tokenizer.json" .enforra/model/
