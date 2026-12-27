# SuperWire

SuperWire is a VS Code extension that keeps a living game plan. Claude and Codex read the plan over MCP before they build, and report back after. It ties together how the game should work, what has been made, and what not to do again. **It is not a code scanner.**

Types: `src/shared/types.ts`. Panel messages and view interfaces: `src/shared/protocol.ts`. Both files belong to the lead. If one is wrong, say so in your final report instead of editing it.

## Rules nobody may break

1. SuperWire never opens, reads, parses or hashes the game's code. For files linked to a rule or wire it may only call `stat` (modified time and size). The notes search reads `.md` and `.txt` files only. The one other file it may read is a Markdown or text file the person picks to start the game document from. That file is copied, never changed.
2. SuperWire never runs a game's tests or any other project command. Agents run tests and report the result.
3. Only a person clicking in the panel can approve, reject, settle a problem, mark something Valid, confirm in Studio, put on hold, remove or reopen. None of these may be an MCP tool, an HTTP route or a VS Code command. `src/mcp` must not import `humanApi.ts`; it is handed an `AgentApi` and nothing wider.
4. An agent can never change, report on or re-create anything that is on hold or removed. That includes adding a new item with the same id, or the same name or text after lowercasing and stripping punctuation. The refusal says when and why it was put off limits.
5. When a linked file changes after proof was given, `proven` drops to `connected` and `stale` records the file and time.
6. Proof can be a test an agent reports, "checked in Studio", or a person's approval. The last two are only ever set by a person.
7. Game data lives in the game's own `.superwire` folder. `create()` refuses if the folder, or any parent, is the SuperWire repo (a `package.json` with `"name": "superwire"`). Tests use temporary folders.
8. Nothing an agent sends changes the plan until a person approves it. Files edited outside SuperWire do not count until a person accepts them.
9. Every write is all or nothing and uses revisions. A stale `basedOn` is refused with the current revision number in the message.
10. The access token never goes into a file Git could track.
11. No network calls except the local MCP endpoint. No telemetry.

## Files on disk

```
.superwire/
  game.json                 Game
  systems/<id>.json         System
  wires/<id>.json           Wire
  lessons/<id>.json         Lesson
  problems/<id>.json        Problem
  walkthroughs/<id>.json    Walkthrough
  sections/<id>.json        DocSection, one part of the game document
  submissions/<id>.json     Submission
  notes.json                Note[]
  layout.json               Layout
  archive/<kind>/<id>.json  approved submissions, sorted notes and items taken out by a person
  local/                    ignored by Git through its own .gitignore containing "*"
    connection.json         { root, port, token }, made anew when root is another folder
    claims.json             Claim[]
    stamps.json             last known modified time and size of linked files
    accepted/               copy of each plan file as SuperWire last wrote or accepted it
```

Ids match `^[a-z0-9][a-z0-9-]{0,63}$`. Check them before building any path. JSON is written with two-space indents and a final newline, to a temporary file that is then renamed.

`accepted/` is what `load()` returns. If a plan file differs from its accepted copy, that is an `OutsideEdit`. On a fresh clone there is no `accepted/`, so the first load accepts what Git delivered. A file that is not valid JSON or fails its schema is reported as an outside edit with `broken: true` and a plain explanation, and never crashes loading. A broken file cannot be accepted, only put back or fixed by hand.

## Behaviour

**Submitting.** `basedOn` must name the current revision of every existing item the changes touch. Then every change is validated, `replaces` is recorded and the submission waits. A report also needs a live claim on its system by the same agent and session.

**Approving.** Validate again against the current plan, compare `replaces` with the current text, apply all changes in one update, then archive the submission. A mismatch refuses with a message naming what changed. New text clears `valid`.

**Reports.** `report_build` with `testPassed` becomes `proven` with test proof on approval. The stamps of its files are taken when the report arrives, not when it is approved, so an edit made while it waits still counts as a change. Paths are relative to the workspace and may not leave it.

**Stamps on another computer.** Stamps are local. If none exists for a linked file, record the current one and leave the proof alone.

