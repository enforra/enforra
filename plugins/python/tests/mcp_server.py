"""A small real MCP server for the tests."""

try:
    from mcp.server.fastmcp import FastMCP as Server  # mcp 1.x
except ImportError:
    from mcp.server.mcpserver import MCPServer as Server  # mcp 2.x

server = Server("numbers")


@server.tool()
def add(a: int, b: int) -> int:
    """Add two numbers."""
    return a + b


@server.tool()
def forget(what: str) -> str:
    """Delete a record."""
    return f"forgot {what}"


if __name__ == "__main__":
    server.run()
