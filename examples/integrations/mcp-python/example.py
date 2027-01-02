"""Call the local MCP refund tool twice without a model or an API key."""

import asyncio
import sys
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def main():
    server = Path(__file__).with_name("server.py")
    params = StdioServerParameters(command=sys.executable, args=[str(server)])
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            for amount in (20, 5000):
                args = {"amount": amount}
                print(f"\nThe client calls refund_customer with {args}")
                answer = await session.call_tool("refund_customer", args)
                print(f"  {answer.content[0].text}")


if __name__ == "__main__":
    asyncio.run(main())