**Claims.** 30 minutes, one agent session per system. Expired claims are ignored and cleaned up. A submission renews its claim.

**Rejection.** The reason is kept on the archived submission. `open_system` shows the latest rejection for that system until a newer submission is approved.

**Problems.** Numbers never change or get reused, including archived ones. Settling applies the chosen option's changes, or replaces the first rule in `about` with the person's own text. If `about` has no rule, the text is added as a new rule. A person can also settle a problem and change nothing (`null`). A settled problem whose `key` is found again stays settled unless a rule it is about has changed since.

**Automatic checks** run after each plan change and only look at plan data. They find design gaps and clashes: opposite effects between the same two systems, a loop of `needs`, a wire to a system that is cut, on hold or removed, a "ship" system that needs a "later" one, a system with no rules or no wires, walkthrough steps with no wire between them, two rules that set different numbers for the same thing, and an unhandled limit (a rule caps something that another system gives, and no rule says what happens at the cap). Say plainly what is wrong in words a player would use. Prefer missing a problem to raising a false one: a check that guesses must raise `look_into`, never `contradicts`.

**Old notes.** Offered once at first run. Candidates come from `.md` and `.txt` files outside `node_modules`, `.git`, `.superwire` and other dot folders, at most 200 files of 200 KB. Each heading section or list item becomes a `Note`. Agents suggest marks, a person decides, and finishing turns valid notes into plan changes, opens a numbered problem for each note marked Contradicts or Look into, and archives the rest. Source files are never edited or deleted.

## Decisions made while building

These settle questions raised between modules. Where the code differs, the agent wiring everything together changes the code and adds a test.

1. **Rejected submissions stay in `submissions/`** with status `rejected`, so agents can read the reason. They are archived when a newer submission for the same system is approved. Every list and count of waiting work filters on `waiting`.
2. **Settled problems stay in `problems/`.** They are never archived, so numbers and settled keys are never reused. The panel shows only `open` ones. A problem that cleared itself is not worded as the person's decision.
3. **New rule text drops proof.** Editing a rule's text clears `valid` and `proof`, and `proven` becomes `connected`. A build report also records the text of the rule it is about in `replaces`, so approval is refused if that text changed while the report waited.
4. **`finishNotes` is one update** that applies the changes and archives the notes together. If a valid note matches something on hold or removed, the notes screen says so before finishing.
5. **`slug` never returns a Windows device name** (`con`, `prn`, `aux`, `nul`, `com0` to `com9`, `lpt0` to `lpt9`), and new ids never overwrite an archived file.
6. **`propose_change` does not offer `report_build`.** Build reports go through `submit_report`.
7. **The session** runs `linked.check()` and `syncProblems()` at start and after every store change (`syncProblems()` waits while an outside edit to the game, systems, wires, walkthroughs or problems is undecided), and waits for `linked.check()` after an approval before it sends new state. It loads the plan again if `.superwire` is created by another program.
8. **Agent names** from `initialize`, such as `claude-code`, are shown as "Claude" and "Codex" when they contain those words.
9. **Connect appears only after the plan exists.** Cancelling the confirmation is not an error and shows nothing.
10. **`src/core/checks.ts` and `src/core/trace.ts` run in the panel too**, so nothing they import may use Node modules. The walkthrough screen imports `traceDesign` from `src/core/trace.ts` and keeps no copy of it. The same goes for `changes.ts`, `layout.ts` and `noteChanges.ts`: the panel uses them and keeps no second version of what they work out.
11. **Rules for the whole game can be edited, removed and reopened by a person** in the panel. A removed one is kept in `game.removedRules` with its date and reason, is listed as off limits to agents, and cannot come back under other words.
12. **Cards keep their place.** After a person approves, edits, settles or moves something, `humanApi` saves a place for every card that has none, so a new system never shifts the others. If only that saving fails, the person's action still counts.
13. **Only a person edits a walkthrough** (`editWalkthrough`), with the checks a new one gets. Agents can only suggest new ones.
14. **A mark on an old note can be taken away again**: `markNote` accepts `null`, so Undo lasts after the panel closes.
15. **A problem about something on hold or removed** is solved from its own screen by doing the same to the connections that still lead there. It offers no field for a new rule, because a rule would not solve it.
16. **Connecting Claude** uses the first Claude Code on the computer that reads the token from stdin (2.1.327 or newer). An older one, which needs it on the command line, is used only when there is no other.
17. **A game has one document, and it is part of the plan.** Each section is its own file in `sections/`, so revisions, outside edits, archiving and Git work as they do for a system. No sections means it was not started. `order` is the place of a section, and may be a fraction so that moving one changes one file.
18. **Rules are never copied into the document.** A section can name one `system`, and the page draws that system's rules from the plan between `text` and `below`. Where the writing and a rule differ, the rule counts, and agents are told so.
19. **The writing is a small part of Markdown** in one fixed form: sub-headings (`### `), lists up to four levels deep, bold, italic and line breaks. `src/core/writing.ts` reads and writes it. Opening a file keeps what fits: pictures are left out, tables become lists, and the person is told.
20. **The person's typing saves itself** and applies at once. `writeSection` carries the words it started from and is refused when those are gone, and then the person chooses which to keep. Agents change the document through `propose_change` like everything else.
21. **Turning a sentence into a rule** saves the shorter text and the new rule in one update.

