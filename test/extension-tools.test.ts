import { expect, test } from "bun:test";
import type { Request } from "../src/domain/protocol";
import { block, connected, harness, refuse, registerExtensionEnvironment, respond, resultText, service } from "./extension-fixture";

registerExtensionEnvironment();

for (const [tool, label, fields, mutations] of [
	[
		"playbook_edit_content",
		"title and design",
		{ block: "b1", title: "Renamed", design: "New design" },
		[
			["set", { field: "title", value: "Renamed" }],
			["write", { text: "New design" }],
		],
	],
	[
		"playbook_edit_content",
		"whitespace-only find/replace",
		{ block: "b1", find: "  ", replace: " " },
		[["edit", { find: "  ", replace: " " }]],
	],
	[
		"playbook_edit_content",
		"panel",
		{ block: "b1", panel: "A", text: "## A Revised\nNew design" },
		[["panel", { panel: "A", text: "## A Revised\nNew design" }]],
	],
	[
		"playbook_edit_structure",
		"meta",
		{ meta: { block: "b1", tracked: true, status: "done", agent: " task:mid ", isolation: "none" } },
		[
			["set", { field: "task", value: true }],
			["set", { field: "status", value: "done" }],
			["set", { field: "agent", value: "task:mid" }],
			["set", { field: "isolated", value: false }],
		],
	],
	["playbook_edit_structure", "move after", { move: { block: "b1", after: "b2" } }, [["move", { after: "b2" }]]],
	["playbook_edit_structure", "delete", { remove_block: "b1" }, [["delete", {}]]],
] as const) {
	test(`${tool} ${label} sends its changes verbatim under one lock and releases only its own lock`, async () => {
		const s = await service();
		const h = await connected(s.doc);
		const result = await h.execute(tool, { doc: s.doc, run: "r1", ...fields });
		expect(result.isError).toBe(false);
		const deleted = label === "delete";
		const ops: Request["op"][] = ["hello", "lock", ...mutations.map(([op]) => op), ...(deleted ? [] : ["unlock" as const])];
		expect(s.ops()).toEqual(ops);
		expect(s.frames[0]).toMatchObject({ args: { session: "session-test" } });
		expect(s.frames[1]!.args).toEqual({ run: "r1", block: "b1" });
		mutations.forEach(([, args], index) => {
			expect(s.frames[2 + index]!.args).toEqual({ run: "r1", block: "b1", ...args });
		});
		if (!deleted) expect(s.frames.at(-1)!.args).toEqual({ run: "r1", block: "b1", request: s.frames[1]!.id });
		await h.event("session_shutdown");
		expect(s.frames).toHaveLength(ops.length);
	});
}

test("playbook_edit_content resolves role panel names (where/what/how) from the locked block", async () => {
	const s = await service();
	const h = await connected(s.doc);
	const outlined = {
		...block,
		body: "## A Where · Scope\nHere\n\n## B What · Goal\nDo it\n\n## C How · Steps\nRun it\n",
	};
	s.handler = (frame, connection) =>
		respond(connection, frame, frame.op === "hello" ? { blocks: ["b1"], runs: [] } : frame.op === "lock" ? { block: outlined } : null);
	const result = await h.execute("playbook_edit_content", {
		doc: s.doc,
		block: "b1",
		panel: "what",
		text: "## B What · Updated\nNew goal",
	});
	expect(result.isError).toBe(false);
	expect(s.ops()).toEqual(["hello", "lock", "panel", "unlock"]);
	expect(s.frames[2]!.args).toEqual({ block: "b1", panel: "B", text: "## B What · Updated\nNew goal" });
});

test("a call whose parameters do not parse fails as BadValue, not NoService, before any request", async () => {
	const s = await service();
	const h = await connected(s.doc);
	const result = await h.execute("playbook_edit_content", { doc: s.doc, block: "b1", find: "x" });
	expect(result.isError).toBe(true);
	expect(JSON.parse(resultText(result)).error.code).toBe("BadValue");
	expect(s.ops()).toEqual(["hello"]);
});

