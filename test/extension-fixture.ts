import { afterEach, beforeEach } from "bun:test";
import { existsSync, watch } from "node:fs";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { dirname } from "node:path";
import * as zod from "@oh-my-pi/omptype/zod";
import {
	type AgentToolResult,
	type EvalToolParams,
	type ExtensionAgentIdentity,
	type ExtensionCommandContext,
	type ExtensionContext,
	type ExtensionUIContext,
	type MessageRenderer,
	type SessionEntry,
	SessionManager,
	type SessionMessageEntry,
	type SourceInfo,
	type ToolCallEventResult,
	type ToolDefinition,
	type ToolInfo,
} from "@oh-my-pi/pi-coding-agent";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { defaultFormData, type HtmlFormData } from "@oh-my-pi/pi-coding-agent/tools/html-form/data";
import { parseHtmlForm, spansText } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { type IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { stubExtensionApi, stubExtensionContext, UnstubbedHostMember } from "../omomp-shared/host-stub";
import { documentEndpoint, type EventPayload, type Request } from "../src/domain/protocol";
import extension from "../src/extension/index";
import { isolateTern } from "./fake-tern";

export const summary = {
	id: "r1",
	name: "Run",
	status: "running",
	started_at: 1,
	finished_at: null,
	done: 0,
	total: 1,
	update_due: null,
	update_overdue: false,
	retrospective: false,
};
export const block = { id: "b1", kind: "task", title: "Block", body: "Body", status: "todo" };
export const designBlock = {
	id: "b3",
	kind: "design",
	title: "Design",
	requirement: "Human requirement",
	design: "```js\nreturn 42;\n```",
	status: "todo",
};
export const builtinTask: ToolInfo = {
	name: "task",
	description: "Spawn subagents.\n# Available Agents\n- `task:low`: Lowest tier\n- `task:mid`: Mid tier\n# Delegation",
	parameters: {},
	sourceInfo: { source: "builtin", path: "<builtin:task>", scope: "temporary", origin: "package" },
};
const EXTENSION_SOURCE: SourceInfo = { path: "<extension:omp-playbooks>", source: "extension", scope: "temporary", origin: "package" };

export type Frame = Request & { readonly id: string };
type Cleanup = () => void | Promise<void>;
const cleanup: Cleanup[] = [];
let pane = "";

export function onCleanup(fn: Cleanup): void {
	cleanup.push(fn);
}

export function registerCleanup(): void {
	afterEach(async () => {
		for (const fn of cleanup.splice(0).reverse()) await fn();
	});
}

export function registerExtensionEnvironment(): void {
	isolateTern();
	beforeEach(() => {
		const original = { PATH: process.env.PATH, TERN_PANE: process.env.TERN_PANE };
		pane = String(900_000_000 + Math.floor(Math.random() * 99_999_999));
		process.env.TERN_PANE = pane;
		cleanup.push(() => {
			for (const key of ["PATH", "TERN_PANE"] as const) {
				const value = original[key];
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		});
	});
	registerCleanup();
}

export function coordinatorPane(): string {
	return pane;
}

export function withLanguage(value: "en" | "zh"): void {
	const previous = process.env.OMOMP_LANG;
	process.env.OMOMP_LANG = value;
	cleanup.push(() => {
		if (previous === undefined) delete process.env.OMOMP_LANG;
		else process.env.OMOMP_LANG = previous;
	});
}

export async function temporaryDirectory(): Promise<string> {
	const dir = await mkdtemp("/tmp/pb-ext-");
	cleanup.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

export function respond(connection: IpcConnection, frame: Frame, result?: unknown): void {
	connection.send(JSON.stringify({ id: frame.id, ok: true, result }));
}

export function refuse(connection: IpcConnection, frame: Frame, error: { code: string; message: string; detail?: unknown }): void {
	connection.send(JSON.stringify({ id: frame.id, ok: false, error }));
}

export async function service(servicePane: string | undefined = "document-pane", existingDoc?: string) {
	const doc = existingDoc ?? `${await temporaryDirectory()}/book.yaml`;
	if (!existingDoc) await Bun.write(doc, "title: Book\nblocks: []\n");
	const endpoint = documentEndpoint(await realpath(doc));
	const frames: Frame[] = [];
	const connections: IpcConnection[] = [];
	const closings = new Map<IpcConnection, Promise<void>>();
	const received = new Map<Request["op"], ((frame: Frame) => void)[]>();
	let handler = (frame: Frame, connection: IpcConnection): void => {
		const result =
			frame.op === "hello"
				? { blocks: ["b1"], runs: [summary], ...(servicePane ? { pane: servicePane } : {}) }
				: frame.op === "lock"
					? { block }
					: frame.op === "runs"
						? { runs: [summary] }
						: frame.op === "read"
							? { title: "Book", blocks: [block] }
							: frame.op === "post"
								? { seq: 7 }
								: undefined;
		respond(connection, frame, result);
	};
	const server = await IpcServer.listen(endpoint, { framing: "lines" }, (connection) => {
		const closed = Promise.withResolvers<void>();
		closings.set(connection, closed.promise);
		connections.push(connection);
		connection.start(
			(line) => {
				const frame = JSON.parse(line) as Frame;
				frames.push(frame);
				handler(frame, connection);
				for (const resolve of received.get(frame.op) ?? []) resolve(frame);
				received.delete(frame.op);
			},
			() => closed.resolve(),
		);
	});
	let listening = true;
	async function stop(): Promise<void> {
		for (const connection of connections) connection.destroy();
		if (!listening) return;
		listening = false;
		await server.close();
	}
	async function disconnect(): Promise<void> {
		const connection = connections.at(-1)!;
		connection.end();
		await closings.get(connection);
	}
	function nextFrame(op: Request["op"]): Promise<Frame> {
		const next = Promise.withResolvers<Frame>();
		received.set(op, [...(received.get(op) ?? []), next.resolve]);
		return next.promise;
	}
	cleanup.push(stop);
	return {
		doc,
		endpoint,
		frames,
		connections,
		stop,
		disconnect,
		nextFrame,
		ops: (): Request["op"][] => frames.map((frame) => frame.op),
		set handler(value: typeof handler) {
			handler = value;
		},
		push(frame: EventPayload) {
			connections.at(-1)!.send(JSON.stringify(frame));
		},
	};
}

type Message = Extract<SessionMessageEntry["message"], { role: string }>;
type Assistant = Extract<Message, { role: "assistant" }>;
type TextPart = Extract<Assistant["content"][number], { type: "text" | "thinking" }>;
export type Tool = Pick<ToolDefinition, "name" | "description" | "parameters" | "loadMode" | "defaultInactive" | "execute"> & {
	docTopics?: () => Readonly<Record<string, string>>;
};
type CommandOnly = Exclude<keyof ExtensionCommandContext, keyof ExtensionContext>;
export type StoredRenderer = { draw(...args: Parameters<MessageRenderer>): ReturnType<MessageRenderer> };
type ToolCallResult = (Omit<ToolCallEventResult, "input"> & { input?: EvalToolParams }) | undefined;
type Handler = (event: never, ctx: ExtensionContext) => unknown;
const USAGE: Assistant["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
export function entryFields(): Pick<SessionEntry, "parentId" | "timestamp"> {
	return { parentId: null, timestamp: new Date(0).toISOString() };
}
export function userEntry(id: string, content: Extract<Message, { role: "user" }>["content"]): SessionEntry {
	return { type: "message", id, ...entryFields(), message: { role: "user", content, timestamp: 0 } };
}
export function assistantEntry(id: string, content: TextPart[]): SessionEntry {
	return {
		type: "message",
		id,
		...entryFields(),
		message: {
			role: "assistant",
			content,
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage: USAGE,
			stopReason: "stop",
			timestamp: 0,
		},
	};
}
function agentIdentity(kind: ExtensionAgentIdentity["kind"]): ExtensionAgentIdentity {
	return kind === "main" ? { kind, id: "Main", name: "main", depth: 0 } : { kind, id: "0-Task", name: "task", depth: 1 };
}
function unstubbedCommand(member: CommandOnly): () => never {
	return () => {
		throw new UnstubbedHostMember("ExtensionCommandContext", member);
	};
}
export function validate(tool: Tool, params: unknown): unknown {
	const schema = tool.parameters;
	if (typeof schema !== "function") throw new Error(`${tool.name} declares a plain JSON Schema, not an omptype schema`);
	return schema.assert(params);
}
export function resultText(result: AgentToolResult): string {
	const part = result.content[0];
	if (part?.type !== "text") throw new Error("expected a text result");
	return part.text;
}
export type Answer = (html: string) => HtmlFormData;
export async function harness(kind: ExtensionAgentIdentity["kind"] = "main", builtins: readonly ToolInfo[] = []) {
	const tools = new Map<string, Tool>();
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, { handler(args: string, ctx: ExtensionCommandContext): Promise<void> }>();
	const messages: { message: { customType: string; content: string; display: boolean; details?: unknown }; options: unknown }[] = [];
	const renderers = new Map<string, StoredRenderer>();
	const notices: { message: string; type?: string }[] = [];
	const menus: { title: string; options: string[] }[] = [];
	const choices: (string | null | undefined)[] = [];
	const sent = Promise.withResolvers<void>();
	let aborted = 0;
	let idle = true;
	const forms: string[] = [];
	const answers: (Answer | null)[] = [];
	let formHook: ((index: number) => Promise<void>) | undefined;
	const formDialog = async (html: string) => {
		const index = forms.length;
		forms.push(html);
		await formHook?.(index);
		const next = answers.shift();
		return next === null ? undefined : { data: next ? next(html) : defaultFormData(parseHtmlForm(html)) };
	};
	const overrides: Pick<ExtensionUIContext, "select" | "notify" | "formDialog"> = {
		select: async (title, items) => {
			const options = items.map((item) => (typeof item === "string" ? item : item.label));
			menus.push({ title, options });
			const choice = choices.shift();
			return choice === null ? undefined : typeof choice === "string" ? choice : options[0];
		},
		notify: (message, type) => {
			notices.push({ message, type });
		},
		formDialog,
	};
	const ui = Object.assign(
		createNoOpUIContext(() => false),
		overrides,
	);
	let branch: SessionEntry[] = [
		userEntry("user-1", "USER"),
		assistantEntry("assistant-1", [
			{ type: "text", text: "FULL FIRST" },
			{ type: "thinking", thinking: "NO" },
			{ type: "text", text: "FULL SECOND" },
		]),
	];
	const sessionManager = Object.assign(SessionManager.inMemory("/tmp", undefined, { sessionId: "session-test" }), {
		getBranch: () => branch,
	} satisfies Pick<SessionManager, "getBranch">);
	const commandOnly: Pick<ExtensionCommandContext, CommandOnly> = {
		waitForIdle: unstubbedCommand("waitForIdle"),
		newSession: unstubbedCommand("newSession"),
		branch: unstubbedCommand("branch"),
		navigateTree: unstubbedCommand("navigateTree"),
		switchSession: unstubbedCommand("switchSession"),
		reload: unstubbedCommand("reload"),
	};
	const ctx: ExtensionCommandContext = Object.assign(
		stubExtensionContext({
			cwd: "/tmp",
			agent: agentIdentity(kind),
			sessionManager,
			abort: () => {
				aborted++;
			},
			isIdle: () => idle,
			ui,
		}),
		commandOnly,
	);
	const waiting: (() => void)[] = [];
	const warnings: string[] = [];
	const api = stubExtensionApi({
		zod,
		events: new EventBus(),
		registerTool: (value) => {
			tools.set(value.name, value);
		},
		getAllTools: () => [
			...[...tools.values()].map((tool) => ({
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters,
				sourceInfo: EXTENSION_SOURCE,
			})),
			...builtins,
		],
		on: (event: string, handler: Handler) => {
			handlers.set(event, handler);
		},
		registerCommand: (name: string, value: { handler(args: string, ctx: ExtensionCommandContext): Promise<void> }) => {
			commands.set(name, value);
		},
		registerMessageRenderer: (customType, renderer) => {
			renderers.set(customType, { draw: renderer });
		},
		sendMessage: (message, options) => {
			if (
				typeof message === "string" ||
				message.customType === undefined ||
				typeof message.content !== "string" ||
				message.display === undefined
			)
				throw new Error(`the harness records custom messages with text content, not ${JSON.stringify(message)}`);
			messages.push({
				message: { ...message, customType: message.customType, content: message.content, display: message.display },
				options,
			});
			sent.resolve();
			for (const resolve of waiting.splice(0)) resolve();
		},
		logger: {
			...logger,
			warn: (message: string) => {
				warnings.push(message);
			},
		},
	});
	await extension(api);
	let started = false;
	async function event(name: string, payload: unknown = {}): Promise<unknown> {
		if (name === "session_start") started = true;
		return handlers.get(name)?.(payload as never, ctx);
	}
	async function start(): Promise<void> {
		if (!started) await event("session_start");
	}
	cleanup.push(async () => {
		await event("session_shutdown");
	});
	return {
		ctx,
		messages,
		renderers,
		notices,
		menus,
		choices,
		forms,
		answers,
		event,
		tools,
		warnings,
		messageSent: sent.promise,
		get aborted() {
			return aborted;
		},
		get registered() {
			return { tools: [...tools.keys()], commands: [...commands.keys()] };
		},
		set idle(value: boolean) {
			idle = value;
		},
		nextMessage: (): Promise<void> => {
			const next = Promise.withResolvers<void>();
			waiting.push(next.resolve);
			return next.promise;
		},
		set branch(value: SessionEntry[]) {
			branch = value;
		},
		set formHook(value: typeof formHook) {
			formHook = value;
		},
		set hostForms(value: boolean) {
			ui.formDialog = value ? formDialog : undefined;
		},
		execute: async (name: string, params: unknown) => {
			await start();
			return tools.get(name)!.execute("tool", params, undefined, undefined, ctx);
		},
		call: async (input: unknown, toolName = "eval"): Promise<ToolCallResult> => {
			await start();
			return (await event("tool_call", { toolName, input })) as ToolCallResult;
		},
		command: async (name: string, doc = "") => {
			await start();
			return commands.get(name)!.handler(doc, ctx);
		},
	};
}

export async function connected(doc: string, kind: ExtensionAgentIdentity["kind"] = "main", builtins: readonly ToolInfo[] = []) {
	const h = await harness(kind, builtins);
	await h.execute("playbook_open", { doc });
	return h;
}

export function choose(...values: string[]): Answer {
	return (html) => {
		const form = parseHtmlForm(html);
		const data = defaultFormData(form);
		for (const value of values) {
			const field = form.fields.find((item) => item.kind === "choice" && item.options.some((option) => option.value === value));
			if (field?.kind !== "choice") throw new Error(`no option carries ${value}`);
			data[field.name] = value;
		}
		return data;
	};
}
export function optionsOf(html: string, name: string): string[] {
	const field = parseHtmlForm(html).fields.find((item) => item.name === name);
	if (field?.kind !== "choice") throw new Error(`no choice field ${name}`);
	return field.options.map((option) => spansText(option.label));
}
export async function fakeTern(exit = 0, stdout = "") {
	const dir = await temporaryDirectory();
	const capture = `${dir}/args`;
	await Bun.write(
		`${dir}/tern`,
		`#!/bin/sh\nprintf '%s\\n' "$@" >> '${capture}'\nprintf '%s' '${stdout}'\nprintf 'focus failed' >&2\nexit ${exit}\n`,
	);
	await chmod(`${dir}/tern`, 0o755);
	process.env.PATH = `${dir}:${process.env.PATH}`;
	return { capture, args: async () => (await Bun.file(capture).text()).trim().split("\n") };
}
export function fileAppears(path: string): Promise<void> {
	const appeared = Promise.withResolvers<void>();
	const watcher = watch(dirname(path), () => {
		if (existsSync(path)) {
			watcher.close();
			appeared.resolve();
		}
	});
	cleanup.push(() => watcher.close());
	if (existsSync(path)) {
		watcher.close();
		appeared.resolve();
	}
	return appeared.promise;
}
