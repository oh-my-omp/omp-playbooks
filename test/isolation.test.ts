import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { checkIsolation } from "./isolation-gate";

const ROOT = path.resolve(import.meta.dir, "..");
const SCOPE = ["src/domain/**/*.ts", "src/service/draft/**/*.ts"];
const SOURCES = ["src/**/*.ts", "omomp-shared/**/*.ts"];

test("domain and draft modules reach no @oh-my-pi/pi-coding-agent module, directly or through the modules they import", async () => {
	expect(await checkIsolation({ root: ROOT, scope: SCOPE, sources: SOURCES })).toEqual([]);
});

let fixture: string;

const FIXTURE_FILES: Readonly<Record<string, string>> = {
	"tsconfig.json": JSON.stringify({
		compilerOptions: {
			target: "ESNext",
			module: "ESNext",
			moduleResolution: "bundler",
			strict: true,
			noEmit: true,
			skipLibCheck: true,
			allowImportingTsExtensions: true,
			types: [],
			paths: { "#agent": ["./node_modules/@oh-my-pi/pi-coding-agent/src/internal-urls/index.ts"] },
		},
	}),
	"src/domain/legal.ts":
		'import { ipcEndpoint } from "@oh-my-pi/pi-natives";\nimport { pure } from "./pure";\nexport const legal = [ipcEndpoint, pure];\n',
	"src/domain/pure.ts": "export const pure = 1;\n",
	"src/domain/direct.ts":
		'export const before = 1;\nimport { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";\nexport const router = InternalUrlRouter;\n',
	"src/domain/type-only.ts": 'import type { ToolInfo } from "@oh-my-pi/pi-coding-agent";\nexport type Info = ToolInfo;\n',
	"src/domain/reexport.ts": 'export { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";\n',
	"src/domain/dynamic.ts": 'export const load = () => import("@oh-my-pi/pi-coding-agent/internal-urls");\n',
	"src/domain/type-query.ts": 'export type Urls = typeof import("@oh-my-pi/pi-coding-agent/internal-urls");\n',
	"src/domain/required.ts": 'export const agent: unknown = require("@oh-my-pi/pi-coding-agent");\n',
	"src/domain/aliased.ts": 'import { InternalUrlRouter } from "#agent";\nexport const router = InternalUrlRouter;\n',
	"src/domain/computed.ts": "export const load = (name: string) => import(name);\n",
	"src/service/draft/transitive.ts": 'import { bridge } from "../bridge";\nexport const transitive = bridge;\n',
	"src/service/bridge.ts":
		'import { pure } from "../domain/pure";\nimport { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";\nexport const bridge = [pure, InternalUrlRouter];\n',
	"src/service/outside.ts": 'import "@oh-my-pi/pi-coding-agent";\n',
};

beforeAll(async () => {
	fixture = await mkdtemp("/tmp/pb-isolation-");
	await symlink(path.join(ROOT, "node_modules"), path.join(fixture, "node_modules"));
	for (const [file, text] of Object.entries(FIXTURE_FILES)) await Bun.write(path.join(fixture, file), text);
});

afterAll(() => rm(fixture, { recursive: true, force: true }));

test("the gate names the file, line and import chain of every way a scoped module can reach the forbidden package", async () => {
	expect(await checkIsolation({ root: fixture, scope: SCOPE, sources: ["src/**/*.ts"] })).toEqual([
		{ kind: "forbidden", file: "src/domain/aliased.ts", line: 1, specifier: "#agent", chain: ["src/domain/aliased.ts"] },
		{ kind: "computed", file: "src/domain/computed.ts", line: 1, chain: ["src/domain/computed.ts"] },
		{
			kind: "forbidden",
			file: "src/domain/direct.ts",
			line: 2,
			specifier: "@oh-my-pi/pi-coding-agent/internal-urls",
			chain: ["src/domain/direct.ts"],
		},
		{
			kind: "forbidden",
			file: "src/domain/dynamic.ts",
			line: 1,
			specifier: "@oh-my-pi/pi-coding-agent/internal-urls",
			chain: ["src/domain/dynamic.ts"],
		},
		{
			kind: "forbidden",
			file: "src/domain/reexport.ts",
			line: 1,
			specifier: "@oh-my-pi/pi-coding-agent/internal-urls",
			chain: ["src/domain/reexport.ts"],
		},
		{
			kind: "forbidden",
			file: "src/domain/required.ts",
			line: 1,
			specifier: "@oh-my-pi/pi-coding-agent",
			chain: ["src/domain/required.ts"],
		},
		{
			kind: "forbidden",
			file: "src/domain/type-only.ts",
			line: 1,
			specifier: "@oh-my-pi/pi-coding-agent",
			chain: ["src/domain/type-only.ts"],
		},
		{
			kind: "forbidden",
			file: "src/domain/type-query.ts",
			line: 1,
			specifier: "@oh-my-pi/pi-coding-agent/internal-urls",
			chain: ["src/domain/type-query.ts"],
		},
		{
			kind: "forbidden",
			file: "src/service/bridge.ts",
			line: 2,
			specifier: "@oh-my-pi/pi-coding-agent/internal-urls",
			chain: ["src/service/draft/transitive.ts", "src/service/bridge.ts"],
		},
	]);
});

test("a scope pattern that matches no file fails the gate instead of passing it empty", async () => {
	await expect(checkIsolation({ root: fixture, scope: ["src/draft/**/*.ts"], sources: ["src/**/*.ts"] })).rejects.toThrow(
		"src/draft/**/*.ts matches no file",
	);
});
