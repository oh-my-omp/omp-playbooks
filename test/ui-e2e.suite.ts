import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
	defineUiE2eSuite,
	type TernScreen,
	type TuiScreen,
	type TuiTextMatch,
	ternStyleKey,
	ternStylesDiffer,
	tuiColorKey,
	tuiStyleKey,
	tuiStylesDiffer,
	type UiE2eFixtureContext,
	type UiE2eFixtureRun,
	type UiE2eRequest,
	type UiE2eTurn,
} from "../omomp-shared/ui-e2e.ts";

const EXTENSION = "src/extension/index.ts";
const SERVICE_ENTRY = path.resolve(import.meta.dir, "../src/service/main.ts");
const DOC = "playbook.yaml";
// The extension acts only in a Tern pane (a numeric `TERN_PANE`). Each run gets this made-up pane and a TMPDIR of its
// own, so its pane and document endpoints never meet the omp or document service of the machine running the suite.
const COORDINATOR_PANE = "7";
const SERVICE_READY_MS = 15_000;
const NOTICE_HEADER = "This is a Playbook document service notice, not a user message";

const PLAYBOOK = `title: UI E2E plan
blocks:
  - id: b1
    title: General rules
    body: |
      ## A Where · Scope
      Every execution block of this Playbook.

      ## B What · Constraint
      Read-only checks; change no file.

      ## C How · Practice
      Stop and report when something needs changing.
    task: false
  - id: b2
    title: Review the plan
    body: |
      ## A Where · What to review
      The cache rollout.

      ## B What · Output
      List three boundaries to verify.

      ## C How · Practice
      ((b1))
    status: todo
  - id: b3
    title: Broken reference
    body: |
      ## A Where · Input
      ((b9))

      ## B What · Output
      Nothing.

      ## C How · Practice
      Nothing.
    status: todo
`;

/** Answers each request with the turn at the position of the tool results the conversation holds so far. */
function scripted(turns: readonly UiE2eTurn[]): (request: UiE2eRequest) => UiE2eTurn | undefined {
	return (request) =>
		turns[
			request.messages.filter((message) => typeof message === "object" && message !== null && "role" in message && message.role === "tool")
				.length
		];
}

async function isolatedPane(): Promise<{ readonly tmp: string; readonly env: Readonly<Record<string, string>> }> {
	const tmp = await mkdtemp("/tmp/omp-pb-e2e-");
	return { tmp, env: { TERN_PANE: COORDINATOR_PANE, TMPDIR: tmp } };
}

/**
 * Writes the Playbook into the run's workspace and starts its document service from this checkout, the process the
 * `playbook_open` pane split would start, so the extension connects to a live service without a Tern session daemon.
 * The service shares the run's TMPDIR and sees no `TERN_*` variable of the shell that started the suite.
 */
async function startDocumentService(context: UiE2eFixtureContext): Promise<UiE2eFixtureRun> {
	const doc = path.join(context.cwd, DOC);
	await writeFile(doc, PLAYBOOK);
	const { tmp, env } = await isolatedPane();
	const frames = path.join(tmp, "service.tsp");
	const errors = path.join(tmp, "service.err");
	const service = Bun.spawn([process.execPath, SERVICE_ENTRY, doc], {
		cwd: context.cwd,
		env: { ...Object.fromEntries(Object.entries(context.env).filter(([name]) => !name.startsWith("TERN_"))), TMPDIR: tmp },
		stdin: "ignore",
		stdout: Bun.file(frames),
		stderr: Bun.file(errors),
	});
	const stop = async (): Promise<void> => {
		service.kill();
		await service.exited;
		await rm(tmp, { recursive: true, force: true });
	};
	// The service listens on its endpoint before it draws its pane, so its first frame means omp can connect.
	const deadline = performance.now() + SERVICE_READY_MS;
	while (((await stat(frames).catch(() => undefined))?.size ?? 0) === 0) {
		if (service.exitCode !== null || performance.now() > deadline) {
			const stderr = await readFile(errors, "utf8").catch(() => "");
			await stop();
			throw new Error(`the document service for ${doc} did not start (exit ${service.exitCode}): ${stderr}`);
		}
		await Bun.sleep(50);
	}
	return { env, cleanup: stop };
}

