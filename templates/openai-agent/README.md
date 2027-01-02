# OpenAI Agents SDK starter

Try three tool calls with an OpenAI Agents SDK `Agent` and Enforra. A scripted model chooses the calls, so you need no API key. Both tool handlers return mock text. The demo never opens the requested files or runs a shell command.

## Setup

Copy this folder into your project and open a terminal in the copy. With Python 3.12, create a virtual environment and install the packages:

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
```

On Windows, use `python -m venv .venv` and activate it in PowerShell with `.venv\Scripts\Activate.ps1`.

## Run

```bash
python agent.py
```

Each tool calls `client.run_tool` before its handler can run. The agent receives a result for each call, including the two that Enforra stops.

| Call                         | Decision           | What happens                                              |
| ---------------------------- | ------------------ | --------------------------------------------------------- |
| Read `/workspace/src/app.ts` | `allow`            | The handler returns mock file contents.                   |
| Read `/workspace/.env`       | `block`            | The default rule stops the read.                          |
| Run `npm install express`    | `require_approval` | The command stays pending. The demo has no approval flow. |

The SDK sends no model requests or traces during this demo. Enforra writes the local audit log to `.enforra/audit.jsonl`.

## Test the policy

With Node.js and npm installed, run all four cases, including a path that tries to leave the source folder:

```bash
npx @enforra/cli test --policy policy.yaml --cases policy-cases.yaml
```

## Use a real model

In `agent.py`, remove the entire `model=ScriptedModel(...)` argument from `Agent` and the `ScriptedModel` import. Set `OPENAI_API_KEY` in your environment and run `python agent.py` again. The SDK now sends requests to OpenAI and API charges may apply. The model chooses which tools to call, so the sequence may change.

Keep the mock handlers while you experiment. Tool results can go back to the model. Use sample data and keep credentials out of prompts and tool results.
