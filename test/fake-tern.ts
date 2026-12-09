import { afterAll, beforeAll, expect } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { readPluginManifest } from "../omomp-shared/tern-plugin";
import { ensureTernPlugin } from "../src/extension/tern-setup";

export const TERN_PLUGIN_DIR = resolve(import.meta.dir, "../tern-plugin");

export type FakeTern = { readonly dir: string; readonly bin: string; readonly plugins: string; readonly version: string };

export async function createFakeTern(loaded?: string): Promise<FakeTern> {
	const manifest = await readPluginManifest(TERN_PLUGIN_DIR, "omp-playbooks");
	if (!manifest.ok || manifest.value.version === undefined) throw new Error(`tern-plugin manifest: ${JSON.stringify(manifest)}`);
	const version = manifest.value.version;
	const dir = await mkdtemp("/tmp/pb-fake-tern-");
	const plugins = `${dir}/plugins`;
	const state = `${dir}/loaded`;
	await Bun.write(state, loaded ?? version);
	await Bun.write(
		`${dir}/bin/tern`,
		`#!/bin/sh
case "$2" in
	dir) printf '{"dir": "%s"}\\n' '${plugins}' ;;
	link) mkdir -p '${plugins}'; printf '%s' "$3" > '${plugins}/omp-playbooks.path'; printf '{}\\n' ;;
	list) printf '{"plugins":[{"id":"omp-playbooks","version":"%s","css":"","status":"ready"}]}\\n' "$(cat '${state}')" ;;
	reload) printf '%s' '${version}' > '${state}'; printf '{}\\n' ;;
esac
`,
	);
	await chmod(`${dir}/bin/tern`, 0o755);
	return { dir, bin: `${dir}/bin`, plugins, version };
}

export function isolateTern(): void {
	let fake: FakeTern;
	let saved: Readonly<Record<"PATH" | "TERN_CONFIG_DIR" | "TERN_DAEMON_SOCKET", string | undefined>>;
	const restore = (key: keyof typeof saved): void => {
		const value = saved[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	beforeAll(async () => {
		saved = { PATH: process.env.PATH, TERN_CONFIG_DIR: process.env.TERN_CONFIG_DIR, TERN_DAEMON_SOCKET: process.env.TERN_DAEMON_SOCKET };
		fake = await createFakeTern();
		process.env.TERN_CONFIG_DIR = `${fake.dir}/config`;
		process.env.TERN_DAEMON_SOCKET = `${fake.dir}/daemon.sock`;
		process.env.PATH = `${fake.bin}:${saved.PATH ?? ""}`;
		try {
			expect(await ensureTernPlugin()).toEqual({ kind: "current", version: fake.version });
		} finally {
			restore("PATH");
		}
	});
	afterAll(async () => {
		restore("TERN_CONFIG_DIR");
		restore("TERN_DAEMON_SOCKET");
		await rm(fake.dir, { recursive: true, force: true });
	});
}
