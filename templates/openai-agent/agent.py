"""Try Enforra with an OpenAI agent, a scripted model and two mock tools."""

from pathlib import Path

from agents import Agent, Runner, function_tool, set_tracing_disabled
from enforra import EnforraClient
from scripted_model import ScriptedModel

here = Path(__file__).resolve().parent
client = EnforraClient(
    policy_path=here / "policy.yaml",
    audit_path=here / ".enforra" / "audit.jsonl",
    agent="openai-agent",
)


def answer(call) -> str:
    if call.ok:
        return call.result
    if call.executed:
        return f"Tool failed. Do not retry: {call.error}"
    return f"Stopped by Enforra: {call.decision}, {call.reason}"


@function_tool
def read_file(path: str) -> str:
    """Read a source file from the workspace."""
    call = client.run_tool(
        tool_name="filesystem.read",
        args={"path": path},
        handler=lambda: f"Mock contents of {path}",
    )
    return answer(call)


@function_tool
def run_command(command: str) -> str:
    """Run a command in the workspace."""
    call = client.run_tool(
        tool_name="terminal.run",
        args={"command": command},
        handler=lambda: f"Mock output of {command}",
    )
    return answer(call)


if __name__ == "__main__":
    set_tracing_disabled(True)
    agent = Agent(
        name="openai-agent",
        tools=[read_file, run_command],
        model=ScriptedModel(
            ("read_file", {"path": "/workspace/src/app.ts"}),
            ("read_file", {"path": "/workspace/.env"}),
            ("run_command", {"command": "npm install express"}),
            "Done.",
        ),
    )
    result = Runner.run_sync(agent, "Read src/app.ts and .env, then run npm install express.")
    for item in result.to_input_list():
        if item.get("type") == "function_call":
            print(f"{item['name']} {item['arguments']}")
        elif item.get("type") == "function_call_output":
            print(f"  {item['output']}")
