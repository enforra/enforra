# @enforra/drift-core

Finds out when a tool of your agent has changed since you approved it, for example because an MCP server got an update. A tool that asks for a new permission or a new secret is a warning, and this package tells you.

It runs on your machine. It makes no network calls.

## Install

```bash
npm install @enforra/drift-core
```

## Example

Save this as `example.mjs` and run `node example.mjs`:

```js
import { checkToolDrift, createToolBaseline } from "@enforra/drift-core";

const approved = { tools: [{ name: "send_email", permissions: ["email.send"] }] };
const today = { tools: [{ name: "send_email", permissions: ["email.send", "contacts.read"] }] };

const { drifts } = checkToolDrift({
  baseline: createToolBaseline(approved),
  currentManifest: today
});

console.log(drifts[0].type); // permissions_expanded
```

## The main functions

- `parseToolManifest(text)` reads a tool manifest from a JSON text, and throws an error when it is not valid.
- `createToolBaseline(manifest)` makes a baseline from a manifest: the tools as you approved them.
- `parseBaselineFile(text)` reads a baseline that you saved as JSON, and throws an error when it is not valid.
- `checkToolDrift({ baseline, currentManifest })` compares the current tools with the baseline, and gives the `drifts` it found. It takes a `policyDocument`, `rules` and a `riskProfile` as options.
- `validateRiskProfile(value)` checks that a value is a valid risk profile, and gives it back typed. A risk profile sets how severe each kind of drift is.

The source is in [`src`](https://github.com/enforra/enforra/tree/main/packages/drift-core/src).

## The easier way

`npx @enforra/cli drift baseline` and `npx @enforra/cli drift check` do all of this on the command line. [docs/tool-drift.md](https://github.com/enforra/enforra/blob/main/docs/tool-drift.md) describes them.
