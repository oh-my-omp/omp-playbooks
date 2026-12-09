import { afterAll, beforeAll } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { readPluginManifest } from "../omomp-shared/tern-plugin";
import { ensureTernPlugin } from "../src/extension/tern-setup";

let dir: string;

beforeAll(async () => {
	dir = await mkdtemp("/tmp/pb-tern-preload-");
	const plugins = `${dir}/plugins`;
	const manifest = await readPluginManifest(resolve(import.meta.dir, "../tern-plugin"), "omp-playbooks");
	if (!manifest.ok) throw new Error(`tern-plugin manifest: ${JSON.stringify(manifest.error)}`);
	const bin = `${dir}/bin`;
	await Bun.write(
		`${bin}/tern`,
		`#!/bin/sh
case "$2" in
	dir) printf '{\\n  "dir": "${plugins}"\\n}\\n' ;;
	link) mkdir -p '${plugins}'; printf '%s' "$3" > '${plugins}/omp-playbooks.path'; printf '{}\\n' ;;
	list) printf '{"plugins":[{"id":"omp-playbooks","version":"${manifest.value.version}","css":"","status":"ready"}]}\\n' ;;
	reload) printf '{}\\n' ;;
esac
`,
	);
	await chmod(`${bin}/tern`, 0o755);
	const path = process.env.PATH;
	process.env.PATH = `${bin}:${path ?? ""}`;
	try {
		await ensureTernPlugin();
	} finally {
		if (path === undefined) delete process.env.PATH;
		else process.env.PATH = path;
	}
});

afterAll(() => rm(dir, { recursive: true, force: true }));
