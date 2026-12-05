import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { z as zod } from "@oh-my-pi/omptype/zod";
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionContext,
	ExtensionTheme,
	ToolDefinition,
	ToolRenderResultOptions,
} from "@oh-my-pi/pi-coding-agent";
import { bridgeValueFromToolResult } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { IpcServer } from "@oh-my-pi/pi-natives";
import { resolveChildren, setNativeRenderingForTest, type UiNode } from "@oh-my-pi/pi-tui";
import { readPluginManifest } from "../omomp-shared/tern-plugin";
import { documentEndpoint, type Request } from "../src/domain/protocol";
import { createPlaybook } from "../src/extension/eval-prelude";
import extension from "../src/extension/index";
import { ensureTernPlugin } from "../src/extension/tern-setup";

type Frame = Request & { readonly id: string };
type Reply = { readonly ok: true; readonly result?: unknown } | { readonly ok: false; readonly code: string; readonly message: string };
type Tool = Omit<ToolDefinition, "parameters"> & { readonly mergeCallAndResult?: boolean };
type Handler = (event: unknown, ctx: ExtensionContext) => unknown | Promise<unknown>;

const THEME = {} as ExtensionTheme;
const COLLAPSED: ToolRenderResultOptions = { expanded: false, isPartial: false };
const EXPANDED: ToolRenderResultOptions = { expanded: true, isPartial: false };
const run = {
	id: "r1",
	name: "Sprint",
	status: "running",
	started_at: 1,
	finished_at: null,
	done: 1,
	total: 3,
	update_due: null,
	update_overdue: false,
	retrospective: false,
};
const block = { id: "b1", kind: "task", title: "Block", body: "Body", status: "todo" };

const cleanup: (() => void | Promise<void>)[] = [];
let ternConfig: string;

beforeAll(async () => {
	ternConfig = await mkdtemp("/tmp/pb-render-tern-");
	process.env.TERN_CONFIG_DIR = ternConfig;
	process.env.TERN_DAEMON_SOCKET = `${ternConfig}/daemon.sock`;
	const plugins = `${ternConfig}/plugins`;
	const manifest = await readPluginManifest(resolve(import.meta.dir, "../tern-plugin"), "omp-playbooks");
	if (!manifest.ok) throw new Error(`tern-plugin manifest: ${JSON.stringify(manifest.error)}`);
	const bin = `${ternConfig}/bin`;
	await Bun.write(
		`${bin}/tern`,
		`#!/bin/sh
case "$2" in
	dir) printf '{\\n  "dir": "${plugins}"\\n}\\n' ;;
	link) mkdir -p '${plugins}'; printf '%s' "$3" > '${plugins}/omp-playbooks.path'; printf '{}\\n' ;;
	list) printf '{"plugins":[{"id":"omp-playbooks","version":"${manifest.value.version}","css":"","status":"ready"}]}\\n' ;;
	reload) printf '{}\\n' ;;
esac
`,
	);
	await chmod(`${bin}/tern`, 0o755);
	const path = process.env.PATH;
	process.env.PATH = `${bin}:${path ?? ""}`;
	try {
		await ensureTernPlugin();
	} finally {
		if (path === undefined) delete process.env.PATH;
		else process.env.PATH = path;
	}
});

afterAll(() => rm(ternConfig, { recursive: true, force: true }));