test("playbook_check no_blocks reports zero blocks without reading, while omitted blocks read and target every block", async () => {
	const s = await service();
	const h = await connected(s.doc);
	const empty = await h.execute("playbook_check", { doc: s.doc, no_blocks: true, version: "v1", result: "pass" });
	expect(empty.isError).toBe(false);
	expect(s.ops()).toEqual(["hello", "report"]);
	expect(s.frames.at(-1)).toMatchObject({ op: "report", args: { blocks: [], version: "v1" } });
	const all = await h.execute("playbook_check", { doc: s.doc, version: "v1", result: "pass" });
	expect(all.isError).toBe(false);
	expect(s.ops()).toEqual(["hello", "report", "read", "report"]);
	expect(s.frames.at(-1)).toMatchObject({ op: "report", args: { blocks: ["b1"], version: "v1" } });
});

test("interruption revokes an in-flight edit without aborting the coordinator; Locked never sends a mutation", async () => {
	const s = await service();
	const h = await connected(s.doc);
	s.handler = (frame, connection) => {
		if (frame.op === "lock") {
			respond(connection, frame, { block });
			connection.send(JSON.stringify({ event: "interrupted", data: { run: "r1", block: "b1", request: frame.id } }));
		} else if (frame.op === "set") refuse(connection, frame, { code: "NotLocked", message: "lock revoked" });
		else respond(connection, frame);
	};
	const changed = await h.execute("playbook_edit_content", { run: "r1", block: "b1", title: "New" });
	expect(changed.isError).toBe(true);
	expect(structuredClone(JSON.parse(resultText(changed)).error)).toMatchObject({
		code: "NotLocked",
		message: expect.stringContaining("人在变更生效前通过打断收回了此块"),
	});
	expect(s.ops()).toEqual(["hello", "lock", "set", "unlock"]);
	expect(h.aborted).toBe(0);
	expect(h.messages).toEqual([]);
	s.handler = (frame, connection) => refuse(connection, frame, { code: "Locked", message: "human editing", detail: { block: "b1" } });
	const locked = await h.execute("playbook_edit_structure", { remove_block: "b1" });
	expect(JSON.parse(resultText(locked))).toEqual({ error: { code: "Locked", message: "human editing", detail: { block: "b1" } } });
	expect(s.ops()).toEqual(["hello", "lock", "set", "unlock", "lock"]);
});

test("a rejected edit still releases its lock and the next call receives a fresh lock id", async () => {
	const s = await service();
	const h = await connected(s.doc);
	s.handler = (frame, connection) => {
		if (frame.op === "edit") refuse(connection, frame, { code: "BadValue", message: "find is not unique" });
		else respond(connection, frame, frame.op === "lock" ? { block } : undefined);
	};
	const rejected = await h.execute("playbook_edit_content", { block: "b1", find: "Body", replace: "New" });
	expect(JSON.parse(resultText(rejected))).toEqual({ error: { code: "BadValue", message: "find is not unique" } });
	await h.execute("playbook_edit_structure", { meta: { block: "b1", status: "done" } });
	expect(s.ops()).toEqual(["hello", "lock", "edit", "unlock", "lock", "set", "unlock"]);
	expect(s.frames[1]!.args).toEqual({ block: "b1" });
	expect(s.frames[4]!.id).not.toBe(s.frames[1]!.id);
	expect(s.frames[3]!.args).toEqual({ block: "b1", request: s.frames[1]!.id });
	expect(s.frames[6]!.args).toEqual({ block: "b1", request: s.frames[4]!.id });
});

test("tool calls require an unambiguous connected document when doc is omitted", async () => {
	const h = await harness();
	const none = await h.execute("playbook_compile", { blocks: ["b1"] });
	const noneError = JSON.parse(resultText(none)).error;
	expect(noneError.code).toBe("NoService");
	expect(noneError.message).toContain("playbook_open --json");
	const a = await service();
	const b = await service();
	await h.execute("playbook_open", { doc: a.doc });
	const compiled = await h.execute("playbook_compile", { run: "r1", blocks: ["b1"] });
	expect(compiled.isError).toBe(false);
	expect(a.frames.at(-1)).toMatchObject({ op: "compile", args: { run: "r1", blocks: ["b1"] } });
	await h.execute("playbook_open", { doc: b.doc });
	const counts = [a.frames.length, b.frames.length];
	const ambiguous = await h.execute("playbook_compile", { blocks: ["b1"] });
	expect(JSON.parse(resultText(ambiguous)).error.code).toBe("NoService");
	expect([a.frames.length, b.frames.length]).toEqual(counts);
	await h.execute("playbook_compile", { doc: b.doc, blocks: ["b1"] });
	expect(b.frames.at(-1)).toMatchObject({ op: "compile", args: { blocks: ["b1"] } });
});

