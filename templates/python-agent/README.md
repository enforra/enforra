# Enforra Python Agent Starter Template

This template demonstrates how to protect generic tool execution in a Python application.

## Setup

Create a virtual environment and install dependencies:

You need Python 3.10 or newer.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

On Windows, in PowerShell: `python -m venv .venv`, then `.venv\Scripts\Activate.ps1`.

This installs the public `enforra` package from PyPI.

## Run

Run the agent script:

```bash
python agent.py
```

You should see:

- Small Refund ($25) executes successfully.
- Medium Refund ($150) does not run. The decision is `require_approval`.
- Large Refund ($800) does not run. The decision is `block`.

`run_tool` raises nothing in these two cases. Your code has to look at `result.executed`.

The events are written to `.enforra/audit.jsonl`.

## Policy Testing

Test the policy rules using the Enforra CLI tool (available via npm/npx):

```bash
npx @enforra/cli test --policy policy.yaml --cases policy-cases.yaml
```