afterEach(async () => {
	setNativeRenderingForTest(false);
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function session(answer: (frame: Frame) => Reply) {
	const pane = process.env.TERN_PANE;
	process.env.TERN_PANE = String(900_000_000 + Math.floor(Math.random() * 99_999_999));
	cleanup.push(() => {
		if (pane === undefined) delete process.env.TERN_PANE;
		else process.env.TERN_PANE = pane;
	});
	const dir = await mkdtemp("/tmp/pb-render-");
	cleanup.push(() => rm(dir, { recursive: true, force: true }));
	const doc = `${dir}/book.yaml`;
	await Bun.write(doc, "title: Book\nblocks: []\n");
	const server = await IpcServer.listen(documentEndpoint(await realpath(doc)), { framing: "lines" }, (connection) => {
		connection.start(
			(line) => {
				const frame = JSON.parse(line) as Frame;
				const reply =
					frame.op === "hello"
						? ({ ok: true, result: { blocks: ["b1"], runs: [run], pane: "document-pane" } } as const)
						: frame.op === "lock"
							? ({ ok: true, result: { block } } as const)
							: answer(frame);
				connection.send(
					JSON.stringify(
						reply.ok
							? { id: frame.id, ok: true, result: reply.result }
							: { id: frame.id, ok: false, error: { code: reply.code, message: reply.message } },
					),
				);
			},
			() => {},
		);
	});
	cleanup.push(() => server.close());
	const tools = new Map<string, Tool>();
	const handlers = new Map<string, Handler>();
	const ctx = {
		agent: { kind: "main" },
		sessionManager: { getSessionId: () => "session-render", getBranch: () => [] },
		isIdle: () => true,
		abort: () => {},
		ui: { notify: () => {}, select: async () => undefined },
	} as unknown as ExtensionContext;
	const api = {
		zod,
		registerTool: (value: Tool) => {
			tools.set(value.name, value);
		},
		getAllTools: () => [],
		on: (event: string, handler: Handler) => {
			handlers.set(event, handler);
		},
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: () => {},
		logger: { warn: () => {} },
	} as unknown as ExtensionAPI;
	await extension(api);
	await handlers.get("session_start")?.({}, ctx);
	cleanup.push(async () => {
		await handlers.get("session_shutdown")?.({}, ctx);
	});
	const tool = (name: string): Tool => {
		const found = tools.get(name);
		if (found === undefined) throw new Error(`${name} is not registered`);
		return found;
	};
	const execute = (name: string, params: Record<string, unknown>): Promise<AgentToolResult<unknown>> =>
		tool(name).execute("call", { doc, ...params }, undefined, undefined, ctx);
	await execute("playbook_open", {});
	return { doc, tool, execute };
}

function nodes(value: unknown): readonly UiNode[] {
	return resolveChildren(value)();
}

function nodesIn(value: unknown): UiNode[] {
	return nodes(value).flatMap((node) => [node, ...nodesIn(node.children())]);
}

function propsOf(node: UiNode | undefined): Record<string, unknown> {
	if (node === undefined) throw new Error("no node");
	return node.props() as Record<string, unknown>;
}

function kvItems(value: unknown): readonly { k: unknown; v: unknown }[] {
	return nodesIn(value)
		.filter((node) => node.kind === "kv")
		.flatMap((node) => propsOf(node).items as readonly { k: unknown; v: unknown }[]);
}

function headParts(row: UiNode | undefined): {
	glyph?: { kind: string; name?: unknown; tone?: unknown };
	label: unknown;
	summary?: unknown;
} {
	if (row?.kind !== "row") throw new Error(`expected a head row, got ${row?.kind}`);
	const children = nodes(row.children());
	const texts = children.filter((child) => child.kind === "text");
	const glyph = children.find((child) => child.kind === "icon" || child.kind === "spinner");
	const summary = texts[1] === undefined ? undefined : propsOf(texts[1]);
	return {
		...(glyph === undefined ? {} : { glyph: { kind: glyph.kind, name: propsOf(glyph).name, tone: propsOf(glyph).tone } }),
		label: propsOf(texts[0]).spans,
		...(summary === undefined ? {} : { summary: { spans: summary.spans, tone: summary.tone } }),
	};
}

const toolCases: readonly {
	readonly tool: string;
	readonly label: string;
	readonly params: Record<string, unknown>;
	readonly op: Request["op"];
	readonly result: unknown;
	readonly summary: string;
	readonly items: readonly { k: string; v: string }[];
}[] = [
	{
		tool: "playbook_edit_content",
		label: "Playbook: 编辑内容",
		params: { run: "r1", block: "b1", title: "Renamed" },
		op: "set",
		result: null,
		summary: "b1 · 标题 · r1",
		items: [
			{ k: "块", v: "b1" },
			{ k: "Run", v: "r1" },
			{ k: "标题", v: "Renamed" },
		],
	},
	{
		tool: "playbook_edit_structure",
		label: "Playbook: 编辑结构",
		params: { add: { title: "New", body: "Do", after: "b1" } },
		op: "insert",
		result: { block: "b2" },
		summary: "添加任务块 “New” b1 之后",
		items: [
			{ k: "已添加", v: "任务块" },
			{ k: "块", v: "b2" },
			{ k: "标题", v: "New" },
			{ k: "位置", v: "b1 之后" },
		],
	},
	{
		tool: "playbook_compile",
		label: "Playbook: 编译",
		params: { blocks: ["b1"] },
		op: "compile",
		result: { kind: "Ok", text: "Compiled prompt", sources: [] },
		summary: "b1",
		items: [
			{ k: "块", v: "b1" },
			{ k: "引用", v: "0" },
		],
	},
	{
		tool: "playbook_check",
		label: "Playbook: 检查",
		params: { blocks: ["b1"], version: "v1", result: "fail" },
		op: "report",
		result: null,
		summary: "1 个回答，1 个未通过 · b1",
		items: [
			{ k: "结论", v: "1 个回答，1 个未通过" },
			{ k: "块", v: "b1" },
			{ k: "版本", v: "v1" },
		],
	},
	{
		tool: "playbook_run",
		label: "Playbook: 运行",
		params: { start_name: "Sprint" },
		op: "start_run",
		result: { run: "r2" },
		summary: "开始 “Sprint” · r2",
		items: [
			{ k: "已开始", v: "r2" },
			{ k: "名称", v: "Sprint" },
		],
	},
	{
		tool: "playbook_timeline",
		label: "Playbook: 时间线",
		params: { kind: "update", text: "Halfway", block: "b1" },
		op: "post",
		result: { seq: 7 },
		summary: "进展 · b1",
		items: [
			{ k: "记录", v: "进展" },
			{ k: "序号", v: "7" },
			{ k: "块", v: "b1" },
		],
	},
	{
		tool: "playbook_launch",
		label: "Playbook: 启动",
		params: { blocks: ["b1"] },
		op: "launch",
		result: { launch: "l1", kind: "prompt", text: "Launch prompt" },
		summary: "b1",
		items: [
			{ k: "Launch", v: "l1" },
			{ k: "类型", v: "提示词" },
			{ k: "块", v: "b1" },
		],
	},
];

for (const item of toolCases) {
	test(`${item.tool} draws its head row and a kv body from details in the terminal, only the body in Tern`, async () => {
		const s = await session((frame) => ({ ok: true, result: frame.op === item.op ? item.result : null }));
		const tool = s.tool(item.tool);
		expect(tool.mergeCallAndResult).toBe(true);
		const result = await s.execute(item.tool, item.params);
		expect(result.isError).toBe(false);

		const terminal = nodes(tool.renderResult?.(result, COLLAPSED, THEME));
		expect(headParts(terminal[0])).toEqual({
			glyph: { kind: "icon", name: "status.success", tone: "success" },
			label: [{ s: "toolTitle strong", t: item.label }],
			summary: { spans: [{ t: item.summary }], tone: "muted" },
		});
		expect(kvItems(terminal.slice(1))).toEqual(item.items);

		setNativeRenderingForTest(true);
		const native = nodes(tool.renderResult?.(result, COLLAPSED, THEME));
		expect(native.some((node) => node.kind === "row")).toBe(false);
		expect(kvItems(native)).toEqual(item.items);
		expect(tool.renderCall?.({ doc: s.doc, ...item.params }, { expanded: false, isPartial: true }, THEME)).toBeUndefined();
	});
}

test("playbook_open shows document, block and Run counts collapsed and lists the Runs in a table expanded", async () => {
	const s = await session(() => ({ ok: true, result: null }));
	const tool = s.tool("playbook_open");
	const result = await s.execute("playbook_open", {});
	setNativeRenderingForTest(true);
	expect(kvItems(tool.renderResult?.(result, COLLAPSED, THEME))).toEqual([
		{ k: "文档", v: s.doc },
		{ k: "块", v: "1" },
		{ k: "Run", v: "1" },
	]);
	const expanded = nodesIn(tool.renderResult?.(result, EXPANDED, THEME));
	const table = expanded.find((node) => node.kind === "table");
	expect(propsOf(table).rows).toEqual([{ id: "r1", cells: { id: "r1", name: "Sprint", status: "进行中", progress: "1/3" } }]);
});

test("a compiled or launched prompt appears as a code node only when the card is expanded", async () => {
	const s = await session((frame) => ({
		ok: true,
		result:
			frame.op === "compile"
				? { kind: "Ok", text: "Compiled\tprompt\u0007", sources: [{}] }
				: { launch: "l3", kind: "orchestration", text: "return 1" },
	}));
	for (const [name, params, text] of [
		["playbook_compile", { blocks: ["b1"] }, "Compiled   prompt"],
		["playbook_launch", { blocks: ["b1"] }, "return 1"],
	] as const) {
		const result = await s.execute(name, params);
		const tool = s.tool(name);
		expect(nodesIn(tool.renderResult?.(result, COLLAPSED, THEME)).some((node) => node.kind === "code")).toBe(false);
		const code = nodesIn(tool.renderResult?.(result, EXPANDED, THEME)).find((node) => node.kind === "code");
		expect(propsOf(code).text).toBe(text);
	}
});

test("a refused call shows the error code and reason in an error-toned kv under a failed head row", async () => {
	const s = await session(() => ({ ok: false, code: "UnknownBlock", message: "Block b9 does not exist" }));
	const tool = s.tool("playbook_compile");
	const result = await s.execute("playbook_compile", { blocks: ["b9"] });
	expect(result.isError).toBe(true);
	const terminal = nodes(tool.renderResult?.(result, COLLAPSED, THEME));
	expect(headParts(terminal[0]).glyph).toEqual({ kind: "icon", name: "status.error", tone: "error" });
	const kv = nodesIn(terminal.slice(1)).find((node) => node.kind === "kv");
	expect(propsOf(kv).tone).toBe("error");
	expect(propsOf(kv).items).toEqual([
		{ k: "错误", v: "UnknownBlock" },
		{ k: "原因", v: "Block b9 does not exist" },
	]);
});

test("the pending call draws a spinner head row in the terminal and nothing in Tern; arguments still streaming give the label alone", async () => {
	const s = await session(() => ({ ok: true, result: null }));
	const tool = s.tool("playbook_timeline");
	const pending = { expanded: false, isPartial: true };
	expect(headParts(nodes(tool.renderCall?.({ run: "r1", snooze_seconds: 60 }, pending, THEME))[0])).toEqual({
		glyph: { kind: "spinner", name: undefined, tone: undefined },
		label: [{ s: "toolTitle strong", t: "Playbook: 时间线" }],
		summary: { spans: [{ t: "推迟 60 秒 · r1" }], tone: "muted" },
	});
	expect(headParts(nodes(tool.renderCall?.({ kind: "update" }, pending, THEME))[0])).toEqual({
		glyph: { kind: "spinner", name: undefined, tone: undefined },
		label: [{ s: "toolTitle strong", t: "Playbook: 时间线" }],
	});
	setNativeRenderingForTest(true);
	expect(tool.renderCall?.({ run: "r1", snooze_seconds: 60 }, pending, THEME)).toBeUndefined();
});

test("a check that inspected no blocks says so in the head and body instead of leaving an empty segment", async () => {
	const s = await session(() => ({ ok: true, result: null }));
	const tool = s.tool("playbook_check");
	const result = await s.execute("playbook_check", { run: "r1", no_blocks: true, version: "v1", result: "judge_unavailable" });
	expect(result.isError).toBe(false);
	const terminal = nodes(tool.renderResult?.(result, COLLAPSED, THEME));
	expect(headParts(terminal[0]).summary).toEqual({ spans: [{ t: "评审不可用 · 无块 · r1" }], tone: "muted" });
	expect(kvItems(terminal.slice(1))).toContainEqual({ k: "块", v: "无块" });
});

test("eval helpers read a playbook tool result as the host eval bridge hands it over, details and all", async () => {
	const s = await session((frame) => ({
		ok: true,
		result: frame.op === "launch" ? { launch: "l4", kind: "prompt", text: "Frozen prompt" } : null,
	}));
	const bridged = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
		const result = await s.execute(name, args);
		return bridgeValueFromToolResult(name, args, result);
	};
	expect(await bridged("playbook_launch", { blocks: ["b1"] })).toMatchObject({ text: expect.any(String), details: expect.any(Object) });
	const started: string[] = [];
	const playbook = createPlaybook({
		doc: s.doc,
		tool: { playbook_launch: (args) => bridged("playbook_launch", args) },
		agent: async (prompt) => {
			started.push(prompt);
			return { id: "worker-4", cancel: async () => {}, wait: async () => "OK" };
		},
	});
	const worker = await playbook.agent({ blocks: ["b1"] });
	expect({ launch: worker.launch, id: worker.id, started }).toEqual({ launch: "l4", id: "worker-4", started: ["Frozen prompt"] });
});

test("a result without details (a session recorded before render hooks) keeps the generic card in Tern", async () => {
	const s = await session(() => ({ ok: true, result: null }));
	const tool = s.tool("playbook_check");
	const legacy: AgentToolResult<unknown> = { content: [{ type: "text", text: "null" }] };
	setNativeRenderingForTest(true);
	expect(tool.renderResult?.(legacy, COLLAPSED, THEME)).toBeUndefined();
});
