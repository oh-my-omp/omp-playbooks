import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Language, languageFrom } from "../omomp-shared/i18n";
import { loadWindow } from "./tern-window";

type Vector = { readonly name: string; readonly env: Readonly<Record<string, string>>; readonly language: Language };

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
	{ name: "OMOMP_LANG=EN over LANG=zh_CN.UTF-8", env: { OMOMP_LANG: "EN", LANG: "zh_CN.UTF-8" }, language: "en" },
	{ name: "OMOMP_LANG=fr falls through to LANG=zh_TW.UTF-8", env: { OMOMP_LANG: "fr", LANG: "zh_TW.UTF-8" }, language: "zh" },
	{ name: 'OMOMP_LANG="   " falls through to LC_MESSAGES=zh', env: { OMOMP_LANG: "   ", LC_MESSAGES: "zh" }, language: "zh" },
	{ name: "LC_ALL of tabs and spaces is skipped for LANG=zh_CN", env: { LC_ALL: " \t ", LANG: "zh_CN" }, language: "zh" },
	{ name: 'LANG="  ZH_cn.UTF-8" with leading blanks and upper case', env: { LANG: "  ZH_cn.UTF-8" }, language: "zh" },
	{ name: "LC_MESSAGES=en_US.UTF-8 shadows LANG=zh_CN.UTF-8", env: { LC_MESSAGES: "en_US.UTF-8", LANG: "zh_CN.UTF-8" }, language: "en" },
	{ name: "LANG=zhx is still a zh prefix", env: { LANG: "zhx" }, language: "zh" },
];

describe("tern-plugin/window.luau language resolution", () => {
	for (const vector of VECTORS) {
		test(`${vector.name} gives ${vector.language} in window.luau and in the TypeScript languageFrom`, async () => {
			const window = await loadWindow({ dir: path.join(scratch, "plugins", "omp-playbooks"), env: vector.env });
			try {
				expect(languageFrom(vector.env)).toBe(vector.language);
				expect(window.commands).toEqual([{ id: "open", title: TITLE[vector.language], icon: "file" }]);
				expect(window.fsCalls).toEqual([]);
			} finally {
				window.destroy();
			}
		});
	}
});
