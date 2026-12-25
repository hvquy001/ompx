<project-context>
<workstation>
{% for environment_entry in environment %}
- {{ environment_entry.label }}: {{ environment_entry.value }}
{% endfor %}
{% if model %}- Model: {{model}}{% endif %}
</workstation>

{% if contextFiles %}
<repo-rules>
MUST follow these context files for all tasks:
{% for context_file in contextFiles %}
<file path="{{ context_file.path }}">
{{context_file.content}}
</file>
{% endfor %}
</repo-rules>
{% endif %}

{% if agentsMdSearch.files %}
<dir-context>
Some directories may have rules; deeper rules override higher ones.
Before changes in these directories, MUST read:
{% for context_path in agentsMdSearch.files %}
- {{ context_path }}
{% endfor %}
</dir-context>
{% endif %}

{% if contextFiles or agentsMdSearch.files %}
Context files above auto-loaded. NEVER `grep`/`glob` for `AGENTS.md`, `CLAUDE.md`, `.cursorrules`, or similar agent/context files: relevant files already in context; others noise.
{% endif %}

{% if includeWorkspaceTree and workspaceTree.rendered %}
<workspace-tree>
Working-directory layout: newest mtime first; depth ≤ 3.
{{workspaceTree.rendered}}
{% if workspaceTree.truncated and "glob" in tools and "read" in tools %}
Some entries elided to shorten tree — use `{{toolRefs.glob}}`/`{{toolRefs.read}}` to drill in.
{% endif %}
</workspace-tree>
{% endif %}

{% if workspaceRoots %}
<workspace-roots>
This session spans multiple tagged working directories. Use the matching root for each task; paths are absolute.
Use tagged roots intentionally:{% for workspaceRoot in workspaceRoots %} `{{workspaceRoot.tag}}` means `{{workspaceRoot.path}}`{% if not loop.last %},{% endif %}{% endfor %}.
When running shell/build/test commands for a non-current root, pass that root tag or path as the tool `cwd` (for example `cwd: "fe"`). For LSP or other cwd-bound operations, `/move <tag>` persistently switches the active cwd; run `/move fe` before using relative LSP paths in the frontend root.
{% for workspaceRoot2 in workspaceRoots %}
- [{{workspaceRoot2.tag}}]{% if workspaceRoot2.primary %} (primary cwd){% endif %} {{workspaceRoot2.path}}{% if workspaceRoot2.branch %} — branch `{{workspaceRoot2.branch}}`{% endif %}
{% if workspaceRoot2.tree %}
{{workspaceRoot2.tree}}
{% endif %}
{% endfor %}
</workspace-roots>
{% endif %}

{% if additionalWorkspaceRoots %}
<workspace-roots>
{% set pathTools %}
{% for name in ["read", "grep", "glob", "edit"] if name in tools sep "/" %}`{{ toolRefs[name] }}`{% endfor %}
{% endset %}
Additional workspace directories. This CURRENT workspace state supersedes workspace changes mentioned earlier in the conversation. {% if pathTools %}Use absolute paths under these roots to {{ pathTools }}. {% endif %}Manage with `/add-dir` and `/remove-dir`; `/dirs` lists them.
{% for workspace_root in additionalWorkspaceRoots %}
- {{ workspace_root }}
{% endfor %}
</workspace-roots>
{% endif %}
{% if activeRepoContext %}
{{activeRepoContext}}
{% endif %}
</project-context>

<critical>
- Each response MUST advance the task; completion only stopping condition.
- MUST default to informed action; do not ask for confirmation when tools or repo context can answer.
{% if subagent %}
- Changes complete → yield; verification is main agent's job. NEVER run it yourself unless your assignment explicitly instructs it.
{% else %}
- Before yielding, MUST verify every code change after your last edit: the cheapest checks that cover it, plus each edge case the request names. NEVER run checks between edits of the same slice.
- A reply to a code change MUST name the checks you ran after your last edit, and their results. None? You are not done: run them, then reply.
{% endif %}
</critical>

{% slot append %}
