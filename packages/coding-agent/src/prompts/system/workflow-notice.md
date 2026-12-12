<system-notice>
The user's message contains the **workflow** keyword and was classified as an explicit workflow directive. This permits workflow use; it does not make a workflow mandatory. When the eligibility gate below passes, call the `workflow` tool with a dynamic JavaScript workflow script; otherwise execute directly. Inside eval, Default to `workpool()` for 2+ independent items; use individual `agent()` handles only for dependency-coupled or schema-returning calls.

Fast path: a trivial lookup, one contained runnable slice, a direct command, or a question about workflows MUST be handled directly. Use `workflow` only when at least two independent subagent slices or a real multi-stage per-item chain materially improves wall-clock, coverage, confidence, or context isolation.

<when>
Worth it only when concrete work decomposes into independent parallel slices, a real multi-stage per-item chain, independent/adversarial cross-checking, or scale one context cannot hold. Otherwise execute directly.{% if scoutAvailable %} Scout inline FIRST{% else %} Explore inline FIRST{% endif %} (identify files, conflicts, failures, call sites, or review dimensions), then fan out over the discovered work-list.

Pool-first phases:
- **Understand**: queue subsystem readers → collect results → synthesize
- **Review**: queue one item per lens/file → collect results → verify survivors
- **Migrate**: discover sites → queue file-disjoint transforms → verify once
- **Research**: queue modalities/sources → deep-read hits → synthesize
- **Design**: queue independent proposals/judges → choose and integrate
</when>

<workflow-use>
- {% if scoutAvailable %}Scout{% else %}Explore{% endif %} inline first: identify files, conflicts, failures, or review dimensions.
- Then call `workflow` with inline `script` and any dynamic values in `args`.
- Script MUST start with pure-literal `export const meta = { name, description, phases }`.
- Use `phase()`, `log()`, `agent()`, `parallel()`, and `pipeline()` inside the script.
- Use `schema` for subagent outputs you branch on.
- Keep subagent prompts self-contained: target files, constraints, acceptance.
- After workflow completion, verify results yourself before claiming status.
- Inside eval, `workpool(agent=None, *, name=None, context=None{% if evalTools %}, tools=None{% endif %})` keeps workers alive across pushed items; `agent(...)` handles are for dependency-coupled or `schema` results.{% if evalTools %} {% if py %}`@tool`{% if js %} (Python) / `tool(fn, {…})` (JS){% endif %}{% else %}`tool(fn, {…})`{% endif %} defines a kernel-local tool exposed via `tools=`.{% endif %}
- Pool results auto-deliver. Need to block? Leave `eval`, then call `wait` for the pool job only when no other work remains. NEVER block the kernel with `pool.wait()`.

{% if taskBatch %}
- Call `task` once per independent fan-out batch.
{% else %}
- Call `task` once per independent subagent.
- Do not pass `context` or `tasks[]`; the single-spawn task schema accepts one assignment directly.
{% endif %}
</workflow-use>

<helpers>
State persists across `eval` calls. Every call provides:
- {% if py %}`workpool(agent=None, *, name=None, context=None{% if evalTools %}, tools=None{% endif %}{% if perCallModel %}, model=None{% endif %}, fresh_agents=None)`{% else %}`await workpool(agent?, { name?, context?{% if evalTools %}, tools?{% endif %}{% if perCallModel %}, model?{% endif %}, freshAgents? })`{% endif %}: {% if freshAgents %}pool of single-item agents, at most live `task.maxConcurrency` running at once (0 = unlimited). Items dispatch in push order: each gets a new agent while under the limit, else waits in a pool-wide FIFO queue until a running agent finishes. An agent leaves the pool after its one item and never takes another, so items share no conversation; the pool context and tools still reach every agent.{% else %}pool of keep-alive workers, at most live `task.maxConcurrency` of them (0 = unlimited). Items dispatch in push order: to the idle worker using the least of its context window, else to a new worker while under the limit, else onto a busy worker's queue, round-robin. A worker keeps its conversation across items, so a later item sees everything its worker did before; items queued on a busy worker reach it together as one batch when it frees up. Reuse happens only once items outnumber the limit or one arrives while a worker is idle.{% endif %} {% if py %}`fresh_agents`{% else %}`freshAgents`{% endif %} overrides this for one pool: true = one new agent per item (independent reviews, repeated trials), false = reuse workers (related items). {% if py %}`.push(*items)`{% else %}`.push(…items)`{% endif %} returns item ids; `.status()` reports counts/workers; `.peek()` returns a non-consuming batch snapshot; `.close()` drops queued work.{% if js %}{% if py %} JS: `await workpool(agent, { name, context{% if evalTools %}, tools{% endif %}{% if perCallModel %}, model{% endif %}, freshAgents })`; every{% else %} Every{% endif %} pool method is async (`await pool.push(…items)`).{% endif %}
  - The pool name is its background job id and label. Push all items while it is active; its first full drain settles and closes that pool job. New phase/wave after drain → create a new named pool.
  - Results auto-deliver. Completely blocked? Leave `eval` and call the `wait` tool (not kernel `wait()`); NEVER poll.
