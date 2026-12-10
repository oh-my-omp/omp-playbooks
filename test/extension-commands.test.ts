import { expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { parseHtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import {
	assistantEntry,
	block,
	choose,
	connected,
	coordinatorPane,
	entryFields,
	fakeTern,
	harness,
	optionsOf,
	refuse,
	registerExtensionEnvironment,
	respond,
	service,
	summary,
	userEntry,
	validate,
	withLanguage,
} from "./extension-fixture";

registerExtensionEnvironment();

test("a command with no doc and no connection asks for the Playbook path", async () => {
	const h = await harness();
	await h.command("playbook-show");
	expect(h.notices).toEqual([{ message: "请指定 Playbook 文件路径", type: "error" }]);
	expect(h.menus).toEqual([]);
});

for (const command of ["playbook-add", "playbook-show"]) {
	test(`${command}: unique live connection is used; multiple connections prompt and allow cancellation`, async () => {
		const a = await service("pane-a");
		const b = await service("pane-b");
		const tern = await fakeTern();
		const h = await connected(a.doc);
		if (command === "playbook-add") h.answers.push(null);
		await h.command(command);
		expect(h.menus.some((menu) => menu.title === "选择 Playbook")).toBe(false);
		await h.execute("playbook_open", { doc: b.doc });
		h.choices.push(await realpath(b.doc));
		if (command === "playbook-add") h.answers.push(choose("playbook", "update"));
		await h.command(command);
		expect(h.menus.find((menu) => menu.title === "选择 Playbook")!.options).toEqual([await realpath(a.doc), await realpath(b.doc)]);
		if (command === "playbook-show") expect(await tern.args()).toEqual(["focus", "pane-a", "--json", "focus", "pane-b", "--json"]);
		else expect(b.frames.at(-1)!.op).toBe("post");
		const counts = [a.frames.length, b.frames.length];
		h.choices.push(null);
		await h.command(command);
		expect([a.frames.length, b.frames.length]).toEqual(counts);
	});
}

test("show focuses the pane the service's hello names through a real tern child", async () => {
	const s = await service();
	const tern = await fakeTern();
	const h = await harness();
	await h.command("playbook-show", s.doc);
	expect(h.notices).toEqual([]);
	expect(await tern.args()).toEqual(["focus", "document-pane", "--json"]);
	expect(s.frames[0]).toMatchObject({ args: { pane: coordinatorPane() } });
});

test("show missing remote pane never invokes tern and gives exact daemon-pane notification", async () => {
	const s = await service("");
	const tern = await fakeTern();
	const h = await harness();
	await h.command("playbook-show", s.doc);
	expect(h.notices).toEqual([{ message: "文档服务不在 session daemon 托管的 pane 中", type: "error" }]);
	expect(await Bun.file(tern.capture).exists()).toBe(false);
});

test("show keeps a failing tern child's exit code and stderr", async () => {
	const s = await service();
	const tern = await fakeTern(9);
	const h = await harness();
	await h.command("playbook-show", s.doc);
	expect(h.notices.at(-1)!.message).toContain("tern focus 退出 9：focus failed");
	expect(await tern.args()).toEqual(["focus", "document-pane", "--json"]);
});

test("add asks two forms (message, log and kind, then block) and writes full text, quote and human origin", async () => {
	const s = await service();
	const h = await harness();
	h.answers.push(choose("assistant-1", "playbook", "update"), choose("none"));
	await h.command("playbook-add", s.doc);
	expect(h.menus).toEqual([]);
	expect(s.ops()).toEqual(["hello", "runs", "read", "post"]);
	expect(h.forms).toHaveLength(2);
	const first = parseHtmlForm(h.forms[0]!);
	expect(first.fields.map((field) => field.name)).toEqual(["message", "log", "kind"]);
	expect(first.sections.filter((section) => section.blocks.some((item) => item.kind === "field"))).toHaveLength(1);
	expect(parseHtmlForm(h.forms[1]!).fields.map((field) => field.name)).toEqual(["block"]);
	expect(s.frames.at(-1)).toMatchObject({
		op: "post",
		args: { kind: "update", text: "FULL FIRST\nFULL SECOND", quote: "assistant-1", origin: "human" },
	});
	expect(s.frames.at(-1)!.args).not.toHaveProperty("block");
	expect(h.notices.at(-1)!.message).toContain("7");
	for (const answers of [[null], [choose("assistant-1", "playbook", "update"), null]]) {
		h.answers.push(...answers);
		const before = s.ops().filter((op) => op === "post").length;
		await h.command("playbook-add", s.doc);
		expect(s.ops().filter((op) => op === "post")).toHaveLength(before);
	}
	expect(h.notices.filter((notice) => notice.type === "error")).toEqual([]);
	expect(() =>
		validate(h.tools.get("playbook_timeline")!, { doc: s.doc, run: "r1", kind: "result", text: "x", origin: "human" }),
	).toThrow();
});

test("add offers the latest twenty textual user/assistant messages, newest first", async () => {
	const s = await service();
	const h = await harness();
	const conversation = Array.from(
		{ length: 25 },
		(_, i): SessionEntry =>
			i % 2 ? userEntry(`message-${i}`, `text-${i}`) : assistantEntry(`message-${i}`, [{ type: "text", text: `text-${i}` }]),
	);
	h.branch = [
		...conversation,
		{ type: "custom", id: "custom", ...entryFields(), customType: "test" },
		userEntry("empty", ""),
		{
			type: "message",
			id: "tool",
			...entryFields(),
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "eval",
				content: [{ type: "text", text: "ignore" }],
				isError: false,
				timestamp: 0,
			},
		},
	];
	h.answers.push(null);
	await h.command("playbook-add", s.doc);
	const messages = optionsOf(h.forms[0]!, "message");
	expect(messages).toHaveLength(20);
	expect(messages[0]).toBe("message-24: text-24");
	expect(messages.at(-1)).toBe("message-5: text-5");
	expect(s.ops().some((op) => op === "post")).toBe(false);
});

test("add shows message text as label text: markup characters are not parsed as HTML", async () => {
	const s = await service();
	const h = await harness();
	h.branch = [assistantEntry("assistant-1", [{ type: "text", text: 'FULL <FIRST> & "SECOND"' }])];
	h.answers.push(choose("assistant-1", "playbook", "update"));
	await h.command("playbook-add", s.doc);
	expect(optionsOf(h.forms[0]!, "message")).toEqual(['assistant-1: FULL <FIRST> & "SECOND"']);
	expect(s.frames.at(-1)).toMatchObject({ op: "post", args: { text: 'FULL <FIRST> & "SECOND"' } });
});

test("add rejects a record kind typed outside the offered options and posts nothing", async () => {
	const s = await service();
	const h = await harness();
	h.answers.push((html) => ({ ...choose("assistant-1", "playbook")(html), kind: "typed by hand" }));
	await h.command("playbook-add", s.doc);
	expect(h.notices.at(-1)).toEqual({ message: "记录类型选择无效", type: "error" });
	expect(s.ops().some((op) => op === "post")).toBe(false);
});

test("add on a host without formDialog reports one error and asks nothing", async () => {
	const s = await service();
	const h = await harness();
	h.hostForms = false;
	await h.command("playbook-add", s.doc);
	expect(h.notices).toEqual([{ message: "这个 omp 无法显示表单（ui.formDialog），/playbook-add 无法提问", type: "error" }]);
	expect(h.forms).toEqual([]);
	expect(s.ops()).toEqual(["hello"]);
});

for (const lang of ["en", "zh"] as const) {
	test(`add renders ${lang} labels while posting the stable record kind`, async () => {
		withLanguage(lang);
		const s = await service();
		const h = await harness();
		h.answers.push(choose("playbook", "result"), choose());
		await h.command("playbook-add", s.doc);
		expect(optionsOf(h.forms[0]!, "log")).toContain(`r1: Run (${lang === "zh" ? "运行中" : "Running"})`);
		expect(optionsOf(h.forms[0]!, "kind")).toEqual(
			lang === "zh" ? ["进展", "结果", "失败", "复盘"] : ["Update", "Result", "Failure", "Retrospective"],
		);
		expect(s.frames.at(-1)).toMatchObject({ op: "post", args: { kind: "result", origin: "human" } });
	});
}

for (const op of ["runs", "post"] as const) {
	test(`add stops at a refused ${op} reply and notifies its code and message without retrying`, async () => {
		const s = await service();
		const h = await harness();
		h.answers.push(choose("playbook", "update"), choose());
		s.handler = (frame, connection) => {
			if (frame.op === op) refuse(connection, frame, { code: "BadValue", message: `rejected ${op}` });
			else
				respond(
					connection,
					frame,
					frame.op === "hello"
						? { blocks: ["b1"], runs: [summary] }
						: frame.op === "runs"
							? { runs: [summary] }
							: frame.op === "read"
								? { title: "Book", blocks: [block] }
								: { seq: 7 },
				);
		};
		await h.command("playbook-add", s.doc);
		expect(h.notices.at(-1)).toEqual({ message: `BadValue: rejected ${op}`, type: "error" });
		expect(s.ops()).toEqual(op === "runs" ? ["hello", "runs"] : ["hello", "runs", "read", "post"]);
	});
}

test("add on a document whose service is gone notifies NoService before asking anything", async () => {
	const s = await service();
	await s.stop();
	const h = await harness();
	await h.command("playbook-add", s.doc);
	expect(h.notices.at(-1)!.type).toBe("error");
	expect(h.notices.at(-1)!.message).toStartWith("NoService: ");
	expect(h.forms).toEqual([]);
	expect(s.frames).toEqual([]);
});

test("add reconnects before read and post when transport disappears while a form is open", async () => {
	const s = await service();
	const h = await harness();
	h.answers.push(choose("playbook", "update"), choose());
	h.formHook = async () => {
		await s.disconnect();
	};
	await h.command("playbook-add", s.doc);
	expect(s.ops()).toEqual(["hello", "runs", "hello", "read", "hello", "post"]);
	expect(h.notices.at(-1)).toEqual({ message: "已写入 Playbook 时间线条目 7", type: "info" });
});
