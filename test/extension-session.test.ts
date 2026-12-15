import { expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import { InternalUrlRouter, parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { listToolTopics, resolveToolTopic } from "../omomp-shared/internal-url";
import type { Request } from "../src/domain/protocol";
import { playbookTopics } from "../src/extension/topics";
import {
	block,
	connected,
	coordinatorPane,
	fakeTern,
	fileAppears,
	harness,
	registerExtensionEnvironment,
	respond,
	resultText,
	service,
	summary,
	temporaryDirectory,
	withLanguage,
} from "./extension-fixture";

registerExtensionEnvironment();

const FORBIDDEN_TOOL_SCHEME = `${"tool"}://`;
const TOOLS = [
	"playbook_open",
	"playbook_edit_content",
	"playbook_edit_structure",
	"playbook_compile",
	"playbook_check",
	"playbook_run",
	"playbook_timeline",
	"playbook_launch",
];
const TOPICS = ["execution", "format-outline", "slots-references"];

test("a child session registers no tool or command, and never connects", async () => {
	const s = await service();
	const h = await harness("sub");
	await h.event("session_start");
	expect(h.registered).toEqual({ tools: [], commands: [] });
	expect(s.frames).toHaveLength(0);
});

for (const value of [undefined, "coordinator-pane"]) {
	test(`outside a Tern pane (TERN_PANE ${value ?? "unset"}) the extension adds nothing to the session`, async () => {
		if (value === undefined) delete process.env.TERN_PANE;
		else process.env.TERN_PANE = value;
		const s = await service();
		const h = await harness();
		await h.event("session_start");
		expect(h.registered).toEqual({ tools: [], commands: [] });
		expect(InternalUrlRouter.instance().getHandler("playbook")).toBeUndefined();
		expect(listToolTopics("playbook_open")).toEqual([]);
		expect(h.warnings).toEqual([]);
		expect(h.notices).toEqual([]);
		expect(await h.event("tool_call", { toolName: "eval", input: { language: "js", code: "await playbook.run({})" } })).toBeUndefined();
		expect(s.frames).toHaveLength(0);
	});
}

test("a main session in a daemon Tern pane registers all eight tools as discoverable commands only at session_start, once", async () => {
	const h = await harness();
	expect(h.registered.tools).toEqual([]);
	await h.event("session_start");
	expect(h.registered).toEqual({ tools: TOOLS, commands: ["playbook-add", "playbook-show"] });
	for (const tool of h.tools.values()) {
		expect(tool.loadMode).toBe("discoverable");
		expect(tool.defaultInactive).toBeUndefined();
		expect(typeof tool.docTopics).toBe(tool.name === "playbook_run" ? "undefined" : "function");
	}
	const first = [...h.tools.values()];
	await h.event("session_start");
	[...h.tools.values()].forEach((tool, index) => {
		expect(tool).toBe(first[index]!);
	});
});

test("every tool description indexes exactly its own help topics and never links the host-only tool:// scheme", async () => {
	const h = await harness();
	await h.event("session_start");
	for (const tool of h.tools.values()) {
		const indexed = [...tool.description.matchAll(/^- `help:\/\/([^/`]+)\/([^`]+)` — /gm)].map((match) => `${match[1]}/${match[2]}`);
		expect(indexed).toEqual(Object.keys(tool.docTopics?.() ?? {}).map((topic) => `${tool.name}/${topic}`));
		expect(tool.description).not.toContain(FORBIDDEN_TOOL_SCHEME);
	}
	expect(Object.keys(h.tools.get("playbook_open")!.docTopics!())).toEqual(TOPICS);
});

test("topics are consolidated into 3 help://playbook_open/* entries via docTopics and registerToolTopics", async () => {
	const h = await harness();
	await h.event("session_start");
	expect(h.warnings).toEqual([]);
	expect(InternalUrlRouter.instance().getHandler("tool")).toBeUndefined();
	expect(
		playbookTopics()
			.filter((doc) => doc.tool === "playbook_open")
			.map((doc) => doc.topic),
	).toEqual(TOPICS);
	expect(listToolTopics("playbook_open").map((doc) => doc.topic)).toEqual(TOPICS);
	const openDocTopics = h.tools.get("playbook_open")!.docTopics!();
	expect(Object.keys(openDocTopics)).toEqual(TOPICS);
	for (const topic of TOPICS) {
		const content = resolveToolTopic("playbook_open", topic)!.content;
		expect(openDocTopics[topic]).toBe(content);
		expect(content).toStartWith("# ");
		expect(content).not.toContain(FORBIDDEN_TOOL_SCHEME);
	}
	expect(openDocTopics["format-outline"]).toStartWith("# Playbook file format\n");
	expect(openDocTopics["format-outline"]).toContain("help://playbook_open/slots-references");
	expect(openDocTopics["format-outline"]).toContain("help://playbook_open/execution");
	expect(openDocTopics.execution).toContain("block_changed");
	expect(openDocTopics.execution).toContain("# Language");
});

test("help://playbook_open/execution and format-outline regenerate language guidance afresh on every read", async () => {
	const h = await harness();
	await h.event("session_start");
	const openTool = h.tools.get("playbook_open")!;
	withLanguage("en");
	expect(openTool.docTopics!().execution).toContain("in English");
	expect(openTool.docTopics!()["format-outline"]).toContain("in English");
	expect(resolveToolTopic("playbook_open", "execution")!.content).toContain("in English");
	process.env.OMOMP_LANG = "zh";
	expect(openTool.docTopics!().execution).toContain("in Chinese");
	expect(openTool.docTopics!()["format-outline"]).toContain("in Chinese");
	expect(resolveToolTopic("playbook_open", "execution")!.content).toContain("in Chinese");
	process.env.OMOMP_LANG = "en";
	expect(openTool.docTopics!().execution).toContain("in English");
});

const ROUTE_RESULTS: Partial<Record<Request["op"], unknown>> = {
	runs: { runs: [summary] },
	read: { title: "Book", blocks: [block] },
	revisions: { revisions: [{ seq: 3, at: 10, block: "b3", prompt: "Fix" }] },
	timeline: { entries: [{ seq: 7 }], next_after: 7 },
	launch_info: { id: "l1", run: "r1", kind: "prompt", blocks: ["b1"] },
	inspect: { blocks: ["b1", "b2"], findings: {}, version: "ver-123" },
	post: { seq: 9 },
};

async function routed() {
	const s = await service();
	const h = await connected(s.doc);
	s.handler = (frame, connection) => respond(connection, frame, ROUTE_RESULTS[frame.op]);
	return { s, h, handler: InternalUrlRouter.instance().getHandler("playbook")!, absolute: await realpath(s.doc) };
}

for (const route of [
	{ url: () => "playbook://", op: "runs", args: {} },
	{ url: () => "playbook://book.yaml/r1/b1", op: "read", args: { run: "r1", block: "b1" } },
	{
		url: (absolute: string) => `playbook://${absolute}/r1/revisions?after=2&block=b3`,
		op: "revisions",
		args: { run: "r1", block: "b3", after: 2 },
	},
	{ url: () => "playbook://book.yaml/r1/timeline?after=6&limit=200", op: "timeline", args: { run: "r1", after: 6, limit: 200 } },
	{ url: () => "playbook://book.yaml/r1/launches/l1", op: "launch_info", args: { launch: "l1" } },
] as const) {
	test(`read ${route.url("<abs>")} sends ${route.op} and returns the reply's result text unchanged`, async () => {
		const { s, absolute } = await routed();
		const resolved = await InternalUrlRouter.instance().resolve(route.url(absolute));
		expect(resolved.content).toBe(JSON.stringify(ROUTE_RESULTS[route.op]));
		expect(s.frames.at(-1)).toMatchObject({ op: route.op, args: route.args });
	});
}

test("read playbook://<doc>/<run>/checks inspects the listed blocks and appends the playbook_check hint", async () => {
	const { s } = await routed();
	const checks = await InternalUrlRouter.instance().resolve("playbook://book.yaml/r1/checks?blocks=b1,b2");
	expect(checks.content as string).toContain('"version": "ver-123"');
	expect(checks.content as string).toContain("playbook_check");
	expect(s.frames.at(-1)).toMatchObject({ op: "inspect", args: { run: "r1", blocks: ["b1", "b2"] } });
});

test("write playbook://<doc>/<run>/timeline posts the text with every query field, and any other write path is refused", async () => {
	const { s, handler } = await routed();
	const written = await handler.write!(
		parseInternalUrl("playbook://book.yaml/r1/timeline?kind=note&block=b1&launch=l1&next=60&quote=m-1"),
		"Progress update",
	);
	expect(written?.content[0]).toEqual({ type: "text", text: '{"seq":9}' });
	expect(s.frames.at(-1)).toMatchObject({
		op: "post",
		args: { run: "r1", kind: "update", text: "Progress update", block: "b1", launch: "l1", next: 60, quote: "m-1" },
	});
	const posts = s.ops().filter((op) => op === "post").length;
	await expect(handler.write!(parseInternalUrl("playbook://book.yaml/r1/b1"), "nope")).rejects.toThrow();
	expect(s.ops().filter((op) => op === "post")).toHaveLength(posts);
});

test("playbook:// registers without promptDoc as a verbatim coordination write scheme and unregisters with its topics on shutdown", async () => {
	const { h, handler } = await routed();
	expect(handler.promptDoc).toBeUndefined();
	expect(handler.spec.write).toMatchObject({ via: "handler", payload: "verbatim", scope: "coordination" });
	expect(handler.spec.write!.tier(parseInternalUrl("playbook://book.yaml/timeline"), "", undefined)).toBe("read");
	await h.event("session_shutdown");
	expect(InternalUrlRouter.instance().getHandler("playbook")).toBeUndefined();
	expect(listToolTopics("playbook_open")).toEqual([]);
});

test("open starts the document service beside the coordinator pane and returns hello once it listens", async () => {
	const doc = `${await temporaryDirectory()}/book.yaml`;
	await Bun.write(doc, "title: Book\nblocks: []\n");
	const tern = await fakeTern(0, '{"block": 42}');
	const h = await harness();
	const split = fileAppears(tern.capture);
	const opening = h.execute("playbook_open", { doc });
	await split;
	const s = await service("document-pane", doc);
	const result = await opening;
	expect(result.isError).toBe(false);
	expect(JSON.parse(resultText(result))).toMatchObject({
		blocks: ["b1"],
		pane: "document-pane",
		doc: await realpath(doc),
		urls: { runs: "playbook://" },
		topics: ["help://playbook_open/format-outline", "help://playbook_open/slots-references", "help://playbook_open/execution"],
	});
	expect((await tern.args()).slice(0, 3)).toEqual(["split", coordinatorPane(), "right"]);
	expect(s.ops()).toEqual(["hello"]);
});

test("open reuses a running service without tern", async () => {
	const s = await service();
	const tern = await fakeTern(0, '{"block": 42}');
	const h = await harness();
	const running = await h.execute("playbook_open", { doc: s.doc });
	expect(running.isError).toBe(false);
	expect(await Bun.file(tern.capture).exists()).toBe(false);
	expect(s.ops()).toEqual(["hello"]);
});