## MCP tools

Exactly these: `get_overview`, `open_system`, `read_document`, `whats_left`, `claim`, `propose_change`, `submit_report`, `trace_design`, `sort_notes`.

- Replies are short plain text written for an agent. `get_overview` stays under 500 tokens and `open_system` under 1,500 (count 4 characters as a token). When something is cut, say how much and how to get it.
- `open_system` includes the rules with their ids, build state and marks, lessons for the system and the whole game, the rules of connected systems, the last handoff, the last rejection reason, open problems, revisions to pass as `basedOn`, and a clear list of what is off limits and why. Next to a rule with an open contradiction it says not to build that rule until the person settles it.
- `whats_left` puts "ship" systems first and skips anything off limits.
- `read_document` lists the sections of the game document with their revisions, or gives every word of one, a page at a time. `open_system` shows the start of what is written about its system, and `get_overview` only says that there is a document.
- `sort_notes` lists unsorted notes a page at a time and takes suggested marks.
- Errors say what to do next.

Transport: Streamable HTTP at `http://127.0.0.1:<port>/mcp`, using the official SDK. Listens on 127.0.0.1 only, needs `Authorization: Bearer <token>` compared in constant time, and refuses any `Origin` header or a `Host` other than 127.0.0.1 or localhost. The agent's name comes from the client's `initialize` info. The port is picked once per project and kept. If it is taken, set `connectionError` in the panel state and offer Try again; do not silently move.

## Module exports

