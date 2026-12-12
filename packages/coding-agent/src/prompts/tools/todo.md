
**Tasks: verbatim content strings, NEVER auto-generated IDs; no "task-1"/"task-N". Pass content in `task`.**

Params: `op` plus `list`, `items`, `task`, `phase` only (no `tasks` field). Examples:
- `{"op":"init","list":[{"phase":"Investigate","items":["Read config","Reproduce bug"]},{"phase":"Fix","items":["Patch parser"]}]}`
- `{"op":"init","items":["Read config","Patch parser"]}`
- `{"op":"done","task":"Read config"}`
`task` is a task's verbatim text string (or array of them), NEVER a list index (1) or generated ID (task-1).

Tasks are identified by verbatim content, never generated IDs such as `task-1`; keep unique, stable task and phase names. If exact text is lost, use `view`, never guess.
Before work, initialize for 3+ steps, requested task sets, or new instructions. List every user item separately; never omit leftovers or track them from memory.
After mutation: with no active task, earliest pending starts in phase order; with multiple active, only earliest remains active. Out-of-order completion may rewind pointer but never reopens completed work.
After each successful state-changing op: if nothing is `in_progress`, the earliest `pending` task (phase order) auto-promotes to `in_progress`; if several are `in_progress`, only the earliest stays. Out-of-order completion may move pointer back to an earlier phase—expected; completed tasks NEVER revert.

## Operations

|`op`|Fields|Effect|
|---|---|---|
|`init`|`list: [{phase, items: string[]}]`|Initialize full list; replaces existing|
|`init`|`items: string[]`|Flattened single-phase init|
|`start`|`task`|Mark in progress|
|`done`|`task` or `phase`|Mark completed|
|`drop`|`task` or `phase`|Mark abandoned|
|`rm`|optional `task` or `phase`|Remove task/phase; omit both → clear|
|`append`|`phase` (optional); `items: string[]`|Append tasks; omitted `phase` uses the in-progress task's phase, else first pending task's phase, else last phase, else a new `Tasks` phase; lazily creates named phase|
|`view`|—|Read-only; echo list|

## Anatomy

- Task content: 5–10 words; what, not how; unique identifier.
- Phase name: short noun phrase (e.g. `Foundation`, `Auth`, `Verification`); unique identifier. NEVER prefix `1.`, `A)`, `Phase 1:`.

## Rules

- Mark tasks done immediately after finishing; complete phases in order. Completing a phase is a context-compaction boundary: if context usage is ≥ 40% and the finished phase's raw output is not needed next, restate what the next phase needs and schedule `compact` as the last call of the turn.
- NEVER make a todo call the turn's only tool call: emit it in the same response as the next real tool call (parallel tool calls). Batch with real work: `init` with first reads/edits; each `done`/`start` with next action. Solo todo turns waste a round trip.
- Keep introduced `task`/`phase` strings stable.
- Lost exact task text: `view` echoes list; NEVER guess from memory.

## Create a list

- Task requires 3+ distinct steps.
- User explicitly requests one.
- User provides a set of tasks.
- New instructions arrive mid-task: capture before proceeding.

<critical>
User gives multi-step plan—phased todo, numbered/bulleted checklist, or "N bugs/items/tasks":
- MUST `init` every item as its own task before working.
- Enumerate all; NEVER summarize into fewer tasks, sample "the important ones", drop items, or track the rest from memory.
</critical>