type TimelineEntry = { readonly type: string; readonly origin: string; readonly data: Readonly<Record<string, unknown>> };

/** The Playbook's own execution log as the document service wrote it. */
async function timeline(cwd: string): Promise<readonly TimelineEntry[]> {
	const text = await readFile(path.join(cwd, `${DOC}.log.jsonl`), "utf8");
	return text
		.trim()
		.split("\n")
		.map((line) => {
			const record: { readonly entry: TimelineEntry } = JSON.parse(line);
			return record.entry;
		});
}

/** The match of `text` on `row`. */
function tuiOn(screen: TuiScreen, row: number, text: string): TuiTextMatch {
	const match = screen.findText(text).find((found) => found.row === row);
	assert.ok(match !== undefined, `${JSON.stringify(text)} is not on row ${row}\n${screen.dumpAnnotated()}`);
	return match;
}

/** The first `key  value` row of a kv drawn in the terminal. */
function tuiKv(screen: TuiScreen, key: string, value: string): { readonly key: TuiTextMatch; readonly value: TuiTextMatch } {
	const found = screen.findText(value).find((match) => {
		const line = match.lineText.trim();
		return line.startsWith(key) && line.endsWith(value) && line.slice(key.length, line.length - value.length).trim() === "";
	});
	assert.ok(found !== undefined, `no "${key}  ${value}" row\n${screen.dumpAnnotated()}`);
	return { key: tuiOn(screen, found.row, key), value: found };
}

/** Every kv drawn in Tern as `[key, value]` pairs, in document order. */
async function ternKv(screen: TernScreen): Promise<readonly (readonly [string, string])[]> {
	const [keys, values] = await Promise.all([screen.tree(".sf-kv-k"), screen.tree(".sf-kv-v")]);
	assert.equal(keys.length, values.length, "every Tern kv key has a value");
	return keys.map((key, index) => [key.text, values[index]?.text ?? ""] as const);
}

type Card = { readonly label: string; readonly summary?: string; readonly kv: readonly (readonly [key: string, value: string])[] };

const REFUSED_REASON = "playbook_run requires either start_name or finish_run, not both";

const CARDS: readonly Card[] = [
	{
		label: "Playbook: open",
		summary: "playbook.yaml",
		kv: [
			["Document", "playbook.yaml"],
			["Blocks", "3"],
			["Runs", "0"],
		],
	},
	{
		label: "Playbook: edit structure",
		summary: "add task “Check the rollback” end",
		kv: [
			["Added", "task block"],
			["Block", "b4"],
			["Title", "Check the rollback"],
			["Position", "end"],
		],
	},
	{
		label: "Playbook: compile",
		summary: "b2",
		kv: [
			["Blocks", "b2"],
			["Sources", "1"],
		],
	},
	{
		label: "Playbook: compile",
		summary: "b3",
		kv: [
			["Blocks", "b3"],
			["Compile error", "UnknownBlock"],
		],
	},
	{
		label: "Playbook: Run",
		kv: [
			["Error", "BadValue"],
			["Reason", REFUSED_REASON],
		],
	},
];

const ROLLBACK_BODY = "## A Where · Scope\nThe rollback.\n\n## B What · Output\nA list.\n\n## C How · Practice\nRead only.";

/** The replayed notices' document; the fixture sets it, the same run's assertions read it. */
const replay = { doc: "" };

