import { expect, test } from "bun:test";
import * as internalUrls from "@oh-my-pi/pi-coding-agent/internal-urls";
import * as clipboard from "@oh-my-pi/pi-natives/clipboard";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import * as themeRuntime from "@oh-my-pi/pi-tui/theme/runtime";
import { describeProbeGaps, type MemberKind, probeMembers } from "../omomp-shared/host-probe";
import * as hostInternals from "../src/service/host-internals";

function gaps(owner: string, target: object, expected: Readonly<Record<string, MemberKind>>): string[] {
	const found = describeProbeGaps(owner, probeMembers(target, expected));
	return found === "" ? [] : [found];
}

test("every module, instance and member the plugin reaches past the extension API exists in the installed omp", () => {
	expect([
		...gaps("service/host-internals", hostInternals, {
			initTheme: "function",
			setTheme: "function",
			figurePalette: "function",
			prepareSvg: "function",
		}),
		...gaps("pi-tui/theme/runtime", themeRuntime, { currentTheme: "function" }),
		...gaps("pi-natives/clipboard", clipboard, { readImageFromClipboard: "function" }),
		...gaps("pi-coding-agent/internal-urls", internalUrls, { InternalUrlRouter: "function" }),
		...gaps("InternalUrlRouter", internalUrls.InternalUrlRouter, { instance: "function" }),
		...gaps("InternalUrlRouter.instance()", internalUrls.InternalUrlRouter.instance(), {
			isBuiltin: "function",
			getHandler: "function",
			register: "function",
			unregister: "function",
			specs: "function",
			resolve: "function",
		}),
	]).toEqual([]);
});

test("a figure's theme tokens resolve through the host figure palette", () => {
	const palette = hostInternals.figurePalette(loadThemeSync("dark"));
	const svg = hostInternals.prepareSvg('<svg viewBox="0 0 1 1"><rect fill="var(--accent)"/></svg>', palette);
	expect(palette.accent).toMatch(/^#[0-9a-f]{6}$/i);
	expect(svg).toContain(`fill="${palette.accent}"`);
	expect(svg).not.toContain("var(--accent)");
});
