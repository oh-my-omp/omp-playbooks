import { expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import { createPlaybook } from "../src/extension/eval-prelude";
import { connected, harness, refuse, registerExtensionEnvironment, respond, resultText, service, validate } from "./extension-fixture";

registerExtensionEnvironment();

type Orchestration = (
	tool: Readonly<Record<string, (params: Record<string, unknown>) => Promise<string>>>,
	agent: unknown,
) => Promise<unknown>;

function compiled(code: string): Orchestration {
	return new (Object.getPrototypeOf(async () => {}).constructor)("tool", "agent", code);
}

test("exec runs the latest rebased orchestration code, not the frozen snapshot", async () => {
	const s = await service();
	const h = await connected(s.doc);
	const first = '```js\nreturn "first";\n```';
	const rebased = '```js\nreturn "rebased";\n```';
	s.handler = (frame, connection) =>
		respond(connection, frame, {
			id: "l1",
			run: "r1",
			session: "session-test",
			kind: "orchestration",
			snapshot: { result: { text: first } },
			baselines: [first, rebased],
		});
	const rewritten = await h.call({ language: "js", code: 'await playbook.exec("l1")' });
	if (rewritten?.input === undefined) throw new Error("exec was not rewritten");
	expect(rewritten.input.code).toEndWith('return "rebased";');
});

for (const language of ["js", "py"] as const) {
	test(`whole exec rewrites ${language} orchestration from its frozen Launch snapshot`, async () => {
		const s = await service();
		const h = await connected(s.doc);
		const doc = await realpath(s.doc);
		const source = language === "js" ? "return playbook.context;" : "print(PLAYBOOK_DOC, PLAYBOOK_RUN, PLAYBOOK_LAUNCH)";
		s.handler = (frame, connection) =>
			respond(connection, frame, {
				id: "l1",
				run: "r1",
				session: "session-test",
				kind: "orchestration",
				snapshot: { result: { text: `\`\`\`${language}\n${source}\n\`\`\`` } },
			});
		const rewritten = await h.call({
			language: "js",
			code: language === "js" ? 'await playbook.exec("l1")' : `await playbook.exec('l1', ${JSON.stringify(s.doc)})`,
			title: "Execute",
			timeout: 99,
			reset: true,
		});
		if (rewritten?.input === undefined) throw new Error("exec was not rewritten");
		expect(rewritten.input).toMatchObject({ language, title: "Execute", timeout: 0, reset: true });
		expect(s.frames.at(-1)).toMatchObject({ op: "launch_info", args: { launch: "l1" } });
		if (language === "js") {
			expect(
				await compiled(rewritten.input.code)({}, async () => {
					throw new Error("orchestration only reads context");
				}),
			).toEqual({ doc, run: "r1", launch: "l1" });
		} else {
			expect(
				rewritten.input.code.endsWith(`PLAYBOOK_DOC = ${JSON.stringify(doc)}\nPLAYBOOK_RUN = "r1"\nPLAYBOOK_LAUNCH = "l1"\n${source}`),
			).toBe(true);
		}
	});
}

for (const [kind, reason] of [
	["prompt", 'l1 是提示 Launch；请用 `await playbook.spawn("l1")` 或 `playbook.run` 启动其 subagent'],
	["unknown", "UnknownLaunch: missing l1"],
	["unfenced", "l1 的快照中没有带围栏的 js/py 代码"],
] as const) {
	test(`exec blocks a ${kind} Launch instead of executing arbitrary code, and says why`, async () => {
		const s = await service();
		const h = await connected(s.doc);
		s.handler = (frame, connection) => {
			if (kind === "unknown") refuse(connection, frame, { code: "UnknownLaunch", message: "missing l1" });
			else
				respond(connection, frame, {
					id: "l1",
					run: "r1",
					session: "session-test",
					kind: kind === "prompt" ? "prompt" : "orchestration",
					snapshot: { result: { text: kind === "prompt" ? "Task" : "return 42;" } },
				});
		};
		expect(structuredClone(await h.call({ language: "js", code: 'await playbook.exec("l1")' }))).toEqual({ block: true, reason });
	});
}

test("exec must be the whole cell and needs an unambiguous document", async () => {
	const h = await harness();
	expect(await h.call({ language: "js", code: 'const a = await playbook.exec("l1"); return a;' })).toMatchObject({ block: true });
	expect(structuredClone(await h.call({ language: "js", code: 'await playbook.exec("l1")' }))).toMatchObject({
		block: true,
		reason: expect.stringContaining("NoService"),
	});
	const a = await service();
	const b = await service();
	await h.execute("playbook_open", { doc: a.doc });
	await h.execute("playbook_open", { doc: b.doc });
	expect(structuredClone(await h.call({ language: "js", code: 'await playbook.exec("l1")' }))).toMatchObject({
		block: true,
		reason: expect.stringContaining("打开了多个"),
	});
	expect(a.ops()).toEqual(["hello"]);
	expect(b.ops()).toEqual(["hello"]);
});

test("every helper the prelude exposes gets the prelude once in a JS cell; only waiting helpers lift an unset timeout", async () => {
	const helpers = Object.keys(
		createPlaybook({
			tool: {},
			agent: async () => {
				throw new Error("the prelude is only inspected");
			},
		}),
	);
	expect(helpers).toContain("run");
	expect(helpers).toContain("result");
	const h = await harness();
	for (const helper of helpers) {
		const code = helper === "context" ? "return playbook.context;" : `await playbook.${helper}({});`;
		const rewritten = await h.call({ language: "js", code });
		if (rewritten?.input === undefined) throw new Error(`playbook.${helper} was not given the prelude`);
		expect(rewritten.input.code).toEndWith(code);
		expect([helper, rewritten.input.timeout]).toEqual([helper, helper === "run" || helper === "result" ? 0 : undefined]);
		expect(await h.call(rewritten.input)).toBeUndefined();
		expect(await h.call({ language: "js", code, timeout: 17 })).toMatchObject({ input: { timeout: 17 } });
	}
});

test("eval interception leaves subagents, other tools, Python helpers and unrelated code untouched", async () => {
	const h = await harness();
	const sub = await harness("sub");
	const input = { language: "js", code: 'await playbook.exec("l1")' };
	expect(await sub.call(input)).toBeUndefined();
	expect(await h.call(input, "other_tool")).toBeUndefined();
	expect(await h.call({ language: "py", code: "playbook.run({})" })).toBeUndefined();
	expect(await h.call({ language: "js", code: "return 42;" })).toBeUndefined();
	expect(await h.call({ language: "js", code: "playbook.run({})", timeout: "bad" })).toBeUndefined();
});

test("eval prelude binds through the registered strict Launch tool before waiting and records the result", async () => {
	const s = await service();
	const h = await connected(s.doc);
	s.handler = (frame, connection) =>
		respond(
			connection,
			frame,
			frame.op === "launch"
				? { launch: "l1", kind: "prompt", text: "Frozen task", agent: "task:mid" }
				: frame.op === "post"
					? { seq: 7 }
					: undefined,
		);
	const rewritten = await h.call({ language: "js", code: 'return await playbook.run({run:"r1", blocks:["b1"]});' });
	if (rewritten?.input === undefined) throw new Error("run was not rewritten");
	const tool: Record<string, (params: Record<string, unknown>) => Promise<string>> = {};
	for (const name of ["playbook_launch", "playbook_timeline"])
		tool[name] = async (params) => {
			validate(h.tools.get(name)!, params);
			return resultText(await h.execute(name, params));
		};
	const spawned: { prompt: string; options: unknown }[] = [];
	expect(
		await compiled(rewritten.input.code)(tool, async (prompt: string, options: unknown) => {
			spawned.push({ prompt, options });
			return {
				id: "worker-1",
				async wait() {
					expect(s.frames.at(-1)).toMatchObject({ op: "bind", args: { launch: "l1", agent: "worker-1" } });
					return "Completed";
				},
			};
		}),
	).toBe("Completed");
	expect(spawned).toEqual([{ prompt: "Frozen task", options: { agent: "task:mid" } }]);
	expect(s.ops()).toEqual(["hello", "launch", "bind", "post", "close"]);
	expect(s.frames.at(-2)!.args).toEqual({ run: "r1", kind: "result", text: "Completed", launch: "l1", block: "b1" });
	expect(s.frames.at(-1)!.args).toEqual({ launch: "l1" });
});
