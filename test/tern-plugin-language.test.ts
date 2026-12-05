import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LuauState, type LuauTable } from "luau-web";

const WINDOW = path.join(import.meta.dir, "..", "tern-plugin", "window.luau");

type Language = "en" | "zh";

type Vector = { readonly name: string; readonly env: Readonly<Record<string, string>>; readonly language: Language };

type Command = { readonly id: unknown; readonly title: unknown };

type Loaded = { readonly commands: readonly Command[]; readonly fsCalls: readonly string[] };

const TITLE: Readonly<Record<Language, string>> = { en: "Playbook: open", zh: "Playbook: 打开" };

const scratch = mkdtempSync(path.join(tmpdir(), "playbooks-luau-lang-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function agentDirWithChinese(): string {
	const agent = path.join(scratch, ".omp", "agent");
	mkdirSync(agent, { recursive: true });
	writeFileSync(path.join(agent, "omomp.yml"), "omomp-lang:\n  language: zh\n");
	return agent;
}

const agent = agentDirWithChinese();

const VECTORS: readonly Vector[] = [
	{ name: 'OMOMP_LANG=" ZH "', env: { OMOMP_LANG: " ZH " }, language: "zh" },
	{ name: "OMOMP_LANG=zh-CN, LANG=en_US.UTF-8", env: { OMOMP_LANG: "zh-CN", LANG: "en_US.UTF-8" }, language: "en" },
	{ name: 'LC_ALL="", LC_MESSAGES=zh_CN.UTF-8', env: { LC_ALL: "", LC_MESSAGES: "zh_CN.UTF-8" }, language: "zh" },
	{ name: "LC_ALL=C, LANG=zh_CN.UTF-8", env: { LC_ALL: "C", LANG: "zh_CN.UTF-8" }, language: "en" },
	{ name: "nothing set", env: {}, language: "en" },
	{
		name: "no OMOMP_LANG, agent dir omomp.yml says zh, LANG=en_US.UTF-8",
		env: { HOME: scratch, PI_CODING_AGENT_DIR: agent, LANG: "en_US.UTF-8" },
		language: "en",
	},
];

async function loadWindow(env: Readonly<Record<string, string>>): Promise<Loaded> {
	const commands: Command[] = [];
	const fsCalls: string[] = [];
	const state = await LuauState.createAsync({
		tern: {
			plugin: { dir: path.join(scratch, "plugins", "omp-playbooks") },
			getenv: (key: string): string | undefined => env[key],
			command: (definition: LuauTable): void => {
				commands.push({ id: definition.get("id"), title: definition.get("title") });
			},
			fs: {
				exists: (target: string): boolean => {
					fsCalls.push(target);
					return false;
				},
			},
			process: { run: (): void => {} },
		},
	});
	try {
		await state.loadstring(await Bun.file(WINDOW).text(), "window.luau", true)();
		return { commands, fsCalls };
	} finally {
		state.destroy();
	}
}

describe("tern-plugin/window.luau language resolution", () => {
	for (const vector of VECTORS) {
		test(`${vector.name} gives ${vector.language}`, async () => {
			const loaded = await loadWindow(vector.env);
			expect(loaded.commands).toEqual([{ id: "open", title: TITLE[vector.language] }]);
			expect(loaded.fsCalls).toEqual([]);
		});
	}
});
