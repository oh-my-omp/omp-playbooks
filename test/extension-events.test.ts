import { expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { IpcConnection } from "@oh-my-pi/pi-natives";
import { resolveChildren, type UiKind, type UiNode } from "@oh-my-pi/pi-tui";
import { type EventPayload, paneEndpoint } from "../src/domain/protocol";
import {
	block,
	builtinTask,
	connected,
	coordinatorPane,
	designBlock,
	harness,
	onCleanup,
	registerExtensionEnvironment,
	respond,
	type StoredRenderer,
	service,
	summary,
	withLanguage,
} from "./extension-fixture";

registerExtensionEnvironment();

const HEADER = "这是 Playbook 文档服务的通知，不是用户消息";

type SentEvent = { readonly customType: string; readonly content: string; readonly display: boolean; readonly details?: unknown };

function nodesIn(value: unknown): UiNode[] {
	return resolveChildren(value)().flatMap((node) => [node, ...nodesIn(node.children())]);
}

function ofKind<K extends UiKind>(value: unknown, kind: K): UiNode<K>[] {
	return nodesIn(value).filter((node): node is UiNode<K> => node.kind === kind);
}

function renderEvent(renderers: ReadonlyMap<string, StoredRenderer>, message: SentEvent): unknown {
	const renderer = renderers.get("playbook-event");
	if (renderer === undefined) throw new Error("playbook-event has no renderer");
	return renderer.draw({ role: "custom", ...message, details: message.details, timestamp: 0 }, { expanded: false }, undefined as never);
}

function kvOf(section: UiNode<"section">): readonly { k: unknown; v: unknown }[] {
	const [kv] = ofKind(section.children(), "kv");
	if (kv === undefined) throw new Error("section holds no kv");
	return kv.props().items;
}

test("event aside precedes block_changed ack; unrelated interruption is ignored", async () => {
	const s = await service();
	const h = await connected(s.doc);
	let deliveredBeforeAck = false;
	s.handler = (frame, connection) => {
		if (frame.op === "ack") deliveredBeforeAck = h.messages.length === 1;
		respond(connection, frame, frame.op === "runs" ? { runs: [summary] } : undefined);
	};
	const ack = s.nextFrame("ack");
	const data = {
		id: "e1",
		launch: { id: "l1", kind: "prompt", run: "r1" },
		agents: [],
		changed: ["b1"],
		diff: "diff",
		current: { kind: "Ok", text: "new", sources: [] },
	};
	s.push({ event: "block_changed", data } as EventPayload);
	await ack;
	expect(deliveredBeforeAck).toBe(true);
	expect(h.messages[0]!.message.customType).toBe("playbook-event");
	const lines = h.messages[0]!.message.content.split("\n");
	expect(lines).toHaveLength(3);
	expect(lines[0]).toBe(HEADER);
	expect(lines[1]).toContain('playbook_launch --json \'{"rebase_launch":"l1"}\'');
	expect(JSON.parse(lines[2]!)).toEqual({ doc: await realpath(s.doc), event: "block_changed", data });
	expect(h.messages[0]!.options).toEqual({ deliverAs: "aside", triggerTurn: true });
	expect(s.frames.at(-1)).toMatchObject({ op: "ack", args: { event: "e1" } });
	s.push({ event: "interrupted", data: { block: "b1", request: "old" } } as EventPayload);
	await InternalUrlRouter.instance().resolve("playbook://");
	expect(h.aborted).toBe(0);
	expect(h.messages).toHaveLength(1);
});

for (const run of [undefined, "r1"] as const) {
	const scope = run === undefined ? {} : { run };
	const prefix = run === undefined ? "playbook://book.yaml" : `playbook://book.yaml/${run}`;
	const history = `read ${prefix}/revisions?block=b3`;

	test(`revision_requested fetches the submitted ${run === undefined ? "template" : "Run"} prompt before asking the coordinator to revise only the design`, async () => {
		const s = await service();
		const h = await connected(s.doc);
		s.handler = () => {};
		const requested = s.nextFrame("revisions");
		s.push({ event: "revision_requested", data: { ...scope, block: "b3", revision: 5 } } as EventPayload);
		const frame = await requested;
		expect(frame.args).toEqual({ ...scope, block: "b3", after: 4 });
		expect(h.messages).toEqual([]);
		const prompt = "Keep the requirement intact.\nRevise the failure path and label it clearly.";
		respond(s.connections.at(-1)!, frame, {
			revisions: [
				{ seq: 6, at: 20, block: "b3", prompt: "A newer request, not the one submitted" },
				{ seq: 5, at: 10, block: "b3", prompt },
			],
		});
		await h.messageSent;
		expect(s.ops()).toEqual(["hello", "revisions"]);
		expect(h.messages).toHaveLength(1);
		const { message, options } = h.messages[0]!;
		expect(message.customType).toBe("playbook-event");
		expect(message.display).toBe(true);
		expect(options).toEqual({ deliverAs: "aside", triggerTurn: true });
		const lines = message.content.split("\n");
		expect(lines[0]).toBe(HEADER);
		expect(message.content).toContain(prompt);
		expect(message.content).not.toContain("A newer request");
		const instruction = lines.slice(1, -1).join("\n");
		expect(instruction).toContain(`read ${prefix}/b3`);
		expect(instruction).toContain(`需要以前的修改要求时用 \`${history}\`。`);
		expect(instruction).toContain("修订设计");
		expect(instruction).toContain("playbook_edit_content");
		for (const field of ["design", "find", "replace", "panel"]) expect(instruction).toContain(field);
		expect(instruction).toMatch(/不要改\s+requirement/);
		expect(instruction).not.toContain("playbook.run");
		expect(JSON.parse(lines.at(-1)!)).toEqual({
			doc: await realpath(s.doc),
			event: "revision_requested",
			data: { ...scope, block: "b3", revision: 5 },
		});
	});

	test(`revision_requested keeps the ${run === undefined ? "template" : "Run"} document and block scope in the lookup-failure hint`, async () => {
		const s = await service();
		const h = await connected(s.doc);
		s.handler = (frame, connection) => respond(connection, frame, { revisions: [] });
		s.push({ event: "revision_requested", data: { ...scope, block: "b3", revision: 5 } } as EventPayload);
		await h.messageSent;
		expect(s.ops()).toEqual(["hello", "revisions"]);
		expect(h.messages).toHaveLength(1);
		const instruction = h.messages[0]!.message.content.split("\n").slice(1, -1).join("\n");
		expect(instruction).toContain(`（读取失败，用 \`${history}\` 查询）`);
		expect(instruction).toContain(`需要以前的修改要求时用 \`${history}\`。`);
		expect(instruction).not.toContain("<prompt>");
	});
}

for (const orchestration of [false, true]) {
	test(`launch_requested selects ${orchestration ? "orchestration execution" : "prompt subagent execution"} from the requested Run blocks`, async () => {
		const s = await service();
		const h = await connected(s.doc);
		s.handler = (frame, connection) =>
			respond(connection, frame, {
				title: "Run copy",
				blocks: [
					{ ...block, body: orchestration ? "```js\nreturn 42;\n```" : "Prompt" },
					{ ...block, id: "b2", body: "```py\nprint(42)\n```" },
					designBlock,
				],
			});
		s.push({ event: "launch_requested", data: { run: "r1", blocks: ["b1"] } } as EventPayload);
		await h.messageSent;
		expect(s.frames.at(-1)).toMatchObject({ op: "read", args: { run: "r1" } });
		const lines = h.messages[0]!.message.content.split("\n");
		expect(lines).toHaveLength(3);
		expect(lines[0]).toBe(HEADER);
		expect(lines[1]).toContain(orchestration ? "playbook_launch --json '" : "await playbook.run(");
		if (orchestration) expect(lines[1]).toContain('await playbook.exec("l<n>")');
		else {
			expect(lines[1]).not.toContain("playbook_launch");
			expect(lines[1]).toContain("var worker = await playbook.agent(");
			expect(lines[1]).toContain("await playbook.result(worker)");
			expect(lines[1]).not.toContain("已预设");
			expect(lines[1]).toContain('`agent: "<可用的 agent>"`（例如 "task:mid"）');
			expect(lines[1]).not.toContain("<subagent>");
		}
		expect(JSON.parse(lines[2]!)).toEqual({ doc: await realpath(s.doc), event: "launch_requested", data: { run: "r1", blocks: ["b1"] } });
		expect(h.messages[0]!.options).toEqual({ deliverAs: "aside", triggerTurn: true });
	});
}

test("launch_requested does not treat a requested design block as orchestration", async () => {
	const s = await service();
	const h = await connected(s.doc);
	s.handler = (frame, connection) =>
		respond(connection, frame, {
			title: "Run copy",
			blocks: [designBlock, { ...block, body: "```py\nprint(42)\n```" }],
		});
	s.push({ event: "launch_requested", data: { run: "r1", blocks: ["b3"] } } as EventPayload);
	await h.messageSent;
	expect(s.frames.at(-1)).toMatchObject({ op: "read", args: { run: "r1" } });
	const lines = h.messages[0]!.message.content.split("\n");
	expect(lines[1]).toContain("await playbook.run(");
	expect(lines[1]).not.toContain("playbook_launch");
	expect(lines[1]).not.toContain("playbook.exec");
	expect(JSON.parse(lines[2]!)).toEqual({ doc: await realpath(s.doc), event: "launch_requested", data: { run: "r1", blocks: ["b3"] } });
});

test("launch_requested names a single block's preset agent and isolated", async () => {
	const s = await service();
	const h = await connected(s.doc, "main", [builtinTask]);
	s.handler = (frame, connection) =>
		respond(connection, frame, { title: "Run copy", blocks: [{ ...block, body: "Prompt", agent: "task:mid", isolated: true }] });
	s.push({ event: "launch_requested", data: { run: "r1", blocks: ["b1"] } } as EventPayload);
	await h.messageSent;
	const lines = h.messages[0]!.message.content.split("\n");
	expect(lines[1]).toContain('块 b1 已预设 agent: "task:mid" isolated: true，不显式传参时 playbook.agent / playbook.run 自动使用。');
	expect(lines[1]).toContain("playbook.agent({ doc: ");
	expect(lines[1]).toContain(', blocks: ["b1"] })');
	expect(lines[1]).not.toContain("<subagent>");
});

test("launch_requested without a preset agent names the subagents this session can start", async () => {
	const s = await service();
	const h = await connected(s.doc, "main", [builtinTask]);
	s.handler = (frame, connection) =>
		respond(connection, frame, {
			title: "Run copy",
			blocks: [
				{ ...block, body: "Prompt" },
				{ ...block, id: "b2", body: "Second", agent: "task:mid" },
			],
		});
	s.push({ event: "launch_requested", data: { run: "r1", blocks: ["b1", "b2"] } } as EventPayload);
	await h.messageSent;
	const lines = h.messages[0]!.message.content.split("\n");
	const call = `{ doc: ${JSON.stringify(await realpath(s.doc))}, run: "r1", blocks: ["b1","b2"], agent: "<subagent>" }`;
	expect(lines[1]).toContain(`var worker = await playbook.agent(${call})`);
	expect(lines[1]).toContain(`await playbook.run(${call})`);
	expect(lines[1]).toContain('本会话可启动的 subagent 之一："task:low"、"task:mid"。');
	expect(lines[1]).not.toContain("<可用的 agent>");
});

for (const [agents, listed] of [
	[["task:low", "task:mid"], true],
	[["task:mid", "task:mid"], false],
] as const) {
	test(`launch_requested for blocks presetting ${listed ? "different agents" : "the same agent"} ${listed ? "names" : "does not name"} startable subagents`, async () => {
		const s = await service();
		const h = await connected(s.doc, "main", [builtinTask]);
		s.handler = (frame, connection) =>
			respond(connection, frame, {
				title: "Book",
				blocks: [
					{ ...block, body: "Prompt", agent: agents[0] },
					{ ...block, id: "b2", body: "Second", agent: agents[1] },
				],
			});
		s.push({ event: "launch_requested", data: { blocks: ["b1", "b2"] } } as EventPayload);
		await h.messageSent;
		const lines = h.messages[0]!.message.content.split("\n");
		if (listed) {
			expect(lines[1]).toContain('blocks: ["b1","b2"], agent: "<subagent>" })');
			expect(lines[1]).toContain('"task:low"、"task:mid"');
		} else {
			expect(lines[1]).toContain('blocks: ["b1","b2"] })');
			expect(lines[1]).not.toContain("<subagent>");
		}
	});
}

test("launch requests made during a turn wait for its end and arrive as one notice", async () => {
	const s = await service();
	const h = await connected(s.doc);
	const doc = await realpath(s.doc);
	s.handler = (frame, connection) =>
		respond(
			connection,
			frame,
			frame.op === "runs" ? { runs: [summary] } : { title: "Book", blocks: [block, { ...block, id: "b2", body: "Second" }] },
		);
	await h.event("agent_start");
	s.push({ event: "launch_requested", data: { blocks: ["b1"] } } as EventPayload);
	s.push({ event: "launch_requested", data: { run: "r1", blocks: ["b2"] } } as EventPayload);
	await InternalUrlRouter.instance().resolve("playbook://");
	await h.event("agent_end", { messages: [], willContinue: true });
	expect(h.messages).toHaveLength(0);
	h.idle = false;
	await h.event("agent_end", { messages: [] });
	expect(h.messages).toHaveLength(1);
	expect(h.messages[0]!.options).toEqual({ deliverAs: "followUp", triggerTurn: true });
	const lines = h.messages[0]!.message.content.split("\n");
	expect(lines).toHaveLength(6);
	expect(lines[0]).toBe(HEADER);
	expect(lines[1]).toBe("本会话忙碌期间收到 2 个启动请求，按点击顺序合并在这里。它们是各自独立的 Launch，逐个处理：");
	expect(lines[2]).toStartWith(`1. 人请求启动 Playbook 的块 ["b1"]`);
	expect(lines[3]).toStartWith(`2. 人请求启动 Run r1 的块 ["b2"]`);
	expect(lines[3]).toContain(`run: "r1"`);
	expect(lines.slice(4).map((line) => JSON.parse(line))).toEqual([
		{ doc, event: "launch_requested", data: { blocks: ["b1"] } },
		{ doc, event: "launch_requested", data: { run: "r1", blocks: ["b2"] } },
	]);
	h.idle = true;
	const delivered = h.nextMessage();
	s.push({ event: "launch_requested", data: { blocks: ["b2"] } } as EventPayload);
	await delivered;
	expect(h.messages).toHaveLength(2);
	expect(h.messages[1]!.options).toEqual({ deliverAs: "aside", triggerTurn: true });
	expect(h.messages[1]!.message.content.split("\n")).toHaveLength(3);
});

test("a playbook-event carries the event as details and renders section + kv, never the event JSON or next steps", async () => {
	const s = await service();
	const h = await connected(s.doc);
	const doc = await realpath(s.doc);
	const event = { event: "status_changed", data: { run: "r1", block: "b1", status: "done" } } as EventPayload;
	const delivered = h.nextMessage();
	s.push(event);
	await delivered;
	const message = h.messages[0]!.message;
	expect(message.details).toEqual({ events: [{ doc, ...event }] });
	expect(message.content.split("\n")).toHaveLength(3);
	expect(JSON.parse(message.content.split("\n")[2]!)).toEqual({ doc, ...event });
	expect(h.messages[0]!.options).toEqual({ deliverAs: "aside", triggerTurn: true });

	const rendered = renderEvent(h.renderers, message);
	const sections = ofKind(rendered, "section");
	expect(sections).toHaveLength(1);
	expect(sections[0]!.props().head).toEqual([{ t: "Playbook", s: "strong" }, { t: " · 状态被修改" }]);
	expect(kvOf(sections[0]!)).toEqual([
		{ k: "文档", v: [{ t: doc, s: "path" }] },
		{ k: "事件", v: "状态被修改" },
		{ k: "Run", v: [{ t: "r1", s: "code" }] },
		{ k: "块", v: [{ t: "b1", s: "code" }] },
		{ k: "状态", v: "done" },
	]);
	expect(ofKind(rendered, "text").length + ofKind(rendered, "md").length).toBe(0);
});

test("a batch of launch requests renders one section per request, and labels follow the language at render time", async () => {
	const s = await service();
	const h = await connected(s.doc);
	const doc = await realpath(s.doc);
	s.handler = (frame, connection) =>
		respond(
			connection,
			frame,
			frame.op === "runs" ? { runs: [summary] } : { title: "Book", blocks: [block, { ...block, id: "b2", body: "Second" }] },
		);
	await h.event("agent_start");
	s.push({ event: "launch_requested", data: { blocks: ["b1"] } } as EventPayload);
	s.push({ event: "launch_requested", data: { run: "r1", blocks: ["b2", "b1"] } } as EventPayload);
	await InternalUrlRouter.instance().resolve("playbook://");
	await h.event("agent_end", { messages: [] });
	const message = h.messages[0]!.message;
	expect(message.details).toEqual({
		events: [
			{ doc, event: "launch_requested", data: { blocks: ["b1"] } },
			{ doc, event: "launch_requested", data: { run: "r1", blocks: ["b2", "b1"] } },
		],
	});
	const zh = ofKind(renderEvent(h.renderers, message), "section");
	expect(zh.map((section) => kvOf(section).map((row) => row.k))).toEqual([
		["文档", "事件", "块"],
		["文档", "事件", "Run", "块"],
	]);
	expect(kvOf(zh[1]!)[3]).toEqual({ k: "块", v: [{ t: "b2、b1", s: "code" }] });
	withLanguage("en");
	const en = ofKind(renderEvent(h.renderers, message), "section");
	expect(en[1]!.props().head).toEqual([{ t: "Playbook", s: "strong" }, { t: " · Launch requested" }]);
	expect(kvOf(en[1]!)).toEqual([
		{ k: "Document", v: [{ t: doc, s: "path" }] },
		{ k: "Event", v: "Launch requested" },
		{ k: "Run", v: [{ t: "r1", s: "code" }] },
		{ k: "Blocks", v: [{ t: "b2, b1", s: "code" }] },
	]);
});

test("choosing this session as coordinator from the pane sends a playbook-event rendered as the assignment", async () => {
	const s = await service();
	const h = await harness();
	await h.event("session_start");
	const doc = await realpath(s.doc);
	const conn = await IpcConnection.connect(paneEndpoint(coordinatorPane()), { framing: "lines" });
	onCleanup(() => conn.destroy());
	const reply = Promise.withResolvers<unknown>();
	conn.start(
		(line) => reply.resolve(JSON.parse(line)),
		() => {},
	);
	const delivered = h.nextMessage();
	conn.send(JSON.stringify({ op: "attach", doc: s.doc }));
	expect(await reply.promise).toMatchObject({ ok: true });
	await delivered;
	const message = h.messages[0]!.message;
	expect(message.content.split("\n")[0]).toBe(HEADER);
	expect(message.details).toEqual({ events: [{ doc, event: "coordinator_assigned" }] });
	const sections = ofKind(renderEvent(h.renderers, message), "section");
	expect(sections).toHaveLength(1);
	expect(kvOf(sections[0]!)).toEqual([
		{ k: "文档", v: [{ t: doc, s: "path" }] },
		{ k: "事件", v: "被指定为协调者" },
	]);
});

test("a playbook-event without parseable details keeps the host's default card", async () => {
	const h = await harness();
	expect(renderEvent(h.renderers, { customType: "playbook-event", content: "old notice", display: true })).toBeUndefined();
	expect(
		renderEvent(h.renderers, {
			customType: "playbook-event",
			content: "old notice",
			display: true,
			details: { events: [{ event: "launch_requested" }] },
		}),
	).toBeUndefined();
});

test("external text in a playbook-event is sanitized before it enters a node", async () => {
	const h = await harness();
	const rendered = renderEvent(h.renderers, {
		customType: "playbook-event",
		content: "notice",
		display: true,
		details: { events: [{ doc: "/tmp/a\tb\u001b[31m.yaml", event: "status_changed", data: { block: "b1", status: "done" } }] },
	});
	const [section] = ofKind(rendered, "section");
	expect(kvOf(section!)[0]!.v).toEqual([{ t: "/tmp/a   b.yaml", s: "path" }]);
});
