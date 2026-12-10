import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { IpcConnection, ipcEndpoint } from "@oh-my-pi/pi-natives";
import type { BlockId, DocRef, PlaybookDoc } from "../src/domain/model";
import type { Connection, K1Handler, Store } from "../src/domain/ports";
import type { Request } from "../src/domain/protocol";
import { checks } from "../src/service/checks";
import { Core, type CoreDeps } from "../src/service/core";
import { references } from "../src/service/references";
import { serveK1 } from "../src/service/socket";
import { createStore } from "../src/service/store";

type Coordinator = "A" | "B";
type Outcome = { readonly ok: true } | { readonly ok: false; readonly code: string };
type Step =
	| { readonly kind: "request"; readonly actor: Coordinator; readonly request: Request; readonly outcome: Outcome }
	| { readonly kind: "crash"; readonly actor: Coordinator }
	| { readonly kind: "human"; readonly block: BlockId; readonly expected: string; readonly text: string; readonly refusal: string | null };
type Tamper = "none" | "shared-coordinator-slot" | "human-edit-without-cas" | "dropped-writes";

const ROOT = resolve(import.meta.dir, "..");
const TEMPLATE: DocRef = { kind: "template" };
const TITLE = "Original";
const A_REQUESTS: readonly (readonly [string, Request])[] = [
	["a1", { op: "hello", args: { session: "session-a", pane: "pane-a" } }],
	["a2", { op: "lock", args: { block: "b1" } }],
	["a3", { op: "set", args: { block: "b1", field: "title", value: "From A" } }],
];

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function replyOf(line: string): { readonly id: string; readonly outcome: Outcome } | null {
	const frame: unknown = JSON.parse(line);
	if (typeof frame !== "object" || frame === null || !("id" in frame) || typeof frame.id !== "string" || !("ok" in frame)) return null;
	if (frame.ok === true) return { id: frame.id, outcome: { ok: true } };
	const code =
		"error" in frame && typeof frame.error === "object" && frame.error !== null && "code" in frame.error ? frame.error.code : null;
	return { id: frame.id, outcome: { ok: false, code: String(code) } };
}

