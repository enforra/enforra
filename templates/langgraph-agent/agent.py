from typing import Annotated
from typing_extensions import TypedDict
from langchain_core.messages import AIMessage
from langchain_core.tools import tool
from langgraph.graph import StateGraph, START, END
from langgraph.graph.message import add_messages
from langgraph.prebuilt import ToolNode
from enforra import EnforraClient

# 1. Initialize Enforra client loaded with local policy
client = EnforraClient(
    policy_path="./policy.yaml",
    agent="langgraph-agent"
)

def answer(call) -> dict:
    """What the agent reads: what the tool has returned, or why it did not run."""
    if call.ok:
        return call.result
    if call.executed:
        return {"error": f"The tool ran into an error. Do not repeat it: {call.error}"}
    return {"stopped": call.decision, "reason": call.reason}

# 2. Define tools using LangChain @tool decorator, guarded by Enforra
@tool
def read_file(path: str) -> dict:
    """Read a file from the filesystem.

    Args:
        path: Path to the file to read.
    """
    result = client.run_tool(
        tool_name="filesystem.read",
        args={"path": path},
        handler=lambda: {"content": f"[Mock file content for {path}]"}
    )
    return answer(result)

@tool
def run_command(command: str) -> dict:
    """Run a terminal command.

    Args:
        command: Command to execute.
    """
    result = client.run_tool(
        tool_name="terminal.run",
        args={"command": command},
        handler=lambda: {"exit_code": 0, "stdout": "success"}
    )
    return answer(result)

# 3. Define the LangGraph State
class State(TypedDict):
    messages: Annotated[list, add_messages]

# 4. Set up tools and build the StateGraph
tools = [read_file, run_command]
tool_node = ToolNode(tools)

workflow = StateGraph(State)
workflow.add_node("tools", tool_node)
workflow.add_edge(START, "tools")
workflow.add_edge("tools", END)
graph = workflow.compile()

def show_tool_call(name: str, args: dict) -> None:
    """A blocked call is an answer, and not an error."""
    tool_call = {"name": name, "args": args, "id": "call_01", "type": "tool_call"}
    response = graph.invoke({"messages": [AIMessage(content="", tool_calls=[tool_call])]})
    print("Response:", response["messages"][-1].content)

def main():
    print("--- Scenario 1: Allowed Filesystem Read (safe path) ---")
    show_tool_call("read_file", {"path": "/workspace/src/app.ts"})

    print("\n--- Scenario 2: Blocked Filesystem Read (.env file) ---")
    show_tool_call("read_file", {"path": "/workspace/.env"})

    print("\n--- Scenario 3: Terminal command requiring approval ---")
    show_tool_call("run_command", {"command": "npm install express"})

if __name__ == "__main__":
    main()