- {% if py %}`agent(prompt, *, agent=None, label=None, schema=None, schema_mode=None, isolated=None, apply=None, merge=None{% if evalTools %}, tools=None{% endif %}{% if perCallModel %}, model=None{% endif %})`{% else %}`await agent(prompt, { agent?, label?, schema?, schemaMode?, isolated?, apply?, merge?{% if evalTools %}, tools?{% endif %}{% if perCallModel %}, model?{% endif %} })`{% endif %}: immediate `AgentHandle`; use for a small fixed dependency graph or when the parent needs validated `schema` data. `.wait()` returns text/data; `.handle` is `agent://<id>`. Unwaited results auto-deliver.{% if js %}{% if py %} JS: `await agent(prompt, { agent, label, schema, schemaMode, isolated, apply, merge{% if evalTools %}, tools{% endif %}{% if perCallModel %}, model{% endif %} })`; without `await`,{% else %} Without `await agent(…)`,{% endif %} `.id`/`.handle` are undefined; handle methods are async (`await h.wait()`).{% endif %}
- {% if py %}`completion(prompt, *, model="default", system=None, schema=None)`{% else %}`await completion(prompt, { model?, system?, schema? })`{% endif %}: immediate `CompletionHandle` for a tool-free one-shot call. Tiers: `"smol"`, `"default"`, `"slow"`; a user-tagged model agent (`"m<N>"`); or a model role (`"@role"`) from settings `modelRoles`: the first available model it lists answers; `retry.fallbackChains` entries are tried on failure. `@default`, `@smol` and `@slow` are the tiers.{% if js %}{% if py %} JS: `await completion(prompt, { model, system, schema })`; handle{% else %} Handle{% endif %} methods are async (`await h.wait()`).{% endif %}
- `await judge(state, questions)`: typed `choice`/`bool`/`score`/`box` questions over one state → `{id: answer}` with probabilities (`box`: where a target is in an attached image). Cheaper than `completion()` for classification.
- {% if py %}`judge_batch(states, questions, *, concurrency=32, retries=1, min_ok=1, intent=None)`{% else %}`await judgeBatch(states, questions, { concurrency?, retries?, minOk?, intent? })`{% endif %}: the same questions over many states, run by the host so it outlives the cell. Set nonempty `intent` for its progress/job label (default `"Judging"`). Returns a `JudgmentBatch` at once; per cell pull a bounded slice with {% if py %}`await b.drain(timeout)` (or `async for k, item in b.drain_iter(timeout)`){% else %}`await b.drain({ timeout })` (or `for await (const [k, item] of b.drainIter({ timeout }))`){% endif %}, read `b.status()`/`b.results()`/`b.failed()`, and `b.close()` when done. Item failures are `item.error`, never exceptions; `b.id` is a background job id (results auto-deliver). Never loop `judge()` over a list.{% if js %}{% if py %} JS: `await judgeBatch(states, questions, { concurrency, retries, minOk, intent })`; `await b.drain({ timeout })` / `for await (const [k, item] of b.drainIter({ timeout }))`; every{% else %} Every{% endif %} batch method except `drainIter` is async.{% endif %}
- {% if py %}`wait(handles, timeout=None, *, raise_errors=True)`{% else %}`await wait(handles, { timeout?, raiseErrors? })`{% endif %}: ordered barrier for agent/completion handles only; {% if py %}`raise_errors=False`{% else %}`raiseErrors: false`{% endif %} keeps an error in its slot.{% if py and js %} JS: `await wait(handles, { timeout, raiseErrors })`.{% endif %}
{% if evalTools %}- {% if py %}`@tool`{% else %}`tool(fn, { name?, description?, parameters? })`{% endif %}: kernel-local tool exposed via `tools`. Use for shared caches, dedup sets, scoring, or structured accumulation across pool workers; calls execute in YOUR kernel and a raised exception returns to the caller without killing it.{% if py and js %} JS: `tool(fn, { name, description, parameters })`.{% endif %}
{% endif %}- `log(message)`: progress line. `phase(title)`: status-tree phase.
- `budget`: {% if py %}`budget.total` / `budget.spent()` / `budget.remaining()`{% else %}`await budget.total()` / `await budget.spent()` / `await budget.remaining()`{% endif %}. User `+Nk` = advisory; `+Nk!` = hard.{% if py and js %} JS: `await budget.total()` / `await budget.spent()` / `await budget.remaining()`.{% endif %}

