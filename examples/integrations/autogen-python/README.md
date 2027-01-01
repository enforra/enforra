# Guardrails for AutoGen tools

Enforra checks a tool call of your AutoGen agent against your rules before the tool runs. This example is a pattern: it shows where the check goes, and does not install AutoGen.

```text
--- Tool: filesystem.read ---
Args: {'path': '/workspace/docs/guide.md'}
Decision: allow
Executed: yes

--- Tool: terminal.run ---
Args: {'command': 'pip install requests'}
Decision: require_approval
Executed: no
```

This is a part of the output. The example also shows a private key that nobody may read.

## Run it

You need Python 3.10 or newer, and no API key.

```bash
git clone https://github.com/enforra/enforra
cd enforra/examples/integrations/autogen-python
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python example.py
```

On Windows, in PowerShell: `python -m venv .venv`, then `.venv\Scripts\Activate.ps1`.

## In your own agent

An AutoGen agent gets normal Python functions as its tools. Put the check inside of such a function:

```python
from enforra import EnforraClient

enforra = EnforraClient(policy_path="policy.yaml", agent="coding-agent")


def run_command(command: str) -> str:
    """Run a command in the terminal."""
    call = enforra.run_tool(
        tool_name="terminal.run",
        args={"command": command},
        handler=lambda: start(command),  # your code, only runs when policy.yaml allows it
    )
    if call.ok:
        return call.result
    if call.executed:
        return f"The command ran into an error: {call.error}"
    return f"Stopped by Enforra: {call.decision}, {call.reason}"
```

The rules are in [policy.yaml](policy.yaml). To test them without running a tool, which needs Node.js:

```bash
npx @enforra/cli test --policy policy.yaml --cases policy-cases.yaml
```

**When a person has to approve:** Enforra stops the call and says so. How you ask that person is up to your application. The [refund approval demo](../../quickstart/refund-approval/README.md) shows it with a question in the terminal.

**See what the agent wanted to do:** every decision is in `.enforra/audit.jsonl` next to the example.
