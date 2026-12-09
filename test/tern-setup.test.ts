import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { createFakeTern, TERN_PLUGIN_DIR } from "./fake-tern";

const ENTRY = resolve(import.meta.dir, "../src/extension/tern-setup.ts");

async function setupIn(path: string): Promise<{ exit: number; stderr: string; state: unknown }> {
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`const { ensureTernPlugin } = await import(${JSON.stringify(ENTRY)}); console.log(JSON.stringify(await ensureTernPlugin()));`,
		],
		{ env: { ...process.env, PATH: path }, stdout: "pipe", stderr: "pipe" },
	);
	const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	return { exit, stderr, state: stdout === "" ? null : JSON.parse(stdout) };
}

test("with no tern on PATH, setup reports absent instead of throwing", async () => {
	const emptyPath = await mkdtemp("/tmp/pb-no-tern-");
	try {
		expect(await setupIn(emptyPath)).toEqual({ exit: 0, stderr: "", state: { kind: "absent" } });
	} finally {
		await rm(emptyPath, { recursive: true, force: true });
	}
});

test("with tern on PATH, setup links the plugin directory and reloads Tern from the loaded version to the manifest's", async () => {
	const tern = await createFakeTern("0.0.0");
	try {
		expect(await setupIn(`${tern.bin}:/usr/bin:/bin`)).toEqual({
			exit: 0,
			stderr: "",
			state: { kind: "reloaded", from: "0.0.0", to: tern.version },
		});
		expect(await Bun.file(`${tern.plugins}/omp-playbooks.path`).text()).toBe(await realpath(TERN_PLUGIN_DIR));
	} finally {
		await rm(tern.dir, { recursive: true, force: true });
	}
});
