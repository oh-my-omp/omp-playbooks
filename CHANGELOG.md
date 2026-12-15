# Changelog

## [Unreleased]

### Added

- Added per-tool help topics for block locking, block structure, compile expansion, check flow, timeline records and launch lifecycle
- Added a generated index of each tool's help topics to its description

### Changed

- Updated the shared copy of `tool-entry.ts` to oh-my-omp/shared@cdfac9e.
- Changed tool descriptions to a one-sentence purpose followed by the tool's help topic index
- Changed help:// URLs for Playbook tools to cover all playbook_* tools rather than only playbook_open

## [0.3.0] - 2026-12-13

### Added

- `test/ui-e2e.suite.ts` covers every UI surface of the extension (the `playbook_*` tool cards, `playbook-event` notices, `/playbook-add` and `/playbook-show`) with oh-my-omp/shared's dual-backend UI E2E, in omp's terminal and in headless Tern; `bun ../shared/e2e.ts . --require-tern` runs it by hand, CI does not. The shared copy of `ui-e2e.ts` comes with it.

### Fixed

- A `playbook_*` card's head in the terminal now draws its summary muted, and a refusal or compile error draws its values in the error colour in the terminal and in Tern; both styles were set as a node `tone`, which neither paints on text.

## [0.2.5] - 2026-12-10

### Changed

- Updated the shared copy of `context-delta.ts` to oh-my-omp/shared@488ca92.
- This repository's `omomp-check` now runs oh-my-omp/shared's `deps.ts gate` after the tests, which checks every `@oh-my-pi/*` import against the installed omp host and the `plugin-single` gates (the `src/extension/index.ts` default-export factory, at least one test file, `// SAFETY:` on production chained casts). Its daily run keeps one tracking issue in this repository: opened when the check fails, updated when the failure changes, closed once it passes again; pushes and pull requests never touch issues.

## [0.2.4] - 2026-12-08

### Changed

- Updated the shared copies of `compact-handoff.ts`, `context-delta.ts` to oh-my-omp/shared@4fdd5fc.

## [0.2.3] - 2026-12-08

### Changed

- Updated the shared copies of `compact-handoff.ts`, `tool-entry.ts` to oh-my-omp/shared@f01c91d.

## [0.2.2] - 2026-12-06

### Changed

- Playbook notices (`playbook-event`) now appear in the transcript as an entry listing the document, the event, the Run and the blocks it concerns, in the omomp language, instead of the raw notice text and event JSON; the message the model receives is unchanged.
- The eight `playbook_*` tools, when called as top-level tools, draw a card whose head is the tool name and its most telling argument and whose body is drawn from the result: fields, a Run table, fetched targets, or the compiled prompt when expanded; refusals show the error code and reason. The text the model receives is unchanged.
- Because the tool results now carry `details`, an eval cell's `await tool.playbook_<name>({…})` receives omp's `{ text, details }` value instead of the bare text; `text` is the same JSON as before. The `playbook.*` eval helpers read either form.
- The document service's imports of host internals (`ui/theme/service`, `ui/transcript/figures/svg`) live in one module with a load test, so a host that renames or moves them fails this repository's CI.
- `tern-plugin/window.luau`'s language resolution is tested against the omomp language test vectors by running the script itself.

## [0.2.1] - 2026-12-02

### Fixed

- Fixed TypeScript types for HtmlFormData in extension

## [0.2.0] - 2026-11-28

### Breaking Changes

- All eight `playbook_*` tools now treat blank argument values as omitted: an empty or whitespace-only `doc`, `run`, `title`, `body`, `design`, `text`, `agent`, `start_name`, `quote` and so on no longer renames blocks to nothing, empties bodies or starts nameless Runs; an empty `blocks`/`targets` array means omitted, and an empty element inside one refuses the whole call. In `playbook_edit_content` only, `find` and `replace` match and write whitespace verbatim and only the exact empty string counts as omitted.
- `playbook_edit_structure` no longer accepts `meta.agent: null` or `meta.isolation: null`: clearing a block's default subagent preset now uses `meta.clear_agent: true`, and clearing its isolation preset uses `meta.isolation: "clear"` (setting stays `agent: "<name>"` / `isolation: "none"|"worktree"`).
- `playbook_check` no longer accepts `blocks: []` for zero blocks (it now means omitted, i.e. all blocks): report zero inspected blocks with `no_blocks: true`.

### Changed

- Updated the shared copy of `compact-handoff.ts` to oh-my-omp/shared@69618f3.

