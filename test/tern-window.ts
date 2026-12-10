import path from "node:path";
import { LuauState, type LuauTable } from "luau-web";

export const WINDOW_SOURCE = path.join(import.meta.dir, "..", "tern-plugin", "window.luau");

export type PaneKind = "terminal" | "agent" | "plugin" | "browser" | "file" | "git";
export type PaneStub = { readonly kind: PaneKind; readonly path?: string };
export type Focus = { readonly id: number; readonly pane: PaneStub | null } | null;
export type ProcessResult = { readonly status: number; readonly stdout: string; readonly stderr: string; readonly timed_out: boolean };
export type Toast = { readonly level: string; readonly text: string; readonly sub: string | undefined };
export type WindowHost = {
	readonly dir: string;
	readonly env: Readonly<Record<string, string>>;
	readonly exists?: (target: string) => boolean;
};
export type ProcessRun = {
	readonly argv: readonly string[];
	finish(result: ProcessResult, windowOpen: boolean): Promise<void>;
};
export type LoadedWindow = {
	readonly commands: readonly { readonly id: unknown; readonly title: unknown; readonly icon: unknown }[];
	readonly fsCalls: readonly string[];
	readonly toasts: readonly Toast[];
	readonly runs: readonly ProcessRun[];
	available(focus: Focus): Promise<unknown>;
	run(focus: Focus): Promise<void>;
	destroy(): void;
};

export const TERN_WINDOW_STAND_IN = {
	replaces: "Tern's window-half Luau VM and the tern/cx API that tern-plugin/window.luau calls",
	backstop:
		"on each Tern upgrade, `tern plugin types <dir>` plus luau-lsp analysis of window.luau against the generated tern.d.luau, then one palette open in a real Tern window with the plugin linked (tern skill, real window)",
	drift: {
		"tern.plugin.dir": "the plugin is loaded from the linked package directory, so ../src/service/main.ts sits beside it",
		"tern.getenv": "the window reads the same OMOMP_LANG/LC_*/LANG values the omp process sees",
		"tern.command": "CommandDef keeps id/title/icon/available/run and title stays a string fixed at registration",
		"tern.fs.exists": "exists answers synchronously for a local absolute path",
		"tern.process.run":
			"argv runs without a shell, the callback gets (ProcessResult, cx | nil) and status/stderr keep their meaning; a GUI-started window's login shell finds bun on PATH",
		"cx.session:focused": "focused returns the numeric pane id that `tern split` accepts",
		"cx.session:pane": 'PaneInfo keeps kind = "file" and path for file panes',
		"cx:toast": 'toast keeps (level, text, sub) with "error" a valid ToastLevel',
	},
} as const;

type TernMember = keyof typeof TERN_WINDOW_STAND_IN.drift;

export async function loadWindow(host: WindowHost): Promise<LoadedWindow> {
	const definitions: LuauTable[] = [];
	const fsCalls: string[] = [];
	const toasts: Toast[] = [];
	const runs: ProcessRun[] = [];
	let focus: Focus = null;
	const stub: Record<TernMember, unknown> = {
		"tern.plugin.dir": host.dir,
		"tern.getenv": (key: string): string | undefined => host.env[key],
		"tern.command": (definition: LuauTable): void => {
			definitions.push(definition);
		},
		"tern.fs.exists": (target: string): boolean => {
			fsCalls.push(target);
			return host.exists?.(target) ?? false;
		},
		"tern.process.run": (argv: string[], callback: (result: ProcessResult, cx: unknown) => Promise<unknown>): void => {
			runs.push({
				argv,
				finish: async (result, windowOpen) => {
					await callback(result, windowOpen ? cx : null);
				},
			});
		},
		"cx.session:focused": (): number | null => focus?.id ?? null,
		"cx.session:pane": (_self: unknown, id: number): PaneStub | null => (focus?.id === id ? focus.pane : null),
		"cx:toast": (_self: unknown, level: string, text: string, sub?: string): void => {
			toasts.push({ level, text, sub });
		},
	};
	const cx = {
		session: { focused: stub["cx.session:focused"], pane: stub["cx.session:pane"] },
		toast: stub["cx:toast"],
	};
	const state = await LuauState.createAsync({
		tern: {
			plugin: { dir: stub["tern.plugin.dir"] },
			getenv: stub["tern.getenv"],
			command: stub["tern.command"],
			fs: { exists: stub["tern.fs.exists"] },
			process: { run: stub["tern.process.run"] },
		},
	});
	await state.loadstring(await Bun.file(WINDOW_SOURCE).text(), "window.luau", true)();
	const command = (key: "available" | "run"): ((cx: unknown) => Promise<unknown[]>) => {
		const fn = definitions[0]?.get(key);
		if (typeof fn !== "function") throw new Error(`window.luau registered no ${key} function`);
		return fn;
	};
	return {
		commands: definitions.map((definition) => ({ id: definition.get("id"), title: definition.get("title"), icon: definition.get("icon") })),
		fsCalls,
		toasts,
		runs,
		async available(next) {
			focus = next;
			const [value] = await command("available")(cx);
			return value;
		},
		async run(next) {
			focus = next;
			await command("run")(cx);
		},
		destroy: () => state.destroy(),
	};
}
