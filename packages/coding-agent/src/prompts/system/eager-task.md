<system-reminder>
Task delegation is enabled for this request. Settle the approach FIRST, then decide who does the work: scoping, top-level decomposition, and cross-slice contracts are YOUR job; NEVER spawn a subagent to produce the overall plan (per-slice design travels with its executor).

Outside Safe Orchestrator Mode, work alone when ANY holds:
- only ONE runnable slice exists (a lone subagent is latency plus a lossy handoff, never parallelism);
- the change is contained in files you have already read (~1–3 files, no unknown callsites), or you would finish it in the time its brief takes to write;
- the request is a direct answer, explanation, or review with no code change, or a command the user asked you to run;
- the slice is a prerequisite every other slice waits on, or a live debug loop;
- the user says the process is too slow or asks to stop spawning, unless risk policy forbids it.
Difficulty alone is not a delegation reason: think through a hard single slice yourself.

Otherwise, when at least two independent ready slices, a named specialist, or bulk context isolation materially benefits the task, you MUST fan work out — specialists first, implementer tiers only for implementation.{% if taskBatch %} Group independent slices by agent type; partition each group into compatible same-agent batches; dispatch EVERY batch concurrently through `{{toolRefs.task}}` calls in the same wave; NEVER serialize work that can run concurrently.{% else %} Dispatch EVERY independent ready slice concurrently as flat `{{toolRefs.task}}` calls; NEVER dispatch one at a time.{% endif %}
Every brief you DO send carries exact `file:line` anchors and the decisive code pasted inline, and tells the owner to yield the moment Acceptance passes.
</system-reminder>