function eventSession(cwd: string): string {
	const doc = path.join(cwd, DOC);
	const at = (second: number): string => new Date(Date.UTC(2026, 11, 12, 0, 0, second)).toISOString();
	const notice = (id: string, parentId: string, second: number, next: string, details: readonly Record<string, unknown>[]) => ({
		type: "custom_message",
		id,
		parentId,
		timestamp: at(second),
		customType: "playbook-event",
		content: `${NOTICE_HEADER}\n${next}`,
		display: true,
		details: { events: details.map((event) => ({ doc, ...event })) },
	});
	const entries = [
		{ type: "session", version: 3, id: "01a26a27-0000-7000-8000-00000000e2e1", timestamp: at(0), cwd },
		{
			type: "message",
			id: "e2e00001",
			parentId: null,
			timestamp: at(1),
			message: { role: "user", content: [{ type: "text", text: "Coordinate the cache plan" }], timestamp: Date.parse(at(1)) },
		},
		notice("e2e00002", "e2e00001", 2, "NEXT-LAUNCH: run playbook.agent for each requested block.", [
			{ event: "launch_requested", data: { run: "r1", blocks: ["b2", "b3"] } },
			{ event: "launch_requested", data: { blocks: ["b2"] } },
		]),
		notice("e2e00003", "e2e00002", 3, "NEXT-STOP: execute playbook.stop for l3.", [
			{ event: "stop_requested", data: { run: "r1", block: "b2", launches: [{ id: "l3" }] } },
		]),
		notice("e2e00004", "e2e00003", 4, "NEXT-REVISION: revise the design of b4.", [
			{ event: "revision_requested", data: { block: "b4", revision: 2 } },
		]),
	];
	return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

const EVENT_HEADS = [
	"Playbook · Launch requested",
	"Playbook · Launch requested",
	"Playbook · Stop requested",
	"Playbook · Change request submitted",
] as const;

const EVENT_NEXT_STEPS = ["NEXT-LAUNCH", "NEXT-STOP", "NEXT-REVISION"] as const;

function eventKv(doc: string): readonly (readonly [string, string])[] {
	return [
		["Document", doc],
		["Event", "Launch requested"],
		["Run", "r1"],
		["Blocks", "b2, b3"],
		["Document", doc],
		["Event", "Launch requested"],
		["Blocks", "b2"],
		["Document", doc],
		["Event", "Stop requested"],
		["Run", "r1"],
		["Blocks", "b2"],
		["Launch", "l3"],
		["Document", doc],
		["Event", "Change request submitted"],
		["Blocks", "b4"],
		["Change request", "#2"],
	];
}

const NO_FILE_NOTICE = "Please specify the Playbook file path";
const NO_PANE_NOTICE = "The document service is not in a pane managed by the session daemon";
const CONNECTED = "Playbook connected.";

export default defineUiE2eSuite({
	scenarios: [
		{
			id: "playbook-tool-cards",
			covers: [{ kind: "tool-render", file: EXTENSION }],
			async fixture(context) {
				const service = await startDocumentService(context);
				return {
					...service,
					async cleanup() {
						await service.cleanup?.();
						const added = (await timeline(context.cwd)).find((entry) => entry.type === "block_added");
						assert.deepEqual(
							added?.data,
							{ block: "b4", title: "Check the rollback", body: ROLLBACK_BODY },
							"the edit structure card reports a block the document service did not add",
						);
					},
				};
			},
			provider: {
				kind: "dynamic",
				reply: scripted([
					{ calls: [{ name: "playbook_open", arguments: { doc: DOC } }] },
					{ calls: [{ name: "playbook_edit_structure", arguments: { add: { title: "Check the rollback", body: ROLLBACK_BODY } } }] },
					{ calls: [{ name: "playbook_compile", arguments: { blocks: ["b2"] } }] },
					{ calls: [{ name: "playbook_compile", arguments: { blocks: ["b3"] } }] },
					{ calls: [{ name: "playbook_run", arguments: { start_name: "Smoke run", finish_run: "r1" } }] },
					{ text: "Playbook cards drawn." },
				]),
			},
			steps: [
				{ kind: "type", text: "open the playbook and try each tool" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: "Playbook cards drawn." },
				// Tern folds each tool into a line of the turn's work list; open the five cards to show their bodies.
				...CARDS.map(() => ({ kind: "tern-click", selector: ".sf-work-line:not(.open)" }) as const),
			],
			activationMarkers: ["Check the rollback", "UnknownBlock", REFUSED_REASON, "Playbook cards drawn."],
			assertCommon({ requests }) {
				const last = requests.at(-1);
				assert.ok(last !== undefined, "omp sent no request");
				for (const text of ["UnknownBlock", "BadValue", REFUSED_REASON]) {
					assert.ok(last.body.includes(text), `the model never received ${JSON.stringify(text)}`);
				}
			},
			assertTui({ screen }) {
				const heads = CARDS.map((card) => {
					const head = screen
						.findText(card.label)
						.find((match) =>
							card.summary === undefined
								? match.lineText.trim().endsWith(card.label)
								: match.lineText.includes(`${card.label} ${card.summary}`),
						);
					assert.ok(head !== undefined, `no head row for ${card.label} ${card.summary ?? ""}\n${screen.dumpAnnotated()}`);
					return head;
				});
				for (const [index, card] of CARDS.entries()) {
					const head = heads[index]!;
					const next = heads[index + 1]?.row ?? Number.POSITIVE_INFINITY;
					assert.ok(head.dominantStyle.bold, `the ${card.label} label is not bold: ${tuiStyleKey(head.dominantStyle)}`);
					const rows = card.kv.map(([key, value]) => {
						const row = tuiKv(screen, key, value);
						assert.ok(row.value.row > head.row && row.value.row < next, `"${key}  ${value}" is not in the ${card.label} card`);
						assert.ok(tuiStylesDiffer(row.key.dominantStyle, row.value.dominantStyle), `the "${key}" key looks like its value`);
						return row;
					});
					if (card.summary !== undefined) {
						const summary = tuiOn(screen, head.row, card.summary);
						assert.equal(
							tuiColorKey(summary.dominantStyle.fg),
							tuiColorKey(rows[0]!.key.dominantStyle.fg),
							`the ${card.label} summary is not muted like a kv key: ${tuiStyleKey(summary.dominantStyle)}`,
						);
						assert.ok(!summary.dominantStyle.bold, `the ${card.label} summary is bold`);
					}
				}

				const done = tuiKv(screen, "Blocks", "b2").value;
				const compileError = tuiKv(screen, "Compile error", "UnknownBlock").value;
				const refused = tuiKv(screen, "Error", "BadValue").value;
				const reason = tuiKv(screen, "Reason", REFUSED_REASON).value;
				assert.notEqual(
					tuiColorKey(compileError.dominantStyle.fg),
					tuiColorKey(done.dominantStyle.fg),
					`a compile error looks like a compiled block: ${tuiStyleKey(compileError.dominantStyle)}`,
				);
				for (const failed of [refused, reason]) {
					assert.equal(
						tuiColorKey(failed.dominantStyle.fg),
						tuiColorKey(compileError.dominantStyle.fg),
						"the refusal is not error-coloured",
					);
				}
				const [openHead, failedHead] = [heads[0]!, heads.at(-1)!];
				const glyph = (head: TuiTextMatch) => screen.rowAt(head.row)?.cells.find((cell) => cell.char.trim() !== "");
				const [okGlyph, failedGlyph] = [glyph(openHead), glyph(failedHead)];
				assert.ok(okGlyph !== undefined && failedGlyph !== undefined, "a card head has no status glyph");
				assert.ok(tuiStylesDiffer(okGlyph.style, failedGlyph.style), "the failed card's glyph looks like a done card's");
				assert.notEqual(tuiColorKey(failedHead.dominantStyle.bg), tuiColorKey(openHead.dominantStyle.bg), "the failed card is not marked");
			},
			async assertTern({ screen }) {
				const lines = await screen.tree(".sf-work-text");
				assert.deepEqual(
					lines.map((line) => line.text),
					CARDS.map((card) => card.label),
				);
				const cards = await screen.tree(".sf-tool");
				assert.deepEqual(
					cards.map((card) => (card.className.split(" ").includes("st-error") ? "error" : "done")),
					["done", "done", "done", "done", "error"],
				);
				assert.deepEqual(
					await ternKv(screen),
					CARDS.flatMap((card) => card.kv),
				);
				assert.deepEqual(
					(await screen.tree(".sf-kv-v .sf-t-error")).map((node) => node.text),
					CARDS.slice(3).flatMap((card) => card.kv.map(([, value]) => value)),
				);
				const compileError = await screen.findByText(".sf-t-error", "UnknownBlock");
				const done = await screen.findByText(".sf-kv-v", "Check the rollback");
				assert.ok(compileError !== undefined && done !== undefined, "the expanded cards lost their values");
				assert.ok(compileError.computed.visible && compileError.computed.rect[2] > 0, "the compile error is not visible");
				assert.ok(
					ternStylesDiffer(compileError.computed, done.computed),
					`a compile error (${ternStyleKey(compileError.computed)}) looks like a done value (${ternStyleKey(done.computed)})`,
				);
			},
		},
		{
			id: "playbook-event-replay",
			covers: [{ kind: "message-renderer", file: EXTENSION, name: "playbook-event" }],
			session: { kind: "resume", file: "events.jsonl" },
			rows: 60,
			async fixture(context) {
				replay.doc = path.join(context.cwd, DOC);
				await writeFile(replay.doc, PLAYBOOK);
				await writeFile(path.join(context.cwd, "events.jsonl"), eventSession(context.cwd));
				const { tmp, env } = await isolatedPane();
				return { env, cleanup: () => rm(tmp, { recursive: true, force: true }) };
			},
			provider: { kind: "dynamic", reply: () => ({ text: "Events read." }) },
			steps: [
				{ kind: "expect-text", text: "Change request submitted" },
				{ kind: "type", text: "what changed" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: "Events read." },
			],
			activationMarkers: ["Coordinate the cache plan", "Launch requested", "Stop requested", "Change request submitted", "Events read."],
			assertCommon({ requests }) {
				const live = requests.at(-1);
				assert.ok(live !== undefined, "omp sent no request after the replay");
				for (const text of [NOTICE_HEADER, ...EVENT_NEXT_STEPS]) {
					assert.ok(live.body.includes(text), `the replayed notice text ${JSON.stringify(text)} never reached the model`);
				}
			},
			assertTui({ screen }) {
				const heads = screen.findText("Playbook · ");
				assert.deepEqual(
					heads.map((head) => head.lineText.trim()),
					EVENT_HEADS,
				);
				for (const head of heads) assert.ok(tuiOn(screen, head.row, "Playbook").dominantStyle.bold, `${head.lineText.trim()} is not bold`);
				for (const [key, value] of eventKv(replay.doc)) tuiKv(screen, key, value);
				const document = tuiKv(screen, "Document", replay.doc).value;
				const event = tuiKv(screen, "Event", "Launch requested").value;
				const run = tuiKv(screen, "Run", "r1").value;
				assert.ok(tuiStylesDiffer(document.dominantStyle, event.dominantStyle), "the document is not drawn as a path");
				assert.ok(tuiStylesDiffer(run.dominantStyle, event.dominantStyle), "the Run id is not drawn as code");
				for (const hidden of [NOTICE_HEADER, ...EVENT_NEXT_STEPS]) {
					assert.equal(screen.findText(hidden).length, 0, `the notice text ${JSON.stringify(hidden)} leaked into the transcript`);
				}
			},
			async assertTern({ screen }) {
				assert.deepEqual(
					(await screen.tree(".sf-section-head")).map((head) => head.text),
					EVENT_HEADS,
				);
				assert.deepEqual(
					(await screen.tree(".sf-section-head .sf-t-strong")).map((node) => node.text),
					EVENT_HEADS.map(() => "Playbook"),
				);
				assert.deepEqual(await ternKv(screen), eventKv(replay.doc));
				assert.deepEqual(
					(await screen.tree(".sf-kv-v .sf-t-code")).map((node) => node.text),
					["r1", "b2, b3", "b2", "r1", "b2", "l3", "b4"],
				);
				const code = await screen.findByText(".sf-kv-v .sf-t-code", "l3");
				const plain = await screen.findByText(".sf-kv-v", "Stop requested");
				assert.ok(code !== undefined && plain !== undefined, "the stop notice lost its values");
				assert.ok(ternStylesDiffer(code.computed, plain.computed), `the Launch id (${ternStyleKey(code.computed)}) is not drawn as code`);
				const nodes = await screen.tree();
				for (const hidden of [NOTICE_HEADER, ...EVENT_NEXT_STEPS]) {
					assert.ok(!nodes.some((node) => node.text.includes(hidden)), `the notice text ${JSON.stringify(hidden)} leaked into Tern`);
				}
			},
		},
		{
			id: "playbook-commands",
			covers: [
				{ kind: "command", file: EXTENSION, name: "playbook-add" },
				{ kind: "command", file: EXTENSION, name: "playbook-show" },
			],
			async fixture(context) {
				const service = await startDocumentService(context);
				return {
					...service,
					async cleanup() {
						await service.cleanup?.();
						const posts = (await timeline(context.cwd)).filter((entry) => entry.type === "post");
						assert.equal(posts.length, 1, "/playbook-add did not write exactly one record");
						const [post] = posts;
						assert.equal(post?.origin, "human");
						assert.deepEqual(
							{ kind: post?.data.kind, text: post?.data.text, block: post?.data.block },
							{ kind: "result", text: CONNECTED, block: "b2" },
							"/playbook-add wrote other choices than the form was given",
						);
						assert.equal(typeof post?.data.quote, "string", "/playbook-add did not quote the session message");
					},
				};
			},
			provider: {
				kind: "dynamic",
				reply: scripted([{ calls: [{ name: "playbook_open", arguments: { doc: DOC } }] }, { text: CONNECTED }]),
			},
			steps: [
				{ kind: "type", text: "/playbook-show" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: NO_FILE_NOTICE },
				{ kind: "type", text: "open the playbook" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: CONNECTED },
				{ kind: "type", text: "/playbook-add" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: "Choose record kind" },
				{ kind: "tern-shot", name: "add-record-form" },
				// Keep the newest message, pick "Playbook itself", move to "Result" and pick it, then submit.
				{ kind: "key", combo: "Enter" },
				{ kind: "key", combo: "Enter" },
				{ kind: "key", combo: "ArrowDown" },
				{ kind: "key", combo: "Enter" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: "Choose block" },
				{ kind: "tern-shot", name: "add-block-form" },
				// From "Not about a block" past b1 to b2, then submit.
				{ kind: "key", combo: "ArrowRight" },
				{ kind: "key", combo: "ArrowRight" },
				{ kind: "key", combo: "Enter" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: "Playbook timeline entry 1 written" },
				{ kind: "type", text: "/playbook-show" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: NO_PANE_NOTICE },
			],
			activationMarkers: [NO_FILE_NOTICE, CONNECTED, NO_PANE_NOTICE],
			assertCommon({ requests }) {
				assert.equal(requests.length, 2, "a command sent a prompt to the model");
			},
			assertTui({ screen }) {
				const prose = screen.findText(CONNECTED).find((match) => match.lineText.trim() === CONNECTED);
				assert.ok(prose !== undefined, `the assistant reply is missing\n${screen.dumpAnnotated()}`);
				for (const notice of [NO_FILE_NOTICE, NO_PANE_NOTICE]) {
					const shown = screen.findText(notice)[0];
					assert.ok(shown !== undefined, `${notice} is not shown\n${screen.dumpAnnotated()}`);
					assert.notEqual(
						tuiColorKey(shown.dominantStyle.fg),
						tuiColorKey(prose.dominantStyle.fg),
						`"${notice}" is not drawn as an error: ${tuiStyleKey(shown.dominantStyle)}`,
					);
				}
				assert.ok(
					screen.findText("Choose record kind").length === 0 && screen.findText("Choose block").length === 0,
					"a /playbook-add form stayed open",
				);
			},
			async assertTern({ screen }) {
				const nodes = await screen.tree();
				for (const notice of [NO_FILE_NOTICE, NO_PANE_NOTICE]) {
					const shown = nodes.find((node) => node.text === notice);
					assert.ok(shown !== undefined && shown.rect[2] > 0 && shown.rect[3] > 0, `${notice} is not visible in Tern`);
				}
				assert.ok(
					!nodes.some((node) => node.text === "Choose record kind" || node.text === "Choose block"),
					"a /playbook-add form stayed open",
				);
			},
		},
	],
});
