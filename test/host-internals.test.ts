import { expect, test } from "bun:test";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { figurePalette, initTheme, prepareSvg, setTheme } from "../src/service/host-internals";

test("the service's host-internal references load from the installed host", () => {
	expect({
		initTheme: typeof initTheme,
		setTheme: typeof setTheme,
		figurePalette: typeof figurePalette,
		prepareSvg: typeof prepareSvg,
	}).toEqual({ initTheme: "function", setTheme: "function", figurePalette: "function", prepareSvg: "function" });
});

test("a figure's theme tokens resolve through the host figure palette", () => {
	const palette = figurePalette(loadThemeSync("dark"));
	const svg = prepareSvg('<svg viewBox="0 0 1 1"><rect fill="var(--accent)"/></svg>', palette);
	expect(palette.accent).toMatch(/^#[0-9a-f]{6}$/i);
	expect(svg).toContain(`fill="${palette.accent}"`);
	expect(svg).not.toContain("var(--accent)");
});