## [0.1.57] - 2026-11-27

### Fixed

- The Playbook document service starts again on machines whose omp plugin tree still holds older host packages (for example `@oh-my-pi/pi-coding-agent` 18.2.6): `playbook_open` and Tern's `Playbook: open` no longer fail with `Cannot find module '@oh-my-pi/pi-coding-agent/ui/theme/service'`. The service runs outside omp, so the host packages it imports (`pi-coding-agent`, `pi-natives`, `pi-tui`, `pi-utils`) are now regular dependencies installed at their current version instead of peers satisfied by whatever copy the plugin tree already had.

## [0.1.56] - 2026-11-27

### Fixed

- The extension loads again on omp 19.2.0: `playbook://` tool errors now come from the host's `@oh-my-pi/pi-coding-agent/tools/tool-errors`, and the Playbook pane draws SVG figures and follows the dark/light theme through the host's `ui/transcript/figures/svg` and `ui/theme/service` instead of pi-tui paths removed in 19.2.0.
- `bun.lock` now records the host packages as dev and peer dependencies, matching `package.json`, so `bun install --frozen-lockfile` succeeds again.

## [0.1.55] - 2026-11-24

### Changed

- Updated the shared copy of `compact-handoff.ts` to oh-my-omp/shared@db9dde4.
- Synced `compact-handoff.ts` and `context-delta.ts` from `oh-my-omp/shared@8f2c5e520126`, deferred `playbook-event` launch, pane attach, and service notices across compaction via the shared compaction barrier, and registered `omp-playbooks` (`source="omp-playbooks/active-runs"`) as a stateful post-compaction handoff that re-injects connected Playbook document paths and `playbook://` handles via `delta-stream`.

## [0.1.54] - 2026-11-22

### Changed

- Updated the shared copy of `tern-plugin.ts` to oh-my-omp/shared@a88403a.
- Migrated all `playbook_*` topic pointers from `xd://` to `help://` and updated coordinator notices, errors, topic docs, and READMEs to omp 19.1.0's mounted command form (`playbook_<name> --json '{…}'` / `--help`).

### Fixed

- A Launch of blocks without a shared preset `agent` no longer fails on the coordinator's first call when the session's default subagent is disabled: the `launch_requested` notice now writes `agent: "<subagent>"` into its `playbook.agent` / `playbook.run` calls and names the subagents the session can start, from the same list as the SUBAGENT dropdown. When the session cannot list them, the notice keeps the general hint.

## [0.1.53] - 2026-11-20

### Changed

- `/playbook-add` asks in two HTML forms through omp's `ui.formDialog`: the first shows the session message, the log (the Playbook itself or a Run) and the record kind on one screen, and the second the optional block of the chosen log. The four one-question selects are gone. An omp that cannot show forms reports one error and asks nothing

## [0.1.52] - 2026-11-19

### Changed

- Updated the shared copy of `i18n.ts` to oh-my-omp/shared@33dbe00.

## [0.1.51] - 2026-11-15

### Fixed

- Fixed "Playbook: open" in Tern's command palette on Windows: the plugin passes the document path and the focused pane to the document service, so paths with spaces, quotes and backslashes arrive unchanged
- Fixed the document service and the pane listener failing to start on Windows when the temporary directory's path is long
- Fixed the Playbook pane staying blank on Windows: the document service now reads Tern's replies that Windows ConPTY delivers as OSC 877 messages
- Fixed `playbook_open` and "New session" of the coordinator picker on Windows: the document service and the new omp session now start in their Tern pane with the caller's language. The pane command sets the language through omp's own bash (`omp bash`) on every platform, so it no longer needs the `env` program Windows does not have, and it holds no double quote, which Windows PowerShell 5.1 drops from the arguments of programs it starts
- Fixed opening an already open Playbook again on Windows: the second document service now shows the existing pane instead of failing to start, and the leftovers of a killed document service no longer block every later start. Of two document services started for one Playbook at the same moment, exactly one serves and the other shows its pane, on Windows and on macOS/Linux

## [0.1.50] - 2026-11-12

### Changed

- The plugin now ships on the `release` branch instead of following `main`: every merge to `main` keeps its entry under `## [Unreleased]` here, and one run of the shared omomp release workflow each day at 02:00 GMT+9 promotes those entries into a version, tags it and moves `release` together with `main`. The version in `package.json` and `tern-plugin/plugin.toml` changes only then, still in both files together, so the extension keeps telling old and new code apart; the per-push version bump is gone.
