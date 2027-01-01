# MCP tool guard

Four calls of MCP tools, and one policy that decides about each of them before the tool runs. The tools only pretend, and no server is needed.

```bash
pnpm install
pnpm demo:mcp-guard
```

| The agent calls                      | The policy says    | The tool runs |
| ------------------------------------ | ------------------ | ------------- |
| `mcp.shell.run` in production        | `block`            | no            |
| `mcp.filesystem.write`               | `require_approval` | no            |
| `mcp.filesystem.read` below `/safe/` | `allow`            | yes           |
| `mcp.filesystem.read` elsewhere      | `block`            | no            |

The policy is [`policies/starter/mcp-tools.yaml`](../../../policies/starter/mcp-tools.yaml), and the code is in [`src/index.ts`](src/index.ts). Whether this is production comes from the application (`APP_ENV`), and not from the arguments: the model writes those.

For a real server and a real client, see the [example with the official MCP SDK](../../integrations/mcp-node/README.md).