async function crashableCoordinator(
	endpoint: string,
): Promise<{ readonly outcomes: ReadonlyMap<string, Outcome>; crash(): Promise<void> }> {
	const script = `import { IpcConnection } from "@oh-my-pi/pi-natives";
const connection = await IpcConnection.connect(${JSON.stringify(endpoint)}, { framing: "lines" });
connection.start((line) => console.log(line), () => {});
for (const [id, request] of ${JSON.stringify(A_REQUESTS)}) connection.send(JSON.stringify({ id, ...request }));`;
	const child = Bun.spawn([process.execPath, "-e", script], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
	cleanups.push(() => {
		child.kill("SIGKILL");
	});
	const outcomes = new Map<string, Outcome>();
	const decoder = new TextDecoder();
	let pending = "";
	for await (const chunk of child.stdout) {
		pending += decoder.decode(chunk, { stream: true });
		const lines = pending.split("\n");
		pending = lines.pop() ?? "";
		for (const reply of lines.map(replyOf)) if (reply !== null) outcomes.set(reply.id, reply.outcome);
		if (outcomes.size === A_REQUESTS.length) break;
	}
	if (outcomes.size !== A_REQUESTS.length) throw new Error(`coordinator A ended early: ${await new Response(child.stderr).text()}`);
	return {
		outcomes,
		async crash() {
			child.kill("SIGKILL");
			await child.exited;
		},
	};
}

async function liveCoordinator(endpoint: string): Promise<(request: Request) => Promise<Outcome>> {
	const connection = await IpcConnection.connect(endpoint, { framing: "lines" });
	cleanups.push(() => connection.destroy());
	const waiting = new Map<string, (outcome: Outcome) => void>();
	connection.start(
		(line) => {
			const reply = replyOf(line);
			if (reply !== null) waiting.get(reply.id)?.(reply.outcome);
		},
		() => {},
	);
	let sequence = 0;
	return (request) => {
		const id = `b${++sequence}`;
		const answered = Promise.withResolvers<Outcome>();
		waiting.set(id, answered.resolve);
		connection.send(JSON.stringify({ id, ...request }));
		return answered.promise;
	};
}

function arbiter(core: Core, tamper: Tamper): K1Handler {
	if (tamper !== "shared-coordinator-slot") return core;
	let owner: Connection | null = null;
	return {
		connected: (conn) => core.connected(conn),
		disconnected(conn) {
			if (conn === owner) owner = null;
			core.disconnected(conn);
		},
		async handle(conn, id, request) {
			const outcome = await core.handle(owner !== null && request.op !== "hello" ? owner : conn, id, request);
			if (request.op === "hello" && outcome.ok) owner = conn;
			return outcome;
		},
	};
}

function humanEdit(core: Core, tamper: Tamper, expected: string, text: string): Step {
	const current = core.view(TEMPLATE).blocks.find((item) => item.block.id === "b1")?.block.title ?? expected;
	const refusal = core.edit(TEMPLATE, "b1", "title", tamper === "human-edit-without-cas" ? current : expected, text);
	return { kind: "human", block: "b1", expected, text, refusal };
}

type Real = { readonly kind: "real" };
type StandIn<T> = { readonly kind: "stand-in"; readonly stand: T; readonly drift: string; readonly backstop: string };
type TraceBoundaries = { readonly [Port in keyof CoreDeps]-?: Real | StandIn<NonNullable<CoreDeps[Port]>> } & {
	readonly coordinators: StandIn<{ readonly crashable: typeof crashableCoordinator; readonly live: typeof liveCoordinator }>;
	readonly human: StandIn<typeof humanEdit>;
};

const TRACE_BOUNDARIES = {
	store: { kind: "real" },
	references: { kind: "real" },
	checks: { kind: "real" },
	now: { kind: "real" },
	scheduler: { kind: "real" },
	fetcher: {
		kind: "stand-in",
		stand: { fetch: async () => ({ ok: true, at: 0, value: { kind: "file", text: "" } }) },
		drift:
			"real file, HTTP and GitHub reference fetches: latency, redirects, rate limits, expired credentials and content that changes between fetch and compile never enter the trace",
		backstop: "no suite runs src/service/fetch.ts against real targets; compile a Playbook with file and https references before a release",
	},
	panes: {
		kind: "stand-in",
		stand: { ownPane: () => "service-pane", focusPane: async () => ({ ok: true }) },
		drift:
			"the Tern session daemon: real pane ids, `tern focus` refusing a parked or closed pane, and the service's own pane closing under it",
		backstop:
			"test/service-open.test.ts and the playbook-show cases of test/extension-commands.test.ts drive the tern CLI argv against a fake tern; a real Tern daemon only in the tern skill's real-window run",
	},
	coordinators: {
		kind: "stand-in",
		stand: { crashable: crashableCoordinator, live: liveCoordinator },
		drift:
			"omp coordinator sessions: the host's session_start/session_shutdown order, K1Client's hello on reconnect and lock ids, and how a crashed or suspended omp leaves its socket are replaced by raw K1 frames from a SIGKILLed bun child",
		backstop:
			"test/extension-*.test.ts and test/client.test.ts run the real extension and K1Client against a fake document service; a real omp coordinator in a Tern pane (omp-maintenance e2e) before a release",
	},
	human: {
		kind: "stand-in",
		stand: humanEdit,
		drift:
			"the person editing in the pane: the title the rendered card showed, keyboard input and redraw timing reach Core only as a direct core.edit with the title last seen",
		backstop:
			'test/ui.test.ts "stale inline edits cannot overwrite a concurrent title change" drives the pane over TSP keys into the same Core; real keyboard input only in the tern skill\'s real-window run',
	},
} satisfies TraceBoundaries;

async function play(tamper: Tamper): Promise<{ readonly trace: readonly Step[]; readonly disk: PlaybookDoc }> {
	const directory = mkdtempSync("/tmp/pb-k1-trace-");
	cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
	const disk = createStore(join(directory, "book.yaml"));
	const document: PlaybookDoc = {
		title: "Book",
		blocks: [
			{ id: "b1", title: TITLE, content: { kind: "task", body: "Body" }, progress: { kind: "tracked", status: "todo", report: null } },
		],
	};
	disk.write(TEMPLATE, disk.serialize(document, null));
	const store: Store = tamper === "dropped-writes" ? { ...disk, write: () => {} } : disk;
	const core = new Core({
		store,
		references,
		checks,
		fetcher: TRACE_BOUNDARIES.fetcher.stand,
		panes: TRACE_BOUNDARIES.panes.stand,
	});
	expect(core.load()).toBeNull();
	cleanups.push(() => core.stop());
	const endpoint = ipcEndpoint(directory, "service");
	const inner = arbiter(core, tamper);
	const aClosed = Promise.withResolvers<void>();
	let first: Connection | null = null;
	const server = await serveK1(endpoint, {
		connected(conn) {
			first ??= conn;
			inner.connected(conn);
		},
		disconnected(conn) {
			inner.disconnected(conn);
			if (conn === first) aClosed.resolve();
		},
		handle: (conn, id, request) => inner.handle(conn, id, request),
	});
	cleanups.push(() => server.close());

	const trace: Step[] = [];
	const a = await TRACE_BOUNDARIES.coordinators.stand.crashable(endpoint);
	for (const [id, request] of A_REQUESTS) {
		const outcome = a.outcomes.get(id);
		if (outcome === undefined) throw new Error(`coordinator A got no reply to ${id}`);
		trace.push({ kind: "request", actor: "A", request, outcome });
	}
	const b = await TRACE_BOUNDARIES.coordinators.stand.live(endpoint);
	const fromB = async (request: Request): Promise<void> => {
		trace.push({ kind: "request", actor: "B", request, outcome: await b(request) });
	};
	const human = (expected: string, text: string): void => {
		trace.push(TRACE_BOUNDARIES.human.stand(core, tamper, expected, text));
	};

	await fromB({ op: "hello", args: { session: "session-b", pane: "pane-b" } });
	await fromB({ op: "lock", args: { block: "b1" } });
	await a.crash();
	await aClosed.promise;
	trace.push({ kind: "crash", actor: "A" });
	await fromB({ op: "hello", args: { session: "session-b", pane: "pane-b" } });
	await fromB({ op: "lock", args: { block: "b1" } });
	await fromB({ op: "set", args: { block: "b1", field: "title", value: "From B" } });
	human("From A", "Stale human");
	human("From B", "Human");
	await fromB({ op: "set", args: { block: "b1", field: "title", value: "After interrupt" } });

	server.close();
	core.stop();
	const persisted = disk.readTemplate();
	if (!persisted.ok) throw new Error(persisted.error);
	return { trace, disk: persisted.doc };
}

function violations(trace: readonly Step[], disk: PlaybookDoc): string[] {
	const found: string[] = [];
	let coordinator: Coordinator | null = null;
	const locks = new Map<BlockId, Coordinator>();
	const titles = new Map<BlockId, string>([["b1", TITLE]]);
	trace.forEach((step, index) => {
		switch (step.kind) {
			case "crash":
				if (coordinator === step.actor) coordinator = null;
				for (const [block, holder] of locks) if (holder === step.actor) locks.delete(block);
				return;
			case "human": {
				if (step.refusal !== null) return;
				const current = titles.get(step.block);
				if (step.expected !== current)
					found.push(`#${index} human edit of ${step.block} title expected "${step.expected}" but replaced "${current}"`);
				titles.set(step.block, step.text);
				locks.delete(step.block);
				return;
			}
			case "request": {
				const { actor, request, outcome } = step;
				if (!outcome.ok) return;
				if (request.op === "hello") {
					if (coordinator !== null && coordinator !== actor)
						found.push(`#${index} ${actor} hello succeeded while ${coordinator} held the coordinator slot`);
					coordinator = actor;
					return;
				}
				if (coordinator !== actor)
					found.push(`#${index} ${actor} ${request.op} succeeded while ${coordinator ?? "no one"} held the coordinator slot`);
				if (request.op === "lock") locks.set(request.args.block, actor);
				else if (request.op === "unlock") locks.delete(request.args.block);
				else if (request.op === "set") {
					if (locks.get(request.args.block) !== actor) found.push(`#${index} ${actor} set ${request.args.block} without holding its lock`);
					if (request.args.field === "title") titles.set(request.args.block, request.args.value);
				}
				return;
			}
		}
	});
	for (const [block, title] of titles) {
		const stored = disk.blocks.find((item) => item.id === block)?.title;
		if (stored !== title) found.push(`${block} title on disk is "${stored}", the last acknowledged write is "${title}"`);
	}
	return found;
}

function summary(step: Step): string {
	switch (step.kind) {
		case "request":
			return `${step.actor} ${step.request.op} ${step.outcome.ok ? "ok" : step.outcome.code}`;
		case "crash":
			return `${step.actor} crashed`;
		case "human":
			return `human edit ${step.refusal === null ? "applied" : "refused"}`;
	}
}

test("over the real K1 endpoint one coordinator holds the slot, a crash frees it and its lock, stale human edits are refused, and acknowledged writes reach disk", async () => {
	const { trace, disk } = await play("none");
	expect(trace.map(summary)).toEqual([
		"A hello ok",
		"A lock ok",
		"A set ok",
		"B hello Busy",
		"B lock Busy",
		"A crashed",
		"B hello ok",
		"B lock ok",
		"B set ok",
		"human edit refused",
		"human edit applied",
		"B set NotLocked",
	]);
	expect(violations(trace, disk)).toEqual([]);
});

test("the oracle names the step where an arbiter lets a second connection act while another holds the coordinator slot", async () => {
	const { trace, disk } = await play("shared-coordinator-slot");
	expect(violations(trace, disk)).toEqual(["#4 B lock succeeded while A held the coordinator slot"]);
});

test("the oracle names each human edit applied over a title it never saw", async () => {
	const { trace, disk } = await play("human-edit-without-cas");
	expect(violations(trace, disk)).toEqual([
		'#9 human edit of b1 title expected "From A" but replaced "From B"',
		'#10 human edit of b1 title expected "From B" but replaced "Stale human"',
	]);
});

test("the oracle names the block whose acknowledged write never reached disk", async () => {
	const { trace, disk } = await play("dropped-writes");
	expect(violations(trace, disk)).toEqual(['b1 title on disk is "Original", the last acknowledged write is "Human"']);
});
