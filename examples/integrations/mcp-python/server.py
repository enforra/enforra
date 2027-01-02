"""Check the refund policy before running the mock payment handler."""

from pathlib import Path

from enforra import EnforraClient
from mcp.server.mcpserver import MCPServer

here = Path(__file__).resolve().parent
mcp = MCPServer("Refunds")
enforra = EnforraClient(
    policy_path=here / "policy.yaml",
    audit_path=here / ".enforra" / "audit.jsonl",
    agent="support-agent",
)


@mcp.tool()
@enforra.tool(when_stopped=lambda call: f"Stopped by Enforra: {call.decision}, {call.reason}")
def refund_customer(amount: float) -> str:
    """Refund an amount in dollars to the customer."""
    return f"${amount:,.2f} refunded"


if __name__ == "__main__":
    mcp.run()
