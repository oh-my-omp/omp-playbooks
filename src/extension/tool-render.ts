import { z } from "@oh-my-pi/omptype/zod";
import type { AgentToolResult, ToolRenderResultOptions } from "@oh-my-pi/pi-coding-agent";
import { type JSX, type JSXNode, jsx, nativeRendering } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { language, tr } from "../../omomp-shared/i18n";
import type { Reply } from "./client";
import type { toolParameters } from "./params";

type Schemas = ReturnType<typeof toolParameters>;
export type ToolName = Exclude<keyof Schemas, "wire">;
type InternalOf<K extends ToolName> = ReturnType<Schemas[K]["toInternal"]>;

const runRow = z.object({
	id: z.string(),
	name: z.string(),
	status: z.enum(["running", "finished"]),
	done: z.number(),
	total: z.number(),
});
const status = z.enum(["todo", "running", "done"]);
const recordKind = z.enum(["update", "result", "failure", "retrospective"]);
const launchKind = z.enum(["prompt", "orchestration"]);

const toolView = z.union([
	z.object({
		tool: z.literal("playbook_open"),
		doc: z.string(),
		blocks: z.array(z.string()).optional(),
		runs: z.array(runRow).optional(),
	}),
	z.object({
		tool: z.literal("playbook_edit_content"),
		run: z.string().optional(),
		block: z.string(),
		title: z.string().optional(),
		change: z
			.union([
				z.object({ kind: z.literal("write") }),
				z.object({ kind: z.literal("panel"), panel: z.string() }),
				z.object({ kind: z.literal("replace") }),
			])
			.optional(),
	}),
	z.object({
		tool: z.literal("playbook_edit_structure"),
		run: z.string().optional(),
		change: z.union([
			z.object({
				kind: z.literal("add"),
				blockKind: z.enum(["task", "design"]),
				title: z.string(),
				after: z.string().optional(),
				atTop: z.boolean(),
				block: z.string().optional(),
				agent: z.string().optional(),
				isolated: z.boolean().optional(),
			}),
			z.object({ kind: z.literal("move"), block: z.string(), after: z.string().nullable() }),
			z.object({ kind: z.literal("remove"), block: z.string() }),
			z.object({
				kind: z.literal("meta"),
				block: z.string(),
				agent: z.string().nullable().optional(),
				isolated: z.boolean().nullable().optional(),
				status: status.optional(),
				tracked: z.boolean().optional(),
			}),
		]),
	}),
	z.object({
		tool: z.literal("playbook_compile"),
		run: z.string().optional(),
		blocks: z.array(z.string()).optional(),
		targets: z.array(z.string()).optional(),
		fetched: z.array(z.object({ target: z.string(), ok: z.boolean() })).optional(),
		compiled: z
			.union([
				z.object({ kind: z.literal("ok"), text: z.string(), sources: z.number() }),
				z.object({ kind: z.literal("error"), error: z.string() }),
			])
			.optional(),
	}),
	z.object({
		tool: z.literal("playbook_check"),
		run: z.string().optional(),
		blocks: z.array(z.string()).optional(),
		version: z.string(),
		report: z.union([
			z.object({ kind: z.literal("judge_unavailable") }),
			z.object({ kind: z.literal("answers"), questions: z.number(), failing: z.number() }),
		]),
	}),
	z.object({
		tool: z.literal("playbook_run"),
		change: z.union([
			z.object({ kind: z.literal("start"), name: z.string(), updateEvery: z.number().optional(), run: z.string().optional() }),
			z.object({ kind: z.literal("finish"), run: z.string() }),
		]),
	}),
	z.object({
		tool: z.literal("playbook_timeline"),
		run: z.string().optional(),
		change: z.union([
			z.object({ kind: z.literal("snooze"), seconds: z.number(), due: z.number().optional() }),
			z.object({
				kind: z.literal("post"),
				recordKind,
				text: z.string(),
				block: z.string().optional(),
				launch: z.string().optional(),
				next: z.number().optional(),
				seq: z.number().optional(),
			}),
		]),
	}),
	z.object({
		tool: z.literal("playbook_launch"),
		run: z.string().optional(),
		change: z.union([
			z.object({
				kind: z.literal("launch"),
				blocks: z.array(z.string()),
				launch: z.string().optional(),
				launchKind: launchKind.optional(),
				text: z.string().optional(),
			}),
			z.object({ kind: z.literal("bind"), launch: z.string(), agent: z.string() }),
			z.object({ kind: z.literal("rebase"), launch: z.string(), baseline: z.string().optional() }),
			z.object({ kind: z.literal("close"), launch: z.string() }),
		]),
	}),
]);

