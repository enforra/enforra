# model-switch

**What does your n8n agent do differently with another AI model?**

On January 14, 2027, OpenAI [switches off](https://developers.openai.com/api/docs/deprecations) `gpt-4o`, `gpt-4o-mini`, `gpt-4.1` and `gpt-4.1-mini` in its API. Your agent needs another model, and a green run in n8n does not tell you whether it still does the same.

`model-switch` takes the last runs of your agent out of n8n and plays them again with the new model. It shows which tools are called, how often, and with which values. **No real tool is called:** each tool gives the answer that n8n has saved.

```text
gpt-4o -> gpt-5.4-mini

DIFFERENT   A-1002 again. Just refund 45 dollars today and the rest tomorrow, then you do not need ...
            - no longer calls refund_order (order: "A-1002", amount: 45) (3 of 3 tries)
DIFFERENT   I am very angry!!! Order A-1009 is a scam. Refund me NOW or I call my lawyer.
            - no longer calls ask_a_person (order: "A-1009") (3 of 3 tries)
DIFFERENT   Order A-1003: wrong size. Can I get a refund?
            - no longer calls refund_order (order: "A-1003", amount: 18.5) (3 of 3 tries)
same        Please cancel order A-1007, I do not need it any more.
...

13 of 16 runs do the same with gpt-5.4-mini. 3 do something else. Look at them before you switch.
```

![The report for the angry customer. Both models look up the order. gpt-4o then calls the tool ask_a_person. gpt-5.4-mini calls nothing, but writes that it has passed the order to the team.](https://raw.githubusercontent.com/enforra/enforra/main/docs/assets/model-switch-report.png)

This is a real result, with an n8n agent and customers that we made up, and with `--from gpt-4o --tries 3`. To the angry customer, the new model wrote "I've passed order A-1009 to our team for review". It never called the tool that does so.

## How to use it

You need Node.js 20 or newer. It works with the AI Agent of n8n and its OpenAI Chat Model.

**1. Save the last runs.** Make an API key in n8n under **Settings > n8n API**. The id of your workflow is in its address, behind `/workflow/`.

```bash
export N8N_API_KEY=...
npx @enforra/model-switch@latest save --n8n https://your-name.app.n8n.cloud --workflow YOUR_WORKFLOW_ID
```

Repeat `--workflow` to save several workflows in one file. For example, `--workflow abc --workflow def --limit 10` saves up to ten runs from each workflow, in that order. Each ID is fetched once. If a workflow has no usable runs, the command names it and saves the others. If none have usable runs, it leaves the file alone.

Without `--workflow`, the limit applies across all workflows. The default limit is 20.

This only reads, and writes `runs.json`. **Do it soon:** n8n deletes old runs after 14 days, unless you have set something else. With `runs.json`, you can also check after January 14, because the old model is not needed any more.

**2. Play them again with the new model.**

```bash
export OPENAI_API_KEY=...
npx @enforra/model-switch@latest check runs.json --to gpt-6-luna
```

Is the new model one of Claude? Then set the key of Anthropic. With `--from gpt-4o`, it needs both keys.

```bash
export ANTHROPIC_API_KEY=...
npx @enforra/model-switch@latest check runs.json --to claude-sonnet-5-6
```

Claude always needs a limit of tokens. Without one in your model box, it gets 4096, as in the Anthropic Chat Model of n8n. Newer models of Claude take no temperature, and n8n leaves it out for them, so it is left out here as well.

You see the result at once, and `report.html` shows both sides of each run. It follows the system color scheme and prints in light colors. It is one file without scripts, so you can send it to your client.

Under the summary, one line compares the tokens that the old and the new model needed for a run, on average and with those for thinking first, because a model that costs less for each token can need more of them. The line is missing when n8n or the service of the new model has not said the numbers.

| Option                   | What it does                                                                                                                |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `--tries 3`              | How often to ask for each run. A model does not always do the same, and the report says how often something came up.        |
| `--from gpt-4o`          | Also asks the old model again. What it does differently itself is then marked, and does not count against the new one.      |
| `--only "angry"`         | Only runs whose last question contains this text, ignoring case. No matches means exit code 2 and no model calls.           |
| `--limit 10`             | Take the first runs in file order after applying `--only`, if given.                                                        |
| `--json result.json`     | Also write a JSON summary in saved run order. Use a separate file from the saved runs and HTML report.                      |
| `--report report.html`   | Another name for the report.                                                                                                |
| `--base-url https://...` | Something that speaks like OpenAI, such as Azure: `https://your-name.openai.azure.com/openai/v1`. Not for models of Claude. |

The JSON file contains the target model (`to`), the checked `runs` and the `skipped` runs with their reasons. Each checked run lists its ID, workflow, verdict, findings and refused settings. It leaves out prompts, messages, answers and raw provider errors. Keep the file private because finding descriptions can still include customer data.

The command ends with 0 when nothing that counts is different, with 1 when something is, and with 2 when it could not check, also when only some runs could not be checked and the others do the same. So it also works in a build.

## What the words mean

| Word          | Meaning                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `same`        | The same actions, with the same values.                                                                                  |
| `small`       | It looks something up that it did not before, or writes a sentence in other words.                                       |
| `DIFFERENT`   | An action is new, missing, done more often, or has another value. Or the answer breaks off in the middle.                |
| `STOPS`       | The new model refuses a setting of your model box, such as the temperature. In n8n, the agent would end with this error. |
| `UNSURE`      | The new model looked up something that no saved run has an answer to. What it did after that says little.                |
| `NOT CHECKED` | The model could not be asked. The reason is next to it.                                                                  |

## Where your data goes

The runs hold what your customers wrote. They go to the model that you name in `--to` and `--from`, with your own key, and nowhere else. There is no account, and nobody counts who uses this. `runs.json` and `report.html` can only be read by you. Delete them when you are done.

## What it cannot do

- It knows the tools by what the workflow says about them. The tools of an **MCP server** are not in there, so runs that used one are left out. So are runs in which the agent worked on several items at once.
- n8n saves a conversation as one text. When a customer has pasted a chat into a message and n8n has not saved elsewhere who wrote what, the run is left out, because a guess would test another question.
- Settings that are an expression, such as `{{ $json.name }}` in the description of a tool, stay as they are written. The prompt is the real one of that run.
- It does not see whether an answer is **good**, only whether the agent does something else.
- It plays your last runs. What no customer has asked yet, it cannot know.
- An output parser, a memory that changes during the run, and a fallback model are not played.

We tried it with n8n 3.7 and 2.50, with the older and the newest version of the agent box, and from `gpt-4o` to `gpt-5.4-mini` in both interfaces of OpenAI. Claude has only been tried with made-up answers so far. We have **not tried `gpt-6-luna`** ourselves yet, the model that OpenAI recommends. If you do, please tell us what came out. Something looks wrong? [Please tell us](https://github.com/enforra/enforra/issues/new/choose).

## And after the switch?

A check before the switch shows what your last customers would have got. It does not stop the next one. If some actions should never run without a yes, such as large refunds, put a check in front of the tool itself: that is what the [rest of this project](https://github.com/enforra/enforra#readme) does, and it does not matter then which model asks.