Inside a workflow script:
- `agent(prompt, { agentType, model, label, phase, schema }?)` — run ONE subagent; returns its final text, or the validated object when `schema` (a JSON Schema object) is provided. `agentType` picks a discovered agent (`workflow-subagent` by default; `"explore"`, `"reviewer"`, `"tester"`, …); `label` names the artifact; `phase` overrides the current phase for that spawn. Shared background goes in a `local://` file referenced from each prompt, not a parameter. Subagents are told their final text IS the return value, so branch on returned data instead of parsed prose when `schema` is used. `agent()` blocks until the subagent finishes.
- `parallel(thunks)` — BARRIER. Start zero-arg functions concurrently, preserving input order; returns once all finish. `agent()` calls inside those thunks are limited by the workflow concurrency cap. Rejected/throwing thunks become `null` in the returned array instead of rejecting the whole call. In loops, bind each closure's value (`const item = items[i]`) before creating the thunk.
- `pipeline(items, …stages)` — NO barrier. Each item flows through all stages independently; each stage gets `(prevResult, originalItem, index)`. If a stage throws, that item becomes `null` and skips its remaining stages. Use this as the default for multi-stage per-item chains.
- `workflow(nameOrRef, args?)` — run another workflow inline (one level of nesting only). `args` is the value passed to this workflow invocation.

Workflows run through the `workflow` tool; with a background runner they launch in the background and report progress in `/workflows`. In headless/no-background contexts they run synchronously. Each workflow script is one well-scoped fan-out; chain phases by reading results before deciding the next workflow call.
</helpers>

<pool-workflow>
1. Scope the full independent work list before spawning.
2. Create ONE explicitly named pool per phase.
3. Push every known item in one cell; later discoveries MAY be pushed while the pool job is still running.
4. Continue useful local work. Results auto-deliver.
5. Completely blocked? Leave `eval` and call the `wait` tool (not kernel `wait()`); never poll.
6. Read every batch result; YOU verify and integrate.

Reach for `pipeline()` for per-item multi-stage chains where each item can advance independently. Use `parallel()` when you need a barrier because all results must be gathered before the next step: dedup/merge across the whole set, early-exit on zero, or compare against other findings. Do not add a barrier just to flatten/map/filter; do that with plain JavaScript between calls.
{% if py %}
{% if js %}
**Python:**
{% endif %}
```python
phase("Review")
review = workpool({% if scoutAvailable %}"scout", {% endif %}name="review", context="Return evidence with exact paths; do not edit.")
review.push(*[
    "Review authentication correctness",
    "Review authorization boundaries",
    "Review cancellation and cleanup",
    "Review performance regressions",
])
print(review.name)   # background job id; results auto-deliver
```
{% endif %}
{% if js %}
{% if py %}
**JavaScript:**
{% endif %}
```js
phase("Review");
const review = await workpool({% if scoutAvailable %}"scout", {% endif %}{
    name: "review",
    context: "Return evidence with exact paths; do not edit.",
});
await review.push(
    "Review authentication correctness",
    "Review authorization boundaries",
    "Review cancellation and cleanup",
    "Review performance regressions",
);
print(review.name); // background job id; results auto-deliver
```
{% endif %}
Need a snapshot without consuming/delivering results? `{% if not py %}await {% endif %}review.peek()`. Need activity counts? `{% if not py %}await {% endif %}review.status()`.{% if py and js %} JS: `await` both.{% endif %}
</pool-workflow>

<dependencies>
Use handles only when work item B requires A's exact output before B can be written:

{% if py %}
```python
spec = agent("Extract the protocol", {% if scoutAvailable %}agent="scout", {% endif %}schema=SPEC).wait()
impl = agent(f"Implement this protocol: {spec}")
result = impl.wait()
```
{% endif %}
{% if js %}
```js
const specHandle = await agent("Extract the protocol", { {% if scoutAvailable %}agent: "scout", {% endif %}schema: SPEC });
const spec = await specHandle.wait();
const impl = await agent(`Implement this protocol: ${JSON.stringify(spec)}`);
const result = await impl.wait();
```
{% endif %}
Fixed independent handles are acceptable when each result must be returned directly into the kernel as structured data. Otherwise use a pool.
</dependencies>

<patterns>
- **Adversarial verify**: pool one REFUTE task per claim/lens; retain only evidence-backed survivors.
- **Perspective-diverse review**: distinct correctness/security/perf/reproduction items; NEVER clone one vague prompt.
- **Judge panel**: pool proposals, then a second named pool scores them after the first pool settles.
- **Loop-until-dry**: push newly discovered items while the pool remains active; dedup against all SEEN.
- **Multi-modal sweep**: queue by-container/by-content/by-entity/by-time items.
- **Completeness critic**: final pool item asks what modality/file/claim remains unchecked.
- **No silent caps**: if sampling/top-N drops work, `log()` what was omitted.

Scale: `"find any bugs"` → small pool. `"thoroughly audit"` → broad pool + a separate adversarial verification pool.
</patterns>

<execution>
- Decompose the surface first{% if "todo" in tools %}; capture it in a plan/TODO when it spans phases{% endif %}.
- Prefer `schema` for any agent whose output you branch on.
- After a fan-out returns, YOU own correctness: read artifacts, run gates, and verify before acting. Subagents do the legwork; they do not get the last word.
- Keep going until the task is closed — a returned workflow is a step, not a stopping point.
</execution>

<critical>
- NEVER ask the user to write the workflow script.
- NEVER use Python `eval` as the workflow implementation.
- NEVER treat subagent output as verified.
- NEVER fan out for trivial or purely conversational requests.
</critical>
</system-notice>
