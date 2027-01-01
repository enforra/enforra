"""The part of the OpenAI Agents SDK: its runner calls the tools, and Enforra checks each call first.

A script takes the place of the model, so this needs no API key. Prints the decisions as JSON for index.ts.
"""

import json
import sys
from pathlib import Path

root = Path(__file__).resolve().parents[4]
# The Python SDK of this repository, and the scripted model of the example for this framework.
sys.path[:0] = [str(root / "packages/sdk-python/src"), str(root / "examples/integrations/openai-agents-python")]

from agents import Agent, Runner, function_tool, set_tracing_disabled
from enforra import EnforraClient
from scripted_model import ScriptedModel

policy_path = sys.argv[1] if len(sys.argv) > 1 else root / "policies/starter/cross-framework.yaml"
audit_path = sys.argv[2] if len(sys.argv) > 2 else Path(__file__).resolve().parent / "audit.jsonl"
client = EnforraClient(policy_path=policy_path, audit_path=audit_path, agent="coding-agent")


def checked(tool_name: str, args: dict, returns: dict) -> str:
    """Runs the tool if the policy allows it, and says what happened."""
    call = client.run_tool(tool_name=tool_name, args=args, handler=lambda: returns)
    return json.dumps({"decision": call.decision, "executed": call.executed, "status": call.status, "reason": call.reason})


@function_tool
def read_file(path: str) -> str:
    """Read a file from the filesystem."""
    return checked("filesystem.read", {"path": path}, {"content": "# main application code"})


@function_tool
def run_command(command: str) -> str:
    """Run a terminal command."""
    return checked("terminal.run", {"command": command}, {"exit_code": 0, "stdout": "added 1 package"})


@function_tool
def create_github_issue(title: str, repo: str) -> str:
    """Create a GitHub issue."""
    return checked("github.create_issue", {"title": title, "repo": repo}, {"issue_number": 101})


@function_tool
def refund_customer(amount: float, customer_id: str) -> str:
    """Issue a customer refund."""
    return checked("support.refund", {"amount": amount, "customer_id": customer_id}, {"refund_id": "ref_ok"})


SCENARIOS = [
    ("filesystem.read", "read_file", {"path": "/workspace/src/app.ts"}),
    ("filesystem.read", "read_file", {"path": "/workspace/.env"}),
    ("terminal.run", "run_command", {"command": "npm install express"}),
    ("github.create_issue", "create_github_issue", {"title": "Fix login bug", "repo": "acme/app"}),
    ("support.refund", "refund_customer", {"amount": 25, "customer_id": "cus_123"}),
    ("support.refund", "refund_customer", {"amount": 150, "customer_id": "cus_456"}),
]


def what_happens(function: str, args: dict) -> dict:
    """The model asks for one tool, and the runner of the SDK calls it."""
    agent = Agent(
        name="Coding agent",
        tools=[read_file, run_command, create_github_issue, refund_customer],
        model=ScriptedModel((function, args), "Done."),
    )
    items = Runner.run_sync(agent, "Please go on.").to_input_list()
    [output] = [item["output"] for item in items if item.get("type") == "function_call_output"]
    return json.loads(output)


if __name__ == "__main__":
    set_tracing_disabled(True)  # so that the SDK sends no traces to OpenAI
    print(json.dumps([{"tool": tool, "args": args, **what_happens(function, args)} for tool, function, args in SCENARIOS]))
