# Enforra for Grok Bot

[Enforra](https://enforra.com) shows you what your Grok Bot did, and lets a person say yes before risky steps. This plugin adds Enforra to your Bot, together with the rule that tells the Bot when to ask.

It is for Grok Bot only. You need an account at Enforra. There is a free plan.

## Add it

1. In Grok Bot, open **Connect apps**, search for **Enforra** and add it. If it is not in the list, see [below](#enforra-is-not-in-the-list).
2. Choose **Authorize** or **Authenticate**. Enforra opens in your browser. Sign in and press **Connect**.
3. If Grok asks whether your Bot may use Enforra, choose **Always allow**.
4. Try it in a new chat: ask your Bot to send a short email to a private address of yours. With **Ask first**, it says that it needs an approval. In Enforra, open **Approvals** and press **Approve**. Then write "approved" in the chat. With **Only watch**, it asks and goes on, and you see the question in Enforra, under Connections, Grok Bot.

The first person of a company chooses in step 2 what happens before a risky step: **Ask first**, or **Only watch**, where the Bot asks and goes on. An owner or admin can change that in Enforra, under Connections, Grok Bot.

If your Bot does not ask, check under **Connect apps** that Enforra is there. If it is, paste [the rule](rules/ask-enforra-first.mdc) into the chat and try again.

### Enforra is not in the list

- **For a team** on Grok's Teams plan: an admin opens [Plugins & MCPs](https://grok.com/dashboard/plugins), chooses **New marketplace** and then **Import from a repository**, and pastes `https://github.com/enforra/enforra`. After that, everyone on the team starts with step 1.
- **For yourself:** at the bottom of **Connect apps**, choose **Add a custom connector**. The name is `Enforra`, the type **Remote HTTPS** and the server URL `https://mcp.enforra.com/grok-bot`. Leave every other field empty. Choose **Add plugin** and go on with step 2.

## What your Bot does with it

| Tool                | When                                                                              |
| :------------------ | :-------------------------------------------------------------------------------- |
| `check_action`      | Before a risky step. Enforra answers that the Bot may go ahead, must wait or stop |
| `wait_for_approval` | After "wait", to see whether somebody said yes                                    |
| `report_work`       | When a task is finished or stopped, to say what it did                            |

Risky steps are: sending a message, sharing or publishing something, changing or deleting data, spending money, running a command, changing systems or access, and agreeing to something for the company. In Enforra you decide what happens with each of them.

## Grok does not force the Bot

On Grok Premium and Teams, the Bot asks because Enforra tells it to. Nothing forces it, and Enforra only knows what the Bot tells it.

If something must be impossible, your company needs Grok Enterprise. Enforra is connected in another way there, without this plugin, and Grok itself asks before the Bot uses a tool.

## What Enforra sees

- What your Bot wants to do and what it did, in one sentence, with the app and who it affects.
- The amount or the command, if there is one, because your rules look at it.
- Whether a password, a card number or something private is in a message or file. The Bot looks and says so.
- Whose Bot it is, the time, and the ids that Grok gives to the chat and to the call.

Passwords and keys that Enforra recognises are taken out before anything is stored. Colleagues who can open the project in Enforra see what your Bot asked and did, under your email address.

## What Enforra does not see

- The text of your emails, messages and files. There is no field for it, and the Bot is told to leave it out.
- Your chats, and the accounts your Bot uses in other apps. Only what the Bot writes into a question or a report arrives.
- What the Bot leaves out.

The Bot cannot read anything in Enforra, change a rule or approve something there.

[Privacy policy](https://enforra.com/privacy) · [Terms](https://enforra.com/terms) · [Help](https://enforra.com/contact)

Each question to Enforra counts as one action of your plan. Reports do not count.

## Remove it

In **Connect apps**, open Enforra and choose **Remove**. You can also end the connection in Enforra, under Connections, Grok Bot.

The rule says to ask you when Enforra is missing. So if you pasted it into a chat, start a new one, and an admin who set it as a Team Rule removes it in Grok as well.

## For developers

There is no program in this plugin:

- [mcp.json](mcp.json) has the address of Enforra's MCP server. It speaks streamable HTTP and signs people in with OAuth 2.1, so there is no key.
- [The rule](rules/ask-enforra-first.mdc) and [the skill](skills/ask-enforra-first/SKILL.md) have the same text. The documentation of Grok Bot says that it uses the skills of a plugin, and does not say whether it uses the rules. Enforra's server sends this text too, so a change has to be made in all three places.
- [The marketplace file](../../.cursor-plugin/marketplace.json) in the root of this repository says where the plugin is.

```bash
node --test test/*.test.mjs
```

License: [Apache-2.0](../../LICENSE). Enforra is not part of xAI or Cursor.
