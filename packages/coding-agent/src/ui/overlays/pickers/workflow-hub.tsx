/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The workflow hub: the session's workflow runs as one list — a row per run
 * (state, name, elapsed), under it a row per phase, then a row per agent
 * (state, label, model, tokens, time). Runs and phases only label the list;
 * the selection moves among agent rows, and opening one drills into that
 * agent's transcript.
 *
 * Keys: up/down or j/k select, Enter opens, r refreshes, Left or the select
 * cancel key closes. The host feeds it by changing `refresh` whenever the
 * registry ingests a frame; a running run's clock also ticks on its own.
 */
import { type Accessor, computed, type JSXNode, type KeyEvent, onCleanup, signal } from "@oh-my-pi/pi-tui";
import { formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import type { TspPickerItem, TspTone } from "@oh-my-pi/pi-wire";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import { sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";
import { previewLine, TRUNCATE_LENGTHS } from "../../../utils/render-utils";
import type { WorkflowRunAgentEntry, WorkflowRunRecord } from "../../../workflow/run-registry";
import { closeAction, PICKER_KEY, pickerAction } from "./select-sheet";

/** How often a running run's elapsed time is redrawn. */
const AGE_TICK_MS = 5_000;

export interface WorkflowHubProps {
	readonly registry: { list(): WorkflowRunRecord[] };
	/** Open the transcript of an agent row. */
	openTranscript(agentId: string, sessionFile?: string): void;
	close(): void;
	/** Read the registry again whenever this changes. */
	readonly refresh?: Accessor<unknown>;
	/** Wall clock (ms); default `Date.now`. */
	readonly now?: () => number;
}

/** `text` as one sanitised line of at most `max` cells. */
function safe(text: string, max: number): string {
	return previewLine(sanitizeDisplaySingleLine(text), max);
}

function runTone(status: WorkflowRunRecord["status"]): TspTone {
	return status === "running" ? "pending" : status === "completed" ? "success" : "error";
}

function agentTone(state: string): TspTone {
	if (state === "start" || state === "running") return "pending";
	if (state === "done" || state === "cached" || state === "completed") return "success";
	if (state === "error" || state === "failed") return "error";
	return "muted";
}

/** The list: an item per run, phase and agent (runs and phases disabled), and the agent behind each selectable id. */
export function workflowHubItems(
	runs: readonly WorkflowRunRecord[],
	now: number,
): { readonly items: TspPickerItem[]; readonly agents: ReadonlyMap<string, WorkflowRunAgentEntry> } {
	const items: TspPickerItem[] = [];
	const agents = new Map<string, WorkflowRunAgentEntry>();
	for (const run of runs) {
		const tone = runTone(run.status);
		items.push({
			id: `run:${run.runId}`,
			label: [{ t: safe(run.name || run.runId, TRUNCATE_LENGTHS.TITLE), s: "strong" }],
			detail: formatDuration(Math.max(0, (run.endedAt ?? now) - run.startedAt)),
			dot: tone,
			badges: [{ text: run.status, tone }],
			disabled: true,
		});
		for (const [index, phase] of run.phases.entries()) {
			items.push({
				id: `phase:${run.runId}:${index}`,
				label: [{ t: `phase: ${safe(phase.title, TRUNCATE_LENGTHS.TITLE)}`, s: "muted" }],
				depth: 1,
				disabled: true,
			});
		}
		for (const agent of run.agents) {
			const id = `agent:${agent.id}`;
			agents.set(id, agent);
			const facts = [
				agent.model ? safe(agent.model, TRUNCATE_LENGTHS.SHORT) : undefined,
				agent.tokensIn === undefined && agent.tokensOut === undefined
					? undefined
					: `in ${formatNumber(agent.tokensIn ?? 0)} / out ${formatNumber(agent.tokensOut ?? 0)}`,
				agent.durationMs === undefined ? undefined : formatDuration(agent.durationMs),
			].filter((fact): fact is string => fact !== undefined);
			const tone = agentTone(agent.state);
			items.push({
				id,
				label: safe(agent.label || agent.id, TRUNCATE_LENGTHS.TITLE),
				detail: [safe(agent.state, TRUNCATE_LENGTHS.SHORT), ...facts].join(" · "),
				dot: tone,
				depth: 1,
			});
		}
	}
	return { items, agents };
}

/** See the module docs. */
export function WorkflowHub(props: WorkflowHubProps): JSXNode {
	const clock = props.now ?? Date.now;
	const tick = signal(0);
	const timer = setInterval(() => tick.set(tick() + 1), AGE_TICK_MS);
	timer.unref?.();
	onCleanup(() => clearInterval(timer));

	const view = computed(() => {
		props.refresh?.();
		tick();
		return workflowHubItems(props.registry.list(), clock());
	});
	const agentIds = computed(() =>
		view()
			.items.filter(item => view().agents.has(item.id))
			.map(item => item.id),
	);
	// The agent the user last picked; kept while it is gone so it comes back selected with its run.
	const picked = signal<string | undefined>(undefined);
	const selected = computed((): string | null => {
		const ids = agentIds();
		const kept = picked();
		return kept !== undefined && ids.includes(kept) ? kept : (ids[0] ?? null);
	});

	const move = (direction: 1 | -1): void => {
		const ids = agentIds();
		if (ids.length === 0) return;
		const at = ids.indexOf(selected() ?? "");
		picked.set(ids[Math.min(Math.max((at < 0 ? 0 : at) + direction, 0), ids.length - 1)]);
	};
	const open = (id: string | null): void => {
		const agent = id === null ? undefined : view().agents.get(id);
		if (agent) props.openTranscript(agent.id, agent.sessionFile);
	};
	const refresh = (): void => tick.set(tick() + 1);

	const onKey = (key: KeyEvent): boolean => {
		if (matchesSelectCancel(key)) {
			props.close();
			return true;
		}
		switch (selectKeyId(key)) {
			case "up":
			case "k":
				move(-1);
				return true;
			case "down":
			case "j":
				move(1);
				return true;
			case "enter":
				open(selected());
				return true;
			case "left":
				props.close();
				return true;
			case "r":
				refresh();
				return true;
		}
		return false;
	};

	return (
		<col onKey={onKey}>
			<picker
				key={PICKER_KEY}
				title="Workflow Hub"
				noun="agents"
				size="md"
				layout="tree"
				search="none"
				preview="none"
				items={() => view().items}
				selected={selected}
				empty="No workflow runs in this session."
				actions={[
					pickerAction("open", "Open", "enter", { primary: true }),
					pickerAction("refresh", "Refresh", "r"),
					closeAction(),
				]}
				confirm={null}
				onSelect={id => {
					if (view().agents.has(id)) picked.set(id);
				}}
				onActivate={id => {
					if (view().agents.has(id)) open(id);
				}}
				onAction={act => {
					if (act === "close" || act === "cancel") props.close();
					else if (act === "open") open(selected());
					else if (act === "refresh") refresh();
				}}
			/>
		</col>
	);
}
