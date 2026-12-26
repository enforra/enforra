# enforra-guard

[Enforra](https://enforra.com) checks every tool call of your AI agent before it runs. It can allow the call, block it, or ask a person. This package connects an agent you already have, with one or two lines.

It works with LangChain, CrewAI and the OpenAI Agents SDK, and with any other Python code. It needs Python 3.10 and no other packages.

## Start in two minutes

```bash
pip install enforra-guard
export ENFORRA_API_KEY=enf_cloud_...   # from your project in Enforra, under API Keys
```

Then add the lines for your framework. `"support-agent"` is the name your agent gets in Enforra. Pick any, and keep it.

### LangChain

```python
from enforra_guard.langchain import EnforraMiddleware

agent = create_agent(model, tools=tools, middleware=[EnforraMiddleware("support-agent")])
```

Put it last if you have more middleware. Then it sees each call exactly as the tool gets it.

### CrewAI

```python
from enforra_guard.crewai import protect

protect("support-crew")  # once, before kickoff()
```

This covers every crew and every agent in the process.

### OpenAI Agents SDK

```python
from enforra_guard.openai_agents import protect

agent = protect(Agent(name="Support", tools=[issue_refund]), "support-agent")
```

This also covers the tools of MCP servers, and the agents this one hands work to. Call it last, when the agents have all their tools.

### Anything else

```python
from enforra_guard import Blocked, Guard

guard = Guard("support-agent")
guard.register([{"name": "issue_refund", "description": "Refund a payment to a customer."}])
try:
    result = guard.run("issue_refund", {"amount": 75}, lambda args: issue_refund(**args))
except Blocked as blocked:
    print(blocked)  # Blocked by Enforra: Refunds over $50 need a manager.
```

`await guard.arun(...)` does the same for async code.

Run your agent once. The call shows up in Enforra under Activity.

## What happens to a tool call

| Enforra            | Your agent                                                                                                                                                            |
| :----------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| allows it          | The tool runs.                                                                                                                                                        |
| limits an argument | The tool runs with the new value, such as a smaller amount.                                                                                                           |
| blocks it          | The tool does not run. The model gets the reason and can go on without it.                                                                                            |
| wants an approval  | The call waits until somebody answers in Enforra, 10 minutes at most. After a yes the tool runs once, with exactly the approved arguments. Otherwise it does not run. |
| does not answer    | The tool does not run, and the reason says what is wrong.                                                                                                             |

Errors of your tools, async tools and several calls at once work as they did before.

## Watching first, then protecting

A new project only watches (Observe). You see what your agent does, and Enforra stops nothing, except where you set a single rule to Enforce. One thing is the same in both modes: without an answer from Enforra, a tool does not run.

When you switch the project to Enforce:

- A tool runs when one of your rules allows it. A rule with the name of the tool is enough. Without a rule the tool is blocked.
- Rules can also be about a kind of action, such as every email. They work for the tools that Enforra understands, so clear names and descriptions help: "Send an email to a customer" is better than "Tool 7".
- When you change a tool so that it does something else, sends somewhere new, asks for a secret or shows approvers less, Enforra stops it. An owner or admin can allow the new version on the page of the agent. Other words for the same thing change nothing.

Every check is one request to Enforra and counts as one action of your plan. When the actions of the month are used up, every call stops in Enforce mode. While you only watch, your agent goes on, but Enforra neither checks nor records its calls. The package says so once in the log.

## What is sent to Enforra, and what is not

**Texts stay on your computer.** That is the body of an email, a message, a comment or the content of a file. Enforra gets one line in place of each text. Your tool gets everything, as before.

| Your agent calls `send_email` with | Enforra gets                                           |
| :--------------------------------- | :----------------------------------------------------- |
| `to`: `jane@example.com`           | `jane@example.com`                                     |
| `subject`: `Your order`            | `[text: 10 characters, fingerprint 2c1f0d6e8b3a4759]`  |
| `body`: `Hi Jane, your order ...`  | `[text: 412 characters, fingerprint 9f86d081884c7d65]` |

The fingerprint shows whether two texts are the same.

**Sent,** because your rules and the people who approve need it:

- names, addresses, amounts, titles, file paths, web addresses, commands and search words
- the name of the tool and of the agent, and the names, descriptions and parameters of its tools
- what you pass as `context`
- for an approved call: whether it worked, and the type of the error if it did not

**Never sent:** what a tool returned, the text of an error, your prompts and what the model says. The texts in the arguments are only sent when you say so.

### What counts as a text

- Its name says so: `message`, `body`, `content`, `subject`, `comment`, `description`, `answer` and more. The last word of the name counts, so `email_body` is a text too.
- Or it looks like one: it has more than 120 characters or more than one line.

Some values are sent even when they are long, because rules have to read them: `command`, `query`, `url`, `path`, `to`, `address`, `email` when it is an address, and more. So a text inside a command or inside a web address is sent. [All lists are in one file](src/enforra_guard/texts.py).

A short text with an unusual name is sent as well, because nobody can tell it from a title. An example is `greeting`: `Hi Jane`. Put such names into `hide`.

### What this changes for approvals and rules

- Somebody who approves an email in Enforra sees who gets it, what kind of action it is and how long the text is. They do not see the text.
- The approval counts for exactly these texts and for one call.
- **Look at your rules when you update.** In version 0.1, all texts were sent. Now a rule that would block or ask because of a word inside a text asks a person every time, because Enforra cannot look for the word.
- If a rule has to read an argument, name it in `send`. Do this for short ones too, such as `table`: a value with any name counts as a text when it is long or has several lines.

You decide what you send:

```python
EnforraMiddleware("support-agent", send=["body"], hide=["customer_name"])
```

`send` names texts that are sent after all. Then reviewers can read them, and rules can look inside. `hide` names more that stays with you. It counts more than `send`.

### A yes or a no about the texts

The package looks through the texts on your computer. It tells Enforra only yes or no, never what it found or where:

| Rules can ask for                        | Yes means                                                                          |
| :--------------------------------------- | :--------------------------------------------------------------------------------- |
| `context.content.contains_credentials`   | a password that is written as one, a private key, or a key of a well-known service |
| `context.content.contains_payment_card`  | a valid card number                                                                |
| `context.content.contains_bank_account`  | a valid IBAN                                                                       |
| `context.content.contains_government_id` | a US social security number, such as 123-45-6789                                   |

It knows the usual forms and can miss an unusual one. Under `context.message` are the same answers, because the rules for emails and chats in our Policy Library look there. `contains_secrets` always says the same as `contains_credentials`.

### See for yourself

```python
EnforraMiddleware("support-agent", sent_log="enforra-sent.jsonl")
```

Now each request adds a line to this file, with exactly what was sent. Look for a sentence from one of your emails:

```bash
grep -c "Hi Jane" enforra-sent.jsonl   # 0
```

`ENFORRA_SENT_LOG` does the same without a change in your code. The API key is not in the file.

## Settings

Pass them to `EnforraMiddleware`, `protect` or `Guard`, or set the variable.

|                    | Variable                        |                                                                                        |
| :----------------- | :------------------------------ | :------------------------------------------------------------------------------------- |
| `agent_key`        | `ENFORRA_AGENT_KEY`             | the name of the agent                                                                  |
| `api_key`          | `ENFORRA_API_KEY`               |                                                                                        |
| `environment`      | `ENFORRA_AGENT_ENVIRONMENT`     | `development` unless you say otherwise                                                 |
| `approval_timeout` | `ENFORRA_APPROVAL_WAIT_SECONDS` | how long to wait for a person, 600 unless you say otherwise                            |
| `api_base`         | `ENFORRA_API_BASE`              | only for Enforra in your own cloud                                                     |
| `context`          |                                 | facts your rules can look at, such as `{"team": "billing"}`. They are sent as they are |
| `send`             |                                 | texts that are sent after all, such as `["body"]`                                      |
| `hide`             |                                 | more arguments whose value stays with you                                              |
| `sent_log`         | `ENFORRA_SENT_LOG`              | a file on your computer that shows everything that was sent                            |

What the package has to say goes to the log named `enforra_guard`.

## What it cannot check

- Tools that the model provider runs on its own servers, such as web search. LangChain and OpenAI agents with such a tool do not start, until you remove it or say that you know: `unchecked=["web_search"]`.
- OpenAI: the tools for a shell, a computer and patches, and `SandboxAgent`. The same rule applies. Realtime agents were not tested.
- CrewAI: tools you call yourself, in a flow for example. If you have your own hooks that change arguments, register them before `protect`. Hooks inside a `@CrewBase` class run after Enforra.
- Arguments of more than about 120 KB. Such a call is blocked. Texts that stay with you do not count.

## Versions

|                   | Works with                    | Tested with        |
| :---------------- | :---------------------------- | :----------------- |
| LangChain         | `langchain` 1.x               | 1.0.0 and 1.7.1    |
| CrewAI            | `crewai` 1.15.5 or newer      | 1.15.5 and 1.15.54 |
| OpenAI Agents SDK | `openai-agents` 0.10 or newer | 0.10.0 and 0.30.0  |

A framework is only imported when you import its adapter.

## Remove it

Delete the lines you added, then `pip uninstall enforra-guard`. Your tools were not changed.

## For developers

```bash
pip install -e . pytest langchain   # or crewai, or openai-agents. Tests of frameworks you do not have are skipped.
pytest
```

[texts.py](src/enforra_guard/texts.py) says what a text is, and [facts.py](src/enforra_guard/facts.py) answers the questions about them. The plugins for Node.js and Claude Code do the same. [One file with examples](../test-vectors/texts.json) tests all three.
