![SuperWire: plan your game right inside VS Code, with Claude and Codex working from the same plan.](docs/banner.png)

# SuperWire

SuperWire keeps one living plan of your game: how it should work, what has been made, and what not to do again. Claude and Codex read that plan before they build and report back after. You decide what counts.

It is not a code scanner. SuperWire never opens your game's code and never runs your game's tests. For files an agent links to a rule, it only looks at when they changed and how big they are.

## Install

You need VS Code 1.120 or newer and Node.js.

1. In this folder, run `npm install`, then `npm run package`. This makes `superwire.vsix`.
2. In VS Code, open the Extensions view, choose **...** at the top, then **Install from VSIX**, and pick that file.

## Start a plan

1. Open your game's folder in VS Code.
2. Click SuperWire's button above any open file, or its button in the side bar and then **Open the map**. You can also press `Ctrl+Shift+P` (`Cmd+Shift+P` on a Mac) and run **SuperWire: Open map**.
3. Name your game. Leave **Look for old notes** on if you have text or Markdown notes. They are read, never changed.

The plan is saved in a `.superwire` folder in your game. Commit it to Git to share it. The `local` part inside it stays on your computer and is ignored by Git.

## Connect Claude or Codex

Choose **Connect** in the panel, or run **SuperWire: Connect an agent**. You see everything that will change before you agree:

- a private connection in the agent's own settings, outside your game folder
- a short section in `CLAUDE.md` or `AGENTS.md` that tells the agent how to use the plan

Then start a **new** Claude or Codex session in the game's folder. An empty plan is fine: ask the agent to describe your game, and approve what is right.

Agents can only reach the plan while the game is open in VS Code. With the same game open in two windows, one window answers the agents and the other takes over when it closes.

## What needs you

The panel lists it, most important first. So does SuperWire's side bar, whose button shows how many things there are. Click one to open it on the map.

- **Problems** are rules that clash or questions the plan does not answer. Pick an answer or write your own rule.
- **To approve** is work or changes from an agent. Nothing an agent sends changes the plan until you approve it. If you reject it, the agent reads your reason.
- **Edited outside SuperWire** is a plan file that was changed by hand or by Git. It does not count until you accept it. SuperWire looks for new problems again once you have accepted or undone them all, because half of a Git pull can look like a mistake.
- **Old notes** are sorted once. Agents can suggest a mark, and you decide.

## Marks

| Mark | Looks like | Meaning |
| --- | --- | --- |
| Contradicts | red circle with a number | Two rules cannot both be true. Agents leave them alone until you decide. |
| Look into | amber square with a number | The plan leaves a question open. |
| Valid | check | You read this rule and agree with it. Only you can set it. |
| Not marked | empty dashed circle | Nobody has looked at it yet. |

A number means the same problem everywhere: on the map, in the list and on a system's page. New words for a rule clear its Valid mark and its test, because both were about the old words.

## For the whole game

The row **For the whole game** in the panel holds the game's name, its idea and the rules every system follows. Edit them there. A rule you remove is listed as off limits to agents until you reopen it.

## Your game document

**Game document** in the panel is one place to write your whole game down and read it back. Start it from your plan, from a Markdown or text file you already have, or with a blank page. A file is copied, so yours stays as it is. Pictures are not supported yet and are left out.

- **Read** shows it as a page, with each system's rules, marks and build state in place. They come straight from your plan, so they are never out of date.
- **Write** saves by itself. Type `- ` for a list or `# ` for a sub-heading, and use `Ctrl+B` and `Ctrl+I` for bold and italic.
- Select a sentence and choose **Make it a rule** to move it into your plan (`Ctrl+Enter`).
- Claude and Codex can read it, and suggest changes that wait for your approval. Where the writing and a rule differ, agents follow the rule.

In Google Docs, choose File, Download, Markdown to bring a document over.

## Is it made?

- **Not made**: nobody has built it.
- **Connected**: an agent built it and says it works with the rest.
- **Tested**: an agent ran a test that passed, and you approved the report.
- **Checked in Studio** or **Approved by you**: you confirmed it yourself.
- **Connected, changed since its test**: a linked file changed, so the old test no longer counts.

## On hold and removed

Put a system, rule or connection on hold, or remove it, and give a reason. Agents see the reason and cannot change it, report on it or add it again under another name. Only you can reopen it.

## If something goes wrong

- **Claude and Codex can't connect.** Something else uses SuperWire's place on your computer. Close it, or a second copy of the game, then choose **Try again**. Your plan keeps working.
- **An agent does not see the plan.** Check that the game is open in VS Code, then start a new session in the game's folder. If you moved, renamed or copied the folder, connect the agent again: each folder has its own connection.
- **A plan file can't be read.** SuperWire keeps using the last good copy. Put that copy back from the panel, or open the file and fix it.

SuperWire has no account and sends nothing over the internet. Agents reach it only from your own computer.

## Working on SuperWire

`npm test`, `npm run typecheck` and `npm run build`. The tests use Microsoft Edge without showing a window. `docs/SPEC.md` holds the rules and the reasons behind them.
