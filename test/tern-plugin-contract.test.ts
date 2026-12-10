import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { readPluginManifest } from "../omomp-shared/tern-plugin";
import { TERN_PLUGIN_DIR } from "./fake-tern";
import { type Focus, type LoadedWindow, loadWindow, type ProcessResult, TERN_WINDOW_STAND_IN, type WindowHost } from "./tern-window";

const ROOT = path.resolve(import.meta.dir, "..");
const PACKAGE = z
	.object({ name: z.string(), version: z.string(), bin: z.object({ "omp-playbook": z.string() }) })
	.parse(await Bun.file(path.join(ROOT, "package.json")).json());
const MANIFEST = z
	.object({
		schema: z.literal(1),
		id: z.string(),
		name: z.string().min(1),
		version: z.string(),
		description: z.string().min(1),
		icon: z.string().min(1),
		window: z.string().min(1),
	})
	.strict();
const SERVICE_ENTRY = path.resolve(ROOT, PACKAGE.bin["omp-playbook"]);
const LUAU_ENTRY = `${TERN_PLUGIN_DIR}/../src/service/main.ts`;

const scratch = mkdtempSync(path.join(tmpdir(), "playbooks-tern-plugin-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const windows: LoadedWindow[] = [];
afterAll(() => {
	for (const window of windows.splice(0)) window.destroy();
});

async function window(host: Partial<WindowHost> = {}): Promise<LoadedWindow> {
	const loaded = await loadWindow({ dir: TERN_PLUGIN_DIR, env: { SHELL: "/bin/sh" }, exists: existsSync, ...host });
	windows.push(loaded);
	return loaded;
}

function document(): string {
	const directory = path.join(mkdtempSync(path.join(scratch, "doc-")), "it's a book");
	mkdirSync(directory);
	const doc = path.join(directory, "book.yaml");
	writeFileSync(doc, "title: Book\nblocks: []\n");
	return doc;
}

function ternBin(exit: number, stderr: string): { readonly bin: string; readonly capture: string } {
	const bin = mkdtempSync(path.join(scratch, "bin-"));
	const capture = path.join(bin, "args");
	writeFileSync(
		path.join(bin, "tern"),
		`#!/bin/sh\nprintf '%s\\n' "$@" >> '${capture}'\nprintf '%s' '{"block": 42}'\nprintf '%s' '${stderr}' >&2\nexit ${exit}\n`,
	);
	chmodSync(path.join(bin, "tern"), 0o755);
	symlinkSync(process.execPath, path.join(bin, "bun"));
	return { bin, capture };
}

async function runShellCommand(argv: readonly string[], bin: string): Promise<ProcessResult> {
	const [shell, login, line] = argv;
	expect([shell, login]).toEqual(["/bin/sh", "-lc"]);
	if (line === undefined) throw new Error(`no command line in ${JSON.stringify(argv)}`);
	const child = Bun.spawn(["/bin/sh", "-c", line], {
		env: { PATH: `${bin}:/usr/bin:/bin`, HOME: scratch, OMOMP_LANG: "en" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	return { status, stdout, stderr, timed_out: false };
}

function filePane(target: string): Focus {
	return { id: 7, pane: { kind: "file", path: target } };
}

describe(`tern-plugin against a stand-in for ${TERN_WINDOW_STAND_IN.replaces}`, () => {
	test("plugin.toml carries exactly the fields Tern reads, under the package's name and version, and the plugin directory ships only it and its window", async () => {
		const manifest = MANIFEST.parse(Bun.TOML.parse(await Bun.file(path.join(TERN_PLUGIN_DIR, "plugin.toml")).text()));
		expect([manifest.id, manifest.version]).toEqual([PACKAGE.name, PACKAGE.version]);
		expect(readdirSync(TERN_PLUGIN_DIR).sort()).toEqual(["plugin.toml", manifest.window].sort());
		expect(await readPluginManifest(TERN_PLUGIN_DIR, PACKAGE.name)).toEqual({
			ok: true,
			value: { id: PACKAGE.name, version: PACKAGE.version },
		});
	});

	test("the open command checks and runs the package's service entry, and main.ts --open splits the focused pane for that file", async () => {
		const doc = document();
		const tern = ternBin(0, "");
		const w = await window();
		await w.run(filePane(doc));
		expect(w.toasts).toEqual([]);
		expect(w.fsCalls).toEqual([LUAU_ENTRY]);
		expect(path.resolve(LUAU_ENTRY)).toBe(SERVICE_ENTRY);
		expect(w.runs).toHaveLength(1);
		const result = await runShellCommand(w.runs[0]!.argv, tern.bin);
		expect(result).toMatchObject({ status: 0, stderr: "" });
		const split = (await Bun.file(tern.capture).text()).trim().split("\n");
		expect(split.slice(0, 5)).toEqual(["split", "7", "right", "--cwd", path.dirname(realpathSync(doc))]);
		await w.runs[0]!.finish(result, true);
		expect(w.toasts).toEqual([]);
	});

	test("a failed open reaches the person as an error toast carrying main.ts's stderr, and nothing when the window is gone", async () => {
		const doc = document();
		const tern = ternBin(1, "split refused");
		const w = await window();
		await w.run(filePane(doc));
		const result = await runShellCommand(w.runs[0]!.argv, tern.bin);
		expect(result.status).toBe(5);
		expect(result.stderr).toBe("tern split exited with code 1: split refused\n");
		await w.runs[0]!.finish(result, false);
		expect(w.toasts).toEqual([]);
		await w.runs[0]!.finish(result, true);
		expect(w.toasts).toEqual([{ level: "error", text: "Playbook cannot be shown", sub: result.stderr }]);
	});

	test("on a Windows plugin directory the command hands bun its argv without a shell", async () => {
		const dir = "C:\\Users\\me\\omp-playbooks\\tern-plugin";
		const doc = "C:\\work\\it's a book\\book.yaml";
		const w = await window({ dir, exists: () => true });
		await w.run(filePane(doc));
		expect(w.runs.map((run) => run.argv)).toEqual([["bun", `${dir}/../src/service/main.ts`, "--open", doc, "7"]]);
	});

	test("without the service entry the command names the entry and the plugin to reinstall, and starts nothing", async () => {
		const w = await window({ exists: () => false });
		await w.run(filePane(document()));
		expect(w.runs).toEqual([]);
		expect(w.toasts).toEqual([
			{
				level: "error",
				text: `The document service entry is missing; reinstall the omp plugin ${PACKAGE.name}`,
				sub: LUAU_ENTRY,
			},
		]);
	});

	test("the palette offers open only while a file pane holding YAML has focus", async () => {
		const w = await window();
		const offered = [];
		for (const focus of [
			null,
			{ id: 7, pane: null },
			{ id: 7, pane: { kind: "terminal", path: "/w/book.yaml" } },
			{ id: 7, pane: { kind: "file" } },
			{ id: 7, pane: { kind: "file", path: "/w/book.md" } },
			{ id: 7, pane: { kind: "file", path: "/w/book.yaml.bak" } },
			{ id: 7, pane: { kind: "file", path: "/w/book.yaml" } },
			{ id: 7, pane: { kind: "file", path: "/w/book.yml" } },
		] satisfies Focus[])
			offered.push(await w.available(focus));
		expect(offered).toEqual([false, false, false, false, false, false, true, true]);
		await w.run({ id: 7, pane: { kind: "file", path: "/w/book.md" } });
		expect([w.runs, w.toasts, w.fsCalls]).toEqual([[], [], []]);
	});
});