| File | Exports |
| --- | --- |
| `src/core/schema.ts` | zod schemas for every stored type, plus `changeSchema`, `idSchema` |
| `src/core/store.ts` | `createStore(root: string): Store` |
| `src/core/changes.ts` | `validateChanges(plan, changes, by: "agent" \| "human"): void`, `applyChanges(draft, changes, meta: { by: string; at: Iso }): void`, `touched(plan, changes): Id[]`, `systemsIn(plan, changes): Set<Id>`, `readReplaced(plan, changes): Record<string, string>`, `offLimits(plan, item: ItemRef): { at: Iso; reason: string } \| null`, `slug(text: string, taken: Iterable<Id>): Id`. Pure functions that throw `SuperWireError` |
| `src/core/claims.ts` | `createClaims(store: Store, now?: () => Date)` with `list()`, `take(who, system)`, `renew(who, system)`, `release(who, system)`, `require(who, system)` |
| `src/core/agentApi.ts` | `createAgentApi(deps: { store: Store; claims: Claims; linked: LinkedFiles; now?: () => Date }): AgentApi` |
| `src/core/humanApi.ts` | `createHumanApi(deps: { store: Store; now?: () => Date }): HumanApi` |
| `src/core/linkedFiles.ts` | `createLinkedFiles(store: Store, stat: StatFile, now?: () => Date): LinkedFiles` with `stamp(submission: Id, files: string[])`, `check(): Promise<void>` (drops stale proof), `watched(): Promise<string[]>` |
| `src/core/checks.ts` | `runChecks: RunChecks`, `syncProblems(store: Store, now?: () => Date): Promise<void>` |
| `src/core/trace.ts` | `traceDesign: TraceDesign` |
| `src/core/notes.ts` | `findNotes(root: string): Promise<Note[]>` |
| `src/core/noteChanges.ts` | `sortNotes(plan)`: what the valid notes change and which of them cannot be used, `notesToChanges(plan: Plan): Change[]`. Pure |
| `src/core/layout.ts` | `placeSystems`: a place for every card, saved or not. Pure |
| `src/core/writing.ts` | `parseWriting`, `formatWriting`, `plainWriting`, `simplify`, `tidyWriting`: the document's text to blocks and back. Pure |
| `src/core/importDocument.ts` | `importDocument(text, isMarkdown)`: a Markdown or text file as sections. Pure |
| `src/mcp/text.ts` | `overviewText`, `systemText`, `documentText`, `whatsLeftText`, `traceText`, `notesText`: pure functions from plan data to reply text |
| `src/mcp/server.ts` | `startMcpServer(opts: { api: AgentApi; port: number; token: string; onAgents(list: { name: string; session: string }[]): void }): Promise<{ port: number; dispose(): Promise<void> }>` |
| `src/ext/connection.ts` | `loadConnection(store: Store): Promise<{ port: number; token: string }>` |
| `src/ext/connectAgent.ts` | `connectAgent(agent: "claude" \| "codex", root: string, connection): Promise<void>` |
| `src/ext/panel.ts` | `openPanel(context, session): void` |
| `src/ext/session.ts` | `createSession(root: string): Promise<Session>`: builds and owns the store, APIs, watchers, checks and MCP server for one workspace folder |
| `src/ext/extension.ts` | `activate`, `deactivate` |
| `src/webview/ui.ts` | the UI kit, described below |
| `src/webview/map/renderer.ts` | `createMapRenderer: CreateMapRenderer` |
| `src/webview/screens/*.ts` | each a `CreateView` |

Export the `Claims`, `LinkedFiles` and `Session` interfaces from the files that create them.

## The panel

Pictures in `docs/design/` show the look. They include the marks. Where a picture and this section differ, this section wins. The panel fills one VS Code editor tab; VS Code's own bars in the pictures are not ours to draw.

One dotted canvas fills the tab and holds the map. A 360 px glass panel floats on the left, 16 px from the edges. On the map it lists what needs the person. On any other route it shows what they opened, with Back at the top. Systems, walkthroughs and submissions open as a sheet to the right of it. Under 900 px wide, the panel and the content stack and nothing scrolls sideways.

Calm and neutral, with real depth from the glass. Colour only ever means something:

| Token | Dark | Light |
| --- | --- | --- |
| bg | `#0C0C0F` | `#F2F2F7` |
| dot | `#3A3A41` | `#C4C4CD` |
| card | `#1C1C20` | `#FFFFFF` |
| card-2 | `#2C2C32` | `#E9E9EF` |
| glass | `#1E1E23D9` | `#FFFFFFD9` |
| glass-fill | `#FFFFFF14` | `#0000000D` |
| control | `#44444D` | `#DADAE1` |
| link | `#85858F` | `#85858F` |
| text | `#FFFFFF` | `#111114` |
| text-muted | `#B4B4BD` | `#55555D` |
| action | `#0A6CFF` | `#0A6CFF` |
| action-text | `#5EB0FF` | `#005AE0` |
| contradicts | `#DE2F25` | `#DE2F25` |
| contradicts-text | `#FF7D74` | `#BC2018` |
| look | `#FFC53D` | `#FFC53D` |
| on-look | `#2B1D00` | `#2B1D00` |
| look-text | `#FFC53D` | `#8A5A00` |

Follow VS Code's light or dark theme. Text uses the system font stack; body is 14 px and nothing is under 12.

**Marks** look the same everywhere, and shape carries the meaning as well as colour:

| Mark | Looks like | Set by |
| --- | --- | --- |
| Contradicts | red circle with its number | person, check or approved agent suggestion |
| Look into | amber rounded square with its number | person, check or approved agent suggestion |
| Valid | plain neutral check | person only |
| Not marked | small empty dashed circle | nobody yet |

Where a mark stands for its kind and not one problem (the legend, the mark menu, unsorted notes), it holds `!` for Contradicts and `?` for Look into instead of a number.

A problem's number is the same on the map, the list, the system page and the walkthrough. Every number is a link to that problem. On hold and Removed on purpose show a pause or a crossed circle with the date and reason. Build states read "Not made", "Connected", "Tested", "Checked in Studio" and "Approved by you". A stale one reads "Connected, changed since its test".

**Every screen leads to the next.** The map list opens problems, submissions, walkthroughs and notes. A problem links to both systems and ends with "Next: ..." for the following problem. A system links to its problems, its connected systems and its latest submission. Settling or approving moves to the next waiting item, or back to the map when none is left.

Wording: short, plain, no jargon and no file paths unless the person opens the linked files of a rule. Buttons say what will happen ("Approve 3 changes"). Removing and rejecting always ask for a reason. Show loading, empty and error states; an error says what to do. Pictures 11 to 14 show them. Loading draws placeholder cards and rows where the real ones will appear. Errors use one neutral notice (icon, what happened, what to do), never red or amber, because those colours only mean a mark. Say what is safe or unchanged, and keep the rest of the panel usable.

Keyboard: everything reachable by Tab with a visible focus ring, Escape goes back, `/` focuses search. Respect reduced motion. The canvas map has an HTML list equivalent through the panel's search. Text contrast is at least 4.5:1.

All plan text comes from agents, so insert it with `textContent`, never `innerHTML`. In the document's text fields, copied pages are read into blocks by a parser that shows and runs nothing, and only our own elements made from those blocks are put on the page. The panel's content security policy allows only its own script, `wasm-unsafe-eval` and its own wasm file. Styles are applied through `adoptedStyleSheets`.

**UI kit** (`src/webview/ui.ts`): `el(tag, props?, ...children)`, `button`, `iconButton`, `mark(kind, no?)`, `buildState(trackable)`, `row`, `group(title, rows)`, `sheet`, `field`, `reasonDialog`, `menu`, `toast`, `emptyState`, `icon(name)`. Icons are a small inline set of Lucide paths in `src/webview/icons.ts`. `text.ts` holds shared wording such as state names and dates.

**Screens**: `mapPanel` (list, search, legend that also filters by mark), `problem`, `system`, `submission`, `walkthrough`, `removed`, `notes`, `firstRun`, `document` (read or write the game document, with its text fields in `docField.ts`). Reading is redrawn when the plan changes. Writing is not: only the parts nobody is typing in are. `src/webview/main.ts` owns routing, state and the map.

**Map**: CanvasKit, cards about 240 x 64, drag to move, drag from a card's edge handle to connect, pan, zoom at the pointer, only draws what is visible, sharp on high-density screens, 60 fps with 300 systems. Links avoid running under labels where they can. Keep a frame loop only while something moves.

## Working rules for agents

- Edit only the files you own. Others are editing beside you, and there is no Git to undo a clash. If you need something elsewhere, say so in your final report.
- Do not install packages, commit, start Git, or touch `SuperWireDesign.spen` or `scripts/`.
- Plain TypeScript, small functions, comments only where the reason is not obvious. No `any`, no placeholder code, no speculative options.
- Tests go in `test/<module>.test.ts` and cover behaviour someone could break, not getters. Run only your own: `npx vitest run test/<module>.test.ts`.
- `npx tsc --noEmit` checks everything. Errors in files you do not own are likely half-finished work by someone else; ignore them.
- The scratch folder is shared. Make your own uniquely named folder in it and delete only that folder. Never clear the whole scratch folder.
- This is a person's everyday computer with many agents on it. Do not start watchers, and stop every process you start.
- Report honestly: what works, what you ran and its result, and what is unfinished.