for (const [tool, label, params, request] of [
	[
		"playbook_edit_structure",
		"add task",
		{ run: "r1", add: { after: "b1", title: "New", body: "Text" } },
		{ op: "insert", args: { run: "r1", after: "b1", title: "New", content: { kind: "task", body: "Text" } } },
	],
	[
		"playbook_edit_structure",
		"add configured task",
		{ add: { title: "Configured", body: "Text", agent: " task:mid ", isolation: "none" } },
		{ op: "insert", args: { title: "Configured", content: { kind: "task", body: "Text", agent: "task:mid", isolated: false } } },
	],
	[
		"playbook_edit_structure",
		"add design in run",
		{ run: "r1", add: { after: "b1", title: "New design", design: "## A Overview\nDraft" } },
		{ op: "insert", args: { run: "r1", after: "b1", title: "New design", content: { kind: "design", design: "## A Overview\nDraft" } } },
	],
	["playbook_compile", "compile", { run: "r1", blocks: ["b1"] }, { op: "compile", args: { run: "r1", blocks: ["b1"] } }],
	["playbook_compile", "refetch", { refetch: true, targets: ["file:book.md"] }, { op: "refetch", args: { targets: ["file:book.md"] } }],
	[
		"playbook_check",
		"report answers",
		{ run: "r1", blocks: ["b1"], version: "v", result: "answers", answers: { q1: 0.8 } },
		{ op: "report", args: { run: "r1", blocks: ["b1"], version: "v", result: { kind: "answers", answers: { q1: 0.8 } } } },
	],
	["playbook_run", "start", { start_name: "Run", update_every: 30 }, { op: "start_run", args: { name: "Run", update_every: 30 } }],
	["playbook_run", "finish", { finish_run: "r1" }, { op: "finish_run", args: { run: "r1" } }],
	[
		"playbook_timeline",
		"post",
		{ run: "r1", kind: "result", text: "Answer", block: "b1", launch: "l1", quote: "message-1" },
		{ op: "post", args: { run: "r1", kind: "result", text: "Answer", block: "b1", launch: "l1", quote: "message-1" } },
	],
	["playbook_timeline", "snooze", { run: "r1", snooze_seconds: 30 }, { op: "snooze", args: { run: "r1", after: 30 } }],
	["playbook_launch", "launch", { run: "r1", blocks: ["b1"] }, { op: "launch", args: { run: "r1", blocks: ["b1"] } }],
	["playbook_launch", "bind", { bind_launch: "l1", agent: "worker-1" }, { op: "bind", args: { launch: "l1", agent: "worker-1" } }],
	["playbook_launch", "rebase", { rebase_launch: "l1" }, { op: "rebase", args: { launch: "l1" } }],
	["playbook_launch", "close", { close_launch: "l1" }, { op: "close", args: { launch: "l1" } }],
] as const) {
	test(`${tool} (${label}) sends the scoped K1 request without editor-only fields`, async () => {
		const s = await service();
		const h = await connected(s.doc);
		const result = await h.execute(tool, { doc: s.doc, ...params });
		expect(result.isError).toBe(false);
		expect(s.ops()).toEqual(["hello", request.op]);
		expect(s.frames[1]).toMatchObject(request);
		expect(s.frames[1]!.args).toEqual(request.args);
	});
}

test("tool output passes the reply's serialized result through byte-identically, canonical or not", async () => {
	const s = await service();
	const h = await connected(s.doc);
	s.handler = (frame, connection) => connection.send(`{"id":${JSON.stringify(frame.id)},"ok":true,"result":{ "entries" : [{"seq":9}] }}`);
	const result = await h.execute("playbook_compile", { doc: s.doc, blocks: ["b1"] });
	expect(result.isError).toBe(false);
	expect(resultText(result)).toBe('{ "entries" : [{"seq":9}] }');
});