const outcome = z.union([
	z.object({ kind: z.literal("done") }),
	z.object({ kind: z.literal("failed"), code: z.string(), message: z.string() }),
]);

const toolDetails = z.object({ view: toolView.optional(), outcome });

export type ToolView = z.infer<typeof toolView>;
type Outcome = z.infer<typeof outcome>;
export type PlaybookToolDetails = z.infer<typeof toolDetails>;

const helloResult = z.object({ blocks: z.array(z.string()), runs: z.array(runRow) });
const insertedResult = z.object({ block: z.string() });
const fetchedResult = z.object({ fetched: z.array(z.object({ target: z.string(), ok: z.boolean() })) });
const compiledResult = z.union([
	z.object({ kind: z.literal("Ok"), text: z.string(), sources: z.array(z.unknown()) }),
	z.object({ kind: z.literal("Err"), error: z.object({ kind: z.string() }) }),
]);
const startedResult = z.object({ run: z.string() });
const postedResult = z.object({ seq: z.number() });
const snoozedResult = z.object({ due: z.number() });
const launchedResult = z.object({ launch: z.string(), kind: launchKind, text: z.string() });
const rebasedResult = z.object({ baseline: z.string() });

function read<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T | undefined {
	const parsed = schema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

function scoped(run: string | undefined): { run?: string } {
	return run === undefined ? {} : { run };
}

function compiledView(value: unknown): Extract<ToolView, { tool: "playbook_compile" }>["compiled"] {
	const compiled = read(compiledResult, value);
	if (compiled === undefined) return undefined;
	return compiled.kind === "Ok"
		? { kind: "ok", text: compiled.text, sources: compiled.sources.length }
		: { kind: "error", error: compiled.error.kind };
}

export const toolViews: { readonly [K in ToolName]: (params: InternalOf<K>, result: unknown) => ToolView } = {
	playbook_open: (params, result) => {
		const hello = read(helloResult, result);
		return {
			tool: "playbook_open",
			doc: params.doc,
			...(hello !== undefined ? { blocks: hello.blocks, runs: hello.runs } : {}),
		};
	},
	playbook_edit_content: (params) => ({
		tool: "playbook_edit_content",
		...scoped(params.run),
		block: params.block,
		...(params.title !== undefined ? { title: params.title } : {}),
		...(params.change === undefined
			? {}
			: {
					change: params.change.kind === "panel" ? { kind: "panel" as const, panel: params.change.panel } : { kind: params.change.kind },
				}),
	}),
	playbook_edit_structure: (params, result) => {
		const base = { tool: "playbook_edit_structure" as const, ...scoped(params.run) };
		switch (params.kind) {
			case "insert_task":
			case "insert_design": {
				const inserted = read(insertedResult, result);
				return {
					...base,
					change: {
						kind: "add",
						blockKind: params.kind === "insert_task" ? "task" : "design",
						title: params.title,
						...(params.after !== undefined ? { after: params.after } : {}),
						atTop: params.at_top === true,
						...(inserted !== undefined ? { block: inserted.block } : {}),
						...(params.kind === "insert_task" && params.agent !== undefined ? { agent: params.agent } : {}),
						...(params.kind === "insert_task" && params.isolated !== undefined ? { isolated: params.isolated } : {}),
					},
				};
			}
			case "move":
				return { ...base, change: { kind: "move", block: params.block, after: params.after } };
			case "delete":
				return { ...base, change: { kind: "remove", block: params.block } };
			case "meta":
				return {
					...base,
					change: {
						kind: "meta",
						block: params.block,
						...(params.agent !== undefined ? { agent: params.agent } : {}),
						...(params.isolated !== undefined ? { isolated: params.isolated } : {}),
						...(params.status !== undefined ? { status: params.status } : {}),
						...(params.tracked !== undefined ? { tracked: params.tracked } : {}),
					},
				};
			default: {
				const unreachable: never = params;
				return unreachable;
			}
		}
	},
	playbook_compile: (params, result) => {
		const base = { tool: "playbook_compile" as const, ...scoped(params.run) };
		switch (params.kind) {
			case "compile": {
				const compiled = compiledView(result);
				return { ...base, blocks: [...params.blocks], ...(compiled !== undefined ? { compiled } : {}) };
			}
			case "refetch": {
				const fetched = read(fetchedResult, result);
				return { ...base, targets: [...params.targets], ...(fetched !== undefined ? { fetched: fetched.fetched } : {}) };
			}
			case "refetch_and_compile": {
				const compiled = compiledView(result);
				return {
					...base,
					blocks: [...params.blocks],
					targets: [...params.targets],
					...(compiled !== undefined ? { compiled } : {}),
				};
			}
			default: {
				const unreachable: never = params;
				return unreachable;
			}
		}
	},
	playbook_check: (params) => ({
		tool: "playbook_check",
		...scoped(params.run),
		...(params.blocks !== undefined ? { blocks: [...params.blocks] } : {}),
		version: params.version,
		report:
			params.result.kind === "judge_unavailable"
				? { kind: "judge_unavailable" }
				: {
						kind: "answers",
						questions: Object.keys(params.result.answers).length,
						failing: Object.values(params.result.answers).filter((value) => value >= 0.5).length,
					},
	}),
	playbook_run: (params, result) => {
		if (params.kind === "finish") return { tool: "playbook_run", change: { kind: "finish", run: params.run } };
		const started = read(startedResult, result);
		return {
			tool: "playbook_run",
			change: {
				kind: "start",
				name: params.name,
				...(params.update_every !== undefined ? { updateEvery: params.update_every } : {}),
				...(started !== undefined ? { run: started.run } : {}),
			},
		};
	},
	playbook_timeline: (params, result) => {
		if (params.kind === "snooze") {
			const snoozed = read(snoozedResult, result);
			return {
				tool: "playbook_timeline",
				run: params.run,
				change: { kind: "snooze", seconds: params.after, ...(snoozed !== undefined ? { due: snoozed.due } : {}) },
			};
		}
		const posted = read(postedResult, result);
		return {
			tool: "playbook_timeline",
			...scoped(params.run),
			change: {
				kind: "post",
				recordKind: params.recordKind,
				text: params.text,
				...(params.block !== undefined ? { block: params.block } : {}),
				...(params.launch !== undefined ? { launch: params.launch } : {}),
				...(params.next !== undefined ? { next: params.next } : {}),
				...(posted !== undefined ? { seq: posted.seq } : {}),
			},
		};
	},
	playbook_launch: (params, result) => {
		switch (params.kind) {
			case "launch": {
				const launched = read(launchedResult, result);
				return {
					tool: "playbook_launch",
					...scoped(params.run),
					change: {
						kind: "launch",
						blocks: [...params.blocks],
						...(launched !== undefined ? { launch: launched.launch, launchKind: launched.kind, text: launched.text } : {}),
					},
				};
			}
			case "bind":
				return { tool: "playbook_launch", change: { kind: "bind", launch: params.launch, agent: params.agent } };
			case "rebase": {
				const rebased = read(rebasedResult, result);
				return {
					tool: "playbook_launch",
					change: { kind: "rebase", launch: params.launch, ...(rebased !== undefined ? { baseline: rebased.baseline } : {}) },
				};
			}
			case "close":
				return { tool: "playbook_launch", change: { kind: "close", launch: params.launch } };
			default: {
				const unreachable: never = params;
				return unreachable;
			}
		}
	},
};

export function toolDetailsOf(view: ToolView | undefined, reply: Reply): PlaybookToolDetails {
	return {
		...(view !== undefined ? { view } : {}),
		outcome: reply.ok ? { kind: "done" } : { kind: "failed", code: reply.error.code, message: reply.error.message },
	};
}

export function toolLabel(name: ToolName): string {
	switch (name) {
		case "playbook_open":
			return tr("Playbook: open", "Playbook: 打开");
		case "playbook_edit_content":
			return tr("Playbook: edit content", "Playbook: 编辑内容");
		case "playbook_edit_structure":
			return tr("Playbook: edit structure", "Playbook: 编辑结构");
		case "playbook_compile":
			return tr("Playbook: compile", "Playbook: 编译");
		case "playbook_check":
			return tr("Playbook: check", "Playbook: 检查");
		case "playbook_run":
			return tr("Playbook: Run", "Playbook: 运行");
		case "playbook_timeline":
			return tr("Playbook: timeline", "Playbook: 时间线");
		case "playbook_launch":
			return tr("Playbook: Launch", "Playbook: 启动");
		default: {
			const unreachable: never = name;
			return unreachable;
		}
	}
}

function node<K extends keyof JSX.IntrinsicElements>(kind: K, props: JSX.IntrinsicElements[K] & Parameters<typeof jsx>[1]): JSXNode {
	return jsx(kind, props);
}

function clean(text: string): string {
	return replaceTabs(sanitizeText(text));
}

function oneLine(text: string): string {
	return clean(text).replace(/\s+/g, " ").trim();
}

function quoted(text: string): string {
	return `“${oneLine(text)}”`;
}

function recordKindText(kind: z.infer<typeof recordKind>): string {
	switch (kind) {
		case "update":
			return tr("update", "进展");
		case "result":
			return tr("result", "结果");
		case "failure":
			return tr("failure", "失败");
		case "retrospective":
			return tr("retrospective", "复盘");
		default: {
			const unreachable: never = kind;
			return unreachable;
		}
	}
}

function statusText(value: z.infer<typeof status>): string {
	switch (value) {
		case "todo":
			return tr("todo", "待办");
		case "running":
			return tr("running", "进行中");
		case "done":
			return tr("done", "完成");
		default: {
			const unreachable: never = value;
			return unreachable;
		}
	}
}

function launchKindText(kind: z.infer<typeof launchKind>): string {
	return kind === "prompt" ? tr("prompt", "提示词") : tr("orchestration", "编排");
}

function position(after: string | null | undefined, atTop: boolean): string {
	if (atTop || after === null) return tr("top", "顶部");
	return after === undefined ? tr("end", "末尾") : tr(`after ${after}`, `${after} 之后`);
}

function changeText(change: NonNullable<Extract<ToolView, { tool: "playbook_edit_content" }>["change"]>): string {
	switch (change.kind) {
		case "write":
			return tr("text", "正文");
		case "panel":
			return tr(`panel ${change.panel}`, `面板 ${change.panel}`);
		case "replace":
			return tr("find/replace", "查找替换");
		default: {
			const unreachable: never = change;
			return unreachable;
		}
	}
}

function edited(view: Extract<ToolView, { tool: "playbook_edit_content" }>): string[] {
	return [...(view.title !== undefined ? [tr("title", "标题")] : []), ...(view.change !== undefined ? [changeText(view.change)] : [])];
}

function metaChanges(change: Extract<Extract<ToolView, { tool: "playbook_edit_structure" }>["change"], { kind: "meta" }>): string[] {
	return [
		...(change.agent === undefined ? [] : [change.agent === null ? tr("agent cleared", "清除 agent") : `agent ${oneLine(change.agent)}`]),
		...(change.isolated === undefined
			? []
			: [
					change.isolated === null
						? tr("isolation cleared", "清除隔离")
						: change.isolated
							? tr("worktree isolation", "worktree 隔离")
							: tr("no isolation", "不隔离"),
				]),
		...(change.status === undefined ? [] : [statusText(change.status)]),
		...(change.tracked === undefined ? [] : [change.tracked ? tr("tracked", "跟踪") : tr("untracked", "不跟踪")]),
	];
}

function reportText(report: Extract<ToolView, { tool: "playbook_check" }>["report"]): string {
	return report.kind === "judge_unavailable"
		? tr("judge unavailable", "评审不可用")
		: tr(`${report.questions} answers, ${report.failing} failing`, `${report.questions} 个回答，${report.failing} 个未通过`);
}

function summaryOf(view: ToolView): string {
	switch (view.tool) {
		case "playbook_open":
			return oneLine(view.doc);
		case "playbook_edit_content":
			return [view.block, ...edited(view)].join(" · ");
		case "playbook_edit_structure": {
			const change = view.change;
			switch (change.kind) {
				case "add":
					return [
						change.blockKind === "task" ? tr("add task", "添加任务块") : tr("add design", "添加设计块"),
						quoted(change.title),
						position(change.after, change.atTop),
					].join(" ");
				case "move":
					return `${change.block} → ${position(change.after, false)}`;
				case "remove":
					return tr(`remove ${change.block}`, `删除 ${change.block}`);
				case "meta":
					return [change.block, ...metaChanges(change)].join(" · ");
				default: {
					const unreachable: never = change;
					return unreachable;
				}
			}
		}
		case "playbook_compile":
			return view.blocks !== undefined
				? view.blocks.join(", ")
				: tr(`refetch ${view.targets?.length ?? 0} targets`, `重新获取 ${view.targets?.length ?? 0} 个目标`);
		case "playbook_check":
			return [reportText(view.report), view.blocks === undefined ? tr("all blocks", "全部块") : view.blocks.join(", ")].join(" · ");
		case "playbook_run":
			return view.change.kind === "start"
				? tr(`start ${quoted(view.change.name)}`, `开始 ${quoted(view.change.name)}`)
				: tr(`finish ${view.change.run}`, `结束 ${view.change.run}`);
		case "playbook_timeline":
			return view.change.kind === "snooze"
				? tr(`snooze ${view.change.seconds}s`, `推迟 ${view.change.seconds} 秒`)
				: [recordKindText(view.change.recordKind), ...(view.change.block !== undefined ? [view.change.block] : [])].join(" · ");
		case "playbook_launch": {
			const change = view.change;
			switch (change.kind) {
				case "launch":
					return change.blocks.join(", ");
				case "bind":
					return tr(`bind ${change.launch} → ${oneLine(change.agent)}`, `绑定 ${change.launch} → ${oneLine(change.agent)}`);
				case "rebase":
					return tr(`rebase ${change.launch}`, `变基 ${change.launch}`);
				case "close":
					return tr(`close ${change.launch}`, `关闭 ${change.launch}`);
				default: {
					const unreachable: never = change;
					return unreachable;
				}
			}
		}
		default: {
			const unreachable: never = view;
			return unreachable;
		}
	}
}

function runOf(view: ToolView): string | undefined {
	switch (view.tool) {
		case "playbook_open":
			return undefined;
		case "playbook_run":
			return view.change.kind === "finish" ? undefined : view.change.run;
		default:
			return view.run;
	}
}

type HeadStatus = "running" | "done" | "failed";

function glyph(state: HeadStatus): JSXNode {
	switch (state) {
		case "running":
			return node("spinner", {});
		case "done":
			return node("icon", { name: "status.success", tone: "success" });
		case "failed":
			return node("icon", { name: "status.error", tone: "error" });
		default: {
			const unreachable: never = state;
			return unreachable;
		}
	}
}

function headRow(name: ToolName, view: ToolView | undefined, state: HeadStatus | undefined): JSXNode {
	const run = view === undefined ? undefined : runOf(view);
	const summary = view === undefined ? "" : [summaryOf(view), ...(run !== undefined ? [run] : [])].join(" · ");
	return node("row", {
		gap: "sm",
		align: "baseline",
		children: [
			state !== undefined && glyph(state),
			node("text", { spans: [{ s: "toolTitle strong", t: toolLabel(name) }], truncate: "end" }),
			summary !== "" && node("text", { tone: "muted", spans: [{ t: summary }], truncate: "end", grow: 1 }),
		],
	});
}

type Item = { readonly k: string; readonly v: string };

function kv(items: readonly (Item | false)[], tone?: "error"): JSXNode {
	return node("kv", {
		...(tone !== undefined ? { tone } : {}),
		items: items.filter((item): item is Item => item !== false).map((item) => ({ k: item.k, v: item.v })),
	});
}

function runLine(run: string | undefined): Item | false {
	return run !== undefined && { k: tr("Run", "Run"), v: run };
}

function dueText(due: number): string {
	return new Date(due).toLocaleString(language() === "zh" ? "zh-CN" : "en-US");
}

function runsTable(runs: readonly z.infer<typeof runRow>[]): JSXNode {
	return node("table", {
		cols: [
			{ id: "id", head: tr("Run", "Run") },
			{ id: "name", head: tr("Name", "名称"), grow: 1, truncate: "end" },
			{ id: "status", head: tr("Status", "状态") },
			{ id: "progress", head: tr("Progress", "进度"), align: "end" },
		],
		rows: runs.map((run) => ({
			id: run.id,
			cells: {
				id: run.id,
				name: oneLine(run.name),
				status: run.status === "running" ? tr("running", "进行中") : tr("finished", "已结束"),
				progress: `${run.done}/${run.total}`,
			},
		})),
	});
}

function code(text: string): JSXNode {
	return node("code", { text: clean(text), lang: "markdown", wrap: true });
}

function viewBody(view: ToolView, expanded: boolean): JSXNode {
	switch (view.tool) {
		case "playbook_open":
			return [
				kv([
					{ k: tr("Document", "文档"), v: clean(view.doc) },
					view.blocks !== undefined && {
						k: tr("Blocks", "块"),
						v: expanded && view.blocks.length > 0 ? view.blocks.join(", ") : String(view.blocks.length),
					},
					view.runs !== undefined && { k: tr("Runs", "Run"), v: String(view.runs.length) },
				]),
				expanded && view.runs !== undefined && view.runs.length > 0 && runsTable(view.runs),
			];
		case "playbook_edit_content":
			return kv([
				{ k: tr("Block", "块"), v: view.block },
				runLine(view.run),
				view.title !== undefined && { k: tr("Title", "标题"), v: oneLine(view.title) },
				view.change !== undefined && { k: tr("Changed", "修改"), v: changeText(view.change) },
			]);
		case "playbook_edit_structure": {
			const change = view.change;
			switch (change.kind) {
				case "add":
					return kv([
						{ k: tr("Added", "已添加"), v: change.blockKind === "task" ? tr("task block", "任务块") : tr("design block", "设计块") },
						change.block !== undefined && { k: tr("Block", "块"), v: change.block },
						{ k: tr("Title", "标题"), v: oneLine(change.title) },
						{ k: tr("Position", "位置"), v: position(change.after, change.atTop) },
						change.agent !== undefined && { k: tr("Agent", "Agent"), v: oneLine(change.agent) },
						change.isolated !== undefined && {
							k: tr("Isolation", "隔离"),
							v: change.isolated ? tr("worktree", "worktree") : tr("none", "不隔离"),
						},
						runLine(view.run),
					]);
				case "move":
					return kv([
						{ k: tr("Moved", "已移动"), v: change.block },
						{ k: tr("Position", "位置"), v: position(change.after, false) },
						runLine(view.run),
					]);
				case "remove":
					return kv([{ k: tr("Removed", "已删除"), v: change.block }, runLine(view.run)]);
				case "meta":
					return kv([
						{ k: tr("Block", "块"), v: change.block },
						{ k: tr("Changed", "修改"), v: metaChanges(change).join(", ") },
						runLine(view.run),
					]);
				default: {
					const unreachable: never = change;
					return unreachable;
				}
			}
		}
		case "playbook_compile": {
			const compiled = view.compiled;
			return [
				view.fetched !== undefined &&
					node("list", {
						children: view.fetched.map((item) =>
							node("item", {
								key: item.target,
								label: [{ s: "toolOutput", t: oneLine(item.target) }],
								value: [item.ok ? { s: "success", t: tr("fetched", "已获取") } : { s: "error", t: tr("failed", "失败") }],
							}),
						),
					}),
				view.blocks !== undefined &&
					kv(
						[
							{ k: tr("Blocks", "块"), v: view.blocks.join(", ") },
							runLine(view.run),
							compiled?.kind === "ok" && { k: tr("Sources", "引用"), v: String(compiled.sources) },
							compiled?.kind === "error" && { k: tr("Compile error", "编译错误"), v: compiled.error },
						],
						compiled?.kind === "error" ? "error" : undefined,
					),
				expanded && compiled?.kind === "ok" && code(compiled.text),
			];
		}
		case "playbook_check":
			return kv([
				{ k: tr("Verdict", "结论"), v: reportText(view.report) },
				{ k: tr("Blocks", "块"), v: view.blocks === undefined ? tr("all blocks", "全部块") : view.blocks.join(", ") || "—" },
				{ k: tr("Version", "版本"), v: oneLine(view.version) },
				runLine(view.run),
			]);
		case "playbook_run":
			return view.change.kind === "start"
				? kv([
						{ k: tr("Started", "已开始"), v: view.change.run ?? "—" },
						{ k: tr("Name", "名称"), v: oneLine(view.change.name) },
						view.change.updateEvery !== undefined && {
							k: tr("Update every", "更新间隔"),
							v: tr(`${view.change.updateEvery}s`, `${view.change.updateEvery} 秒`),
						},
					])
				: kv([{ k: tr("Finished", "已结束"), v: view.change.run }]);
		case "playbook_timeline": {
			const change = view.change;
			if (change.kind === "snooze")
				return kv([
					runLine(view.run),
					{ k: tr("Snoozed", "已推迟"), v: tr(`${change.seconds}s`, `${change.seconds} 秒`) },
					change.due !== undefined && { k: tr("Next reminder", "下次提醒"), v: dueText(change.due) },
				]);
			return [
				kv([
					{ k: tr("Record", "记录"), v: recordKindText(change.recordKind) },
					change.seq !== undefined && { k: tr("Seq", "序号"), v: String(change.seq) },
					change.block !== undefined && { k: tr("Block", "块"), v: change.block },
					change.launch !== undefined && { k: tr("Launch", "Launch"), v: change.launch },
					change.next !== undefined && { k: tr("Next update", "下次更新"), v: tr(`in ${change.next}s`, `${change.next} 秒后`) },
					runLine(view.run),
				]),
				expanded && node("text", { spans: [{ t: clean(change.text), s: "toolOutput" }], wrap: "word" }),
			];
		}
		case "playbook_launch": {
			const change = view.change;
			switch (change.kind) {
				case "launch":
					return [
						kv([
							change.launch !== undefined && { k: tr("Launch", "Launch"), v: change.launch },
							change.launchKind !== undefined && { k: tr("Kind", "类型"), v: launchKindText(change.launchKind) },
							{ k: tr("Blocks", "块"), v: change.blocks.join(", ") },
							runLine(view.run),
						]),
						expanded && change.text !== undefined && code(change.text),
					];
				case "bind":
					return kv([
						{ k: tr("Launch", "Launch"), v: change.launch },
						{ k: tr("Agent", "Agent"), v: oneLine(change.agent) },
					]);
				case "rebase":
					return [
						kv([{ k: tr("Rebased", "已变基"), v: change.launch }]),
						expanded && change.baseline !== undefined && code(change.baseline),
					];
				case "close":
					return kv([{ k: tr("Closed", "已关闭"), v: change.launch }]);
				default: {
					const unreachable: never = change;
					return unreachable;
				}
			}
		}
		default: {
			const unreachable: never = view;
			return unreachable;
		}
	}
}

function failureBody(failure: Extract<Outcome, { kind: "failed" }>): JSXNode {
	return kv(
		[
			{ k: tr("Error", "错误"), v: oneLine(failure.code) },
			{ k: tr("Reason", "原因"), v: clean(failure.message) },
		],
		"error",
	);
}

export function renderToolCall(name: ToolName, view: ToolView | undefined, options: ToolRenderResultOptions): JSXNode | undefined {
	if (nativeRendering()) return undefined;
	return headRow(name, view, options.isPartial ? "running" : undefined);
}

export function renderToolResult(name: ToolName, result: AgentToolResult<unknown>, options: ToolRenderResultOptions): JSXNode | undefined {
	const native = nativeRendering();
	const parsed = toolDetails.safeParse(result.details);
	if (!parsed.success) return native ? undefined : headRow(name, undefined, result.isError === true ? "failed" : "done");
	const { view, outcome: settled } = parsed.data;
	if (options.isPartial) return native ? undefined : headRow(name, view, "running");
	const body = settled.kind === "failed" ? failureBody(settled) : view === undefined ? undefined : viewBody(view, options.expanded);
	if (native) return body;
	return [headRow(name, view, settled.kind === "failed" ? "failed" : "done"), body];
}
