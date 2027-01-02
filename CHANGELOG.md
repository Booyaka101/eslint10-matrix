# Changelog

## 1.8.0 - 2027-01-02

- **Static site (`site/build.mjs`):** redesigned the published compatibility matrix with the Booyaka v3 design system (Pure Paper light, Crisp Obsidian dark, Signal Terracotta accent), with zero CDN links or runtime fetches. Adds a sticky 46px top instrument bar with Matrix and Methodology tabs, inline hairline metric ledger with proportional status distribution bar, segmented verdict filter (including `silent-drift` when present), actionable-only toggle, `/` search across name/version/peer range, `?` keyboard shortcuts popover, semantic 3px left accent bars, slash `<wbr />` wrapping on scoped names, `booyaka:theme` persistence with cross-tab and same-origin `postMessage` sync, and `?embed=1` mode.
- **Site fixes:** removed double-escaping in `cellDetail()`, switched inline link color to `--accent-ink` (`6.73:1` on light `--bg`), dropped unused `readStorage` helper, and guarded `/` and `?` shortcuts against modifier chords and `contentEditable` targets.
- **Version sync:** bumped workspace versions to `1.8.0` across `package.json`, `packages/cli/package.json`, `packages/runner/package.json`, and `package-lock.json`, and updated release references in `README.md`, `packages/cli/README.md`, and `.github/readme-spec.json`.

## 1.7.1 - 2026-12-26

- **Metadata:** corrected author and copyright name from `Christiaan Bosch` to `Christo Bosch` in `LICENSE`, `packages/cli/LICENSE`, `packages/runner/LICENSE`, and `packages/cli/package.json` (`#22`).
- **Nightly matrix:** refreshed `matrix.json` (snapshot `2026-12-26T11:32:36.615Z`, ESLint `9.39.5` vs `10.17.0`), picking up `eslint-plugin-jsdoc@65.10.1`, `@vitest/eslint-plugin@1.6.29`, and `@tanstack/eslint-plugin-query@5.108.10` with unchanged compatibility verdicts.
- **Version sync:** bumped workspace versions to `1.7.1` across `package.json`, `packages/cli/package.json`, `packages/runner/package.json`, and `package-lock.json`, and updated release references in `README.md`, `packages/cli/README.md`, and `.github/readme-spec.json`.

## 1.7.0 - 2026-12-25

- **Custom parser target resolution (`packages/cli/src/resolve-config.ts`).**
  Exports `ResolvedParser` (`{ name, specifier, files, via?, resolveFromDir, parserOptions? }`)
  and collects every custom `languageOptions.parser` from the loaded flat config, including direct
  project parsers (`@babel/eslint-parser`, `vue-eslint-parser`) and parsers bundled inside shared
  configs (`eslint-config-next/parser`, `@typescript-eslint/parser` via `typescript-eslint`), while
  excluding built-in `espree`. Forwards JSON-safe `languageOptions.parserOptions` (such as Babel's
  `requireConfigFile: false` and `babelOptions`) so custom parsers parse real repo files rather
  than failing on missing Babel config. Keeps `ResolvedConfig.parsers` backwards-compatible for
  `check` and adds `parserTargets`.
- **Parser execution probe and `addGlobals` call-site capture (`packages/cli/probe/probe.mjs`, `packages/cli/src/probe-run.ts`, `packages/cli/src/classify.ts`, `packages/cli/src/matrix.ts`).**
  Adds `mode: 'parser'` to `probe.mjs`, loading the target parser with core rule `no-undef: 'error'`
  and standard globals (`console`, `window`, `process`) to exercise `SourceCode.finalize()` and
  `scopeManager.addGlobals(names)` across matching repo files bounded by `--max-files`. Adds
  `'addGlobals'` to `REMOVED_API_NAMES` and falls back to ESLint's `source-code.js` frame when all
  external frames are internal, capturing `scopeManager.addGlobals is not a function` as a removed
  API call site. Records deterministic per-file `no-undef` SHA-256 digests (`fileDigests` and
  `ruleOutputs['no-undef']`) for ESLint 9 vs 10 parity comparison while leaving ordinary syntax
  errors counted in `parseErrors` rather than misclassified as crashes.
- **Closed-loop verified `ScopeManager#addGlobals` parser rescue (`packages/cli/src/rescue.ts`, `packages/cli/src/snippet.ts`, `packages/cli/src/probe-run.ts`).**
  Narrows `NOT_RESCUABLE` so `scopeManager.addGlobals is not a function` is eligible for parser
  rescue while keeping genuine parser load failures skipped. Synthesizes `wrapParserForESLint10(parser)`
  wrapping `parseForESLint(code, options)` with `eslint-scope`-accurate `addGlobals(names)` global
  variable creation, `through` reference resolution, `implicit` cleanup, and a
  `Proxy(Object.create(scopeManager))` fallback for frozen `ScopeManager` instances. Verifies every
  candidate closed-loop against real ESLint 10 and ESLint 9 `no-undef` parity via the shared
  `verifyRescueCandidate` gate before emitting a copy-pasteable wrapper snippet.
- **`PARSERS` reporting, `--json` output, and `--ci` gate (`packages/cli/src/scan.ts`, `packages/cli/src/report.ts`, `packages/cli/src/index.ts`).**
  Reuses a shared `measurePair` execution loop across plugins and parsers, adds `parserResults` to
  `ScanResult` and `scan --json` without altering existing plugin fields, renders a `PARSERS`
  section showing `CLEAN`, `RESCUABLE` (with copy-paste `wrapParserForESLint10` snippet),
  `SILENT-DRIFT`, or `BLOCKED`, and fails `scan --ci` (exit 1, `ready: false`) whenever any
  configured parser is `BLOCKED` or `SILENT-DRIFT`.
- **Tests:** 11 new unit and real ESLint 9 vs 10 end-to-end tests in `test/parser-rescue.test.ts`
  plus parser fixtures (`v9-scope-parser`, `frozen-v9-scope-parser`, `v10-scope-parser`,
  `no-scope-parser`, `drift-parser`); verified live against `examples/next-app` where
  `eslint-config-next/parser@16.3.6` now reports `RESCUABLE` on the `.mjs` files with a
  parity-verified in-place `wrapParserForESLint10` shim while `@typescript-eslint/parser@8.70.1`
  measures `CLEAN` on `.ts`/`.tsx`.

## 1.6.0 - 2026-12-20

- **Removed-API stack capture and verified rescue synthesis (`packages/cli/probe/probe.mjs`, `packages/cli/src/classify.ts`, `packages/cli/src/rescue.ts`, `packages/cli/src/probe-run.ts`).**
  Captures offending plugin stack frames (`file`, `packagePath`, `line`, `column`, `functionName`,
  `removedApi`, `sourceLine`) on ESLint 10 crashes and records deterministic per-rule non-fatal
  outputs (`count`, SHA-256 `digest`, canonical POSIX-relative `messages`). Synthesizes targeted
  `patch-package` unified diffs and targeted `Proxy(Object.create(...))` shims (respecting frozen
  ESLint 10 `RuleContext` and `SourceCode` objects) from a declarative `REMOVED_API_CATALOG`.
  Every candidate passes a mandatory closed-loop gate (`verifyRescueCandidate`) against ESLint 9
  baseline rule outputs and real ESLint 10 execution (strict diff application, zero new crashes,
  and zero `SILENT_DRIFT`) before emitting a `VerifiedRescueArtifact` (`verified: true`,
  `parityChecked: true`). Unverified edits are never emitted.
- **Differential rule-output parity oracle flagging `SILENT_DRIFT` (`packages/cli/src/parity.ts`, `packages/cli/src/scan.ts`, `packages/cli/src/matrix.ts`, `packages/cli/src/report.ts`, `packages/cli/src/index.ts`, `packages/runner/src/*`, `site/build.mjs`).**
  Compares ESLint 9 baseline rule messages against ESLint 10 and rescued rule messages using
  canonical multiset diffing (`SILENT_DRIFT`, `detectSilentDrift`, `applySilentDrift`). Prevents
  automated rescues (including `@eslint/compat` wraps) from trading loud crashes for silent rule
  drift, surfaces `silent-drift` verdicts across reports, matrix validation, and the static site,
  and fails `--ci` with exit code 1 (`ready: false` in `--json`).
- **Tests:** 16 new unit and real ESLint 9 vs ESLint 10 end-to-end tests (`test/probe.test.ts`,
  `test/rescue.test.ts`, `test/parity.test.ts`; 317 passed, 1 skipped).

## 1.5.0 - 2026-09-26

A Next.js app lists eslint-config-next in package.json, not the plugins it registers. So 1.4.0
looked at a stock Next app and printed this:

```
ESLint 10.10.0 readiness for examples\next-app (1 plugin)

UNTESTED (1)
  react  not in the matrix yet - request it at https://github.com/Booyaka101/eslint10-matrix/issues/new?title=Add%20react%20to%20the%20matrix

UNKNOWN (5)
  @next/next  used in eslint.config but not found in package.json dependencies
  @typescript-eslint  used in eslint.config but not found in package.json dependencies
  import  used in eslint.config but not found in package.json dependencies
  jsx-a11y  used in eslint.config but not found in package.json dependencies
  react-hooks  used in eslint.config but not found in package.json dependencies

Nothing blocks the upgrade to ESLint 10.10.0.
```

Five plugins it could not name, the React library mistaken for a plugin, and a verdict that was
wrong: on ESLint 10 that app's lint crashes in 37 `react/*` rules and 3 `import/*` rules. 1.5.0
reads the same app as six plugins, zero unknown, two blocking and both rescuable:

```
  eslint-plugin-import@2.32.0 (via eslint-config-next@16.3.6)  3 rules crash on 10.10.0, all recover wrapped in fixupPluginRules()
  eslint-plugin-react@7.37.5 (via eslint-config-next@16.3.6)  37 rules crash on 10.10.0, all recover wrapped in fixupPluginRules()
  ...
2 of 6 plugins block the upgrade to ESLint 10.10.0 (2 of them rescuable with @eslint/compat).
```

- **Plugins that come through a shared config are attributed and measured.** When a config key does
  not match anything in package.json, `scan` and `check` look in the shared configs you depend on
  (`eslint-config-*`, `@scope/eslint-config*`) and run the same identification over each one's own
  dependencies, from where it is installed. The version is read from beside the config too, so
  under pnpm it is the copy in the store and not whatever the root can see. A config that depends on
  another config is followed one more level, which is how eslint-config-next's
  `@typescript-eslint` plugin is found through `typescript-eslint`. A dependency not named like a
  config is searched too, since neostandard and angular-eslint register plugins without the name,
  but it only gets a plugin it can be shown to have registered: the object in your config is the one
  it installed, or the plugin names itself in `meta.name`. The report labels each one
  `(via eslint-config-next@16.3.6)`, one plugin per line in a bucket that has any, and `--json`
  carries `via: { config, configVersion }`.
- **`typescript-eslint` counts as a shared config.** It depends on
  `@typescript-eslint/eslint-plugin` and registers it, so a repo on the `typescript-eslint` package
  used to get `@typescript-eslint` in UNKNOWN. 1.4.0 says exactly that about this repo.
- **The rescue snippet wraps the config, not the plugin.** eslint-config-next registers `react`
  itself, and adding `plugins: { react: fixupPluginRules(react) }` beside it stops ESLint 10 with
  `Cannot redefine plugin "react"`. The snippet is `...fixupConfigRules(eslintConfigNext)` instead.
  A config that exports a factory gets `...fixupConfigRules(neostandard({ /* your options */ }))`,
  and one that exports an object of configs, like typescript-eslint or angular-eslint, gets one of
  those configs wrapped, since the object itself is not a config. Plugins from the same config share
  one wrap across RESCUABLE and PARTIAL-RESCUE, carrying every rule that still has to stay off.
- **A parser a shared config brings is named.** eslint-config-next parses every JS and TS file with
  a Babel parser Next bundles, and on ESLint 10.10.0 it crashes `.js`, `.jsx` and `.mjs` files with
  `scopeManager.addGlobals is not a function` whatever you do to the plugins. The tool measures
  plugins, not parsers, so it cannot give that a verdict, but it now says in a note that the parser
  is there. When no plugin blocks, the last line reads `No plugin blocks the upgrade to ESLint
  10.10.0, but the eslint-config-next/parser parser is not measured.` instead of `Nothing blocks`.
  The README has the config that got the example app through ESLint 10 by hand.
- `scan` reads `@typescript-eslint/parser` from beside the typescript-eslint plugin when that came
  through a config. It used to resolve from the project root, which under pnpm does not have it,
  and in a project nested inside another install picked up the outer one's copy.
- A config key is no longer matched to a dependency of the same bare name unless that name is a
  plugin package. `react` is the key eslint-plugin-react registers under and also a dependency of
  every React app, which is how 1.4.0 came to list the React library as an untested plugin. This
  one reaches repos without a shared config too: a local plugin object registered under `react`
  used to show as the `react` package in UNTESTED and now shows as the key in UNKNOWN.
- Edges, each with a test: a plugin you depend on directly stays direct, unless a config nests its
  own copy and that copy is the object your config loads, in which case the config's copy is
  measured and a note says package.json names a different version; when two configs bring the same
  plugin, the copy your config loads is measured, falling back to the first in package.json when
  nothing tells them apart, and the report says which; a config listed but not installed leaves its
  plugins in UNKNOWN with `may arrive through eslint-config-next, which is not installed where
  eslint10-matrix looked; run install and try again`; a plugin a config lists only as a peer is not
  looked for inside it; Yarn PnP stays as it was; `--plugins` is unchanged.
- A parser whose `meta.name` is empty or starts with `/` no longer crashes the config read.
- neostandard is the other shape this was checked against. On `neostandard({ ts: true })` 1.4.0
  printed five UNKNOWN keys and `Nothing blocks the upgrade to ESLint 10.11.0.`, and ESLint 10.11.0
  on that repo stops with `sourceCode.isSpaceBetweenTokens is not a function` from the
  @stylistic/eslint-plugin 2.11.0 that neostandard 0.13.0 pins. `scan` now measures that copy,
  finds 6 `@stylistic/*` rules and 2 `react/*` rules crashing, and prints one
  `fixupConfigRules(neostandard(...))` wrap for both, which lints the repo clean on 10.11.0. `check`
  reads the board's @stylistic 5.10.0 instead, calls it clean, and lists the version gap under
  MEASURED DIFFERENTLY, which is what that section is for.
- `examples/next-app` is a small Next.js 16 app on eslint-config-next 16.3.6, and
  `test/fixtures/next-app` is a hand-built install of the same shape for the tests.

Apart from the bare-key case above, repos without a shared config do not move. The `--json`
output of `scan` and `check` on every existing fixture and on `examples/react-app` was recorded
before the change and is byte-identical after it.

## 1.4.0 - 2026-09-18

The board has always been able to say a plugin broke and never able to say what it was measured
against. Issue #11 asked for the fix the obvious way round: pin `settings.jest.version` in
`plugins.json` so the run stops depending on whichever jest npm resolves that night. That was
rejected, and rightly. A pin is a declaration, and the board's entire claim is that its verdicts
come from execution rather than from declarations. Pinning would also have frozen the measurement
at whatever was true the day somebody typed the number, which is the opposite of what a nightly is
for. The real defect was never what we install. It is that we never wrote down what we got.

So 1.4.0 records instead of declaring. Nothing about what gets installed changed, and
`plugins.json` gained no version pins, only a sentence in its comment saying where the versions
live now.

- **Every result carries `measuredWith`.** After the install, the probe reads the version out of
  each dependency's own `package.json` in the environment it is about to run in, and stores those
  alongside the Node and npm that did the work. A dependency we asked for and did not get is
  recorded as `null` rather than dropped, because "it was not there" is the interesting case. This
  happens on a cache hit too: an environment reused from `~/.cache/eslint10-matrix/envs` can be
  thirteen days old, so its specs are not evidence of anything. Resolving the spec against the
  registry instead would have been wrong in a way that is easy to miss. npm 10 backtracks a
  `latest` direct dependency to satisfy a transitive peer, so the version a spec installs is a
  property of the installer and the day, not of the spec.
- **`eslint10-matrix diff <before> <after>`.** Pairs two boards by plugin name and prints every row
  whose status on either ESLint major, or whose rescue verdict, moved, with the first cause that
  applies beside it: `eslint` if the boards were built against different releases, `plugin` if the
  plugin shipped, `env` if something installed around it moved (named, with both versions),
  `unknown-env` if one of the boards predates this release and recorded nothing, `unexplained` if
  every version both boards recorded is identical. Attribution is scoped to the major the row
  actually moved on, so an install that never wrote a `node_modules` on ESLint 9 cannot cost the
  ESLint 10 answer its cause. `--ci` exits 1 on `unexplained` and on a row that left the board, and
  0 on everything else, because plugins changing is the board working. Either argument can be a
  path or an `https://` URL.
- **A `drift-guard` job in the nightly.** `scripts/check-drift.mjs` diffs the freshly built board
  against the published one, prints every change with its cause and fails when one has none. It
  also says out loud when rows left the board, which is what a shard that died looks like. The
  baseline is captured by `scripts/fetch-published.mjs` while the merge job runs, before the deploy
  replaces it, because a guard that fetched it afterwards would be comparing the build with itself.
  The guard is advisory and does not gate the deploy: blocking publishing would leave main ahead of
  Pages, and the next night would re-diff against the same stale board and fail again. An
  unreachable baseline is not drift either, it is the absence of one, so the guard says so and
  passes.
- `diff` given one board compares it against the published one, the same default `check` reads, so
  "how does my build differ from what is live" is `eslint10-matrix diff ./matrix.json`.
- **A board can be a git revision.** `eslint10-matrix diff HEAD~7:matrix.json matrix.json` answers
  "what moved this week" with nothing to keep and nothing to fetch, because the nightly has been
  committing `matrix.json` every day and that history is the time series. `--matrix` takes one too.
  The path after the colon is repository-root relative, the way `git show` takes it, and a path
  that really exists on disk is still read as a file, so a Windows drive letter is never mistaken
  for a revision.
- **The site opens with what moved.** `site/build.mjs --since <board>` renders a panel above the
  table naming every row that changed since that board, where it moved to and why, in the same
  words `diff` uses. The nightly hands it the board it is about to replace, which is the one a
  reader last saw. Every row on the board carries a verdict and no history at all, so somebody who
  checked last week had no way to tell which verdicts were new. `--since` takes a file, a URL or a
  git revision, and a baseline it cannot read costs the panel and nothing else.
- The report prints one dim line per row naming the environment behind the verdict, ESLint first
  then alphabetical. Names drop off the end with a `+N more` once the line would not fit beside its
  indent: six real dependencies with a scoped parser among them ran it to 178 columns, which wrapped
  twice in an ordinary terminal and was the one line in the report nothing clipped. The site shows
  the full list per major inside the expanded row, because the two majors install separately and the
  versions around the plugin can differ between them.
- **`check` says when the board's versions are not yours.** A MEASURED DIFFERENTLY section names
  every plugin whose ESLint 10 verdict was reached against a package version this repo does not
  have, with both numbers: `vue-eslint-parser 10.3.0, here 9.1.0`. Until the board recorded what it
  installed there was no way to say this at all, and it is the thing the recording is for. A repo
  on an older parser was being told a plugin is clean on the strength of a run it is not
  reproducing. Only packages both sides have are compared, ESLint itself is excluded because a repo
  running `check` is on 9 by definition, and versions are read from `node_modules` first and the
  lockfile second, the same as `scan`. It never moves a row between buckets and never changes the
  `--ci` exit code: the board knows the versions disagree, not that the disagreement matters.
- **`scan --against [board]`.** After the report, `scan` says where this repo and a board disagree
  and why, in the words `diff` already uses: the board is the before, this repo is the after. Both
  sides are matrices carrying what they were measured in, so the attribution comes free and nobody
  has to run two commands and compare by eye. Only rows the board also measures are compared, since
  a plugin it has never heard of would otherwise read as `added to the board`, and a board with none
  of them in common says so rather than printing an empty diff, which reads as agreement.
- **`diff --only <a,b>`.** Narrows a comparison to the plugins you named, out of the changes and out
  of the counts both, so `--ci` judges exactly what was printed. A repo watching its own five
  plugins should not be failed by a sixth it does not use moving overnight. The header counts the
  rows compared rather than the rows each board holds, so a narrowed run does not report 49 plugins
  going missing.
- The MEASURED DIFFERENTLY section ends by naming the command that can settle it. It can say the
  versions disagree and not whether the disagreement matters, and `scan` is the one that runs the
  plugins against what you actually have.
- `check` falls back to the ESLint 9 run's environment when the ESLint 10 one recorded none. A row
  whose ESLint 10 install failed wrote nothing, and the ESLint 9 run of the same row was installed
  the same night out of the same registry, so it answers the question instead of leaving the row
  silent.
- The screenshot scripts report a bad flag or a missing file as one line instead of a stack.
- `examples/react-app` pins `typescript` again. Its lockfile had drifted to TypeScript 7, which
  `@typescript-eslint/parser@8` refuses to load, so the example the README walks you through
  reported HARNESS MISCONFIG instead of the rescue story it is there to show. The measured line is
  what made that visible in one read.
- `packages/cli/README.md` is now generated from the repo README by `npm run sync:readme`, and a
  test fails when it is stale. The hand-kept copy had missed the entire 1.3.0 release.

`schemaVersion` is still 1. `measuredWith` is additive exactly as `harness` was in 1.3.0, so a
1.3.0 CLI reads a 1.4.0 board and prints the same verdicts it always did. That was checked by
running `npx eslint10-matrix@1.3.0 check` against a board built by this release: identical output,
minus the lines 1.3.0 has no field for.

## 1.3.0 - 2026-09-14

Two rows reached the published board saying a plugin was broken when what was broken was the
environment we measured it in. Both reported the same failure on ESLint 9 and on ESLint 10, which
is the tell: a run that fails identically on both majors cannot be telling you anything about
ESLint 10. 1.3.0 fixes those two rows and then teaches the tool to recognise the shape, so the
next one is reported as our problem instead of being published as a plugin failure.

- **New `harness-misconfig` status and HARNESS MISCONFIG bucket.** Crashes that name a package we
  did not install, a parser that did not load, an AST field the parser never produced, or a corpus
  that did not parse are moved off the crash list into a `harness` object on the result, each with
  a cause, the package or parser it is about, and the edit that fixes it. When neither major has a
  crash left that belongs to the plugin, the row's status becomes `harness-misconfig` and its
  verdict reads "not measured": it is counted in the plugin total, and deliberately not in the
  blocking total or the `--ci` exit code, because we have not measured the plugin. A row that keeps
  a real crash stays a `rule-crash` and prints one dim line naming what was excluded.
- **The gate, which has no exceptions.** A rule is only attributed to the harness when *both*
  majors crash it for the *same* cause. A crash that appears only on ESLint 10 is an ESLint 10
  finding whatever its message looks like. `eslint-plugin-react`'s
  `contextOrFilename.getFilename is not a function` matches the AST-shape pattern exactly and stays
  RESCUABLE with its 38 rules, because ESLint 9 runs it fine.
- A probe whose parser never loaded is handled as a whole rather than rule by rule. It read every
  file with the wrong parser, so nothing it collected is evidence about either ESLint version, and
  the run is marked "not measured" entire. Each major installs separately and can lose its parser
  without the other, so this is decided per major, and it is the one way a row can be "not
  measured" on one major and something else on the other.
- A method missing on `context` or `sourceCode` is never called a harness problem. Those are the
  APIs ESLint 9 and 10 deleted, which is the plugin's problem and the one the rescue pass exists to
  fix. `eslint-plugin-node` fails that way on both majors, so only this keeps its 20 crashing rules
  and its RESCUABLE verdict intact.
- `scripts/check-harness.mjs` prints every row carrying harness data with its suggested fix and
  exits 1, and runs as a new `harness-guard` job in the nightly. The board stops being able to
  publish a broken measurement quietly. It also fails a row whose fixtures never parsed at all,
  whatever status that row ended on: a plugin reported CLEAN on a run where no rule saw a line of
  code is not a measurement either. The status is left alone there, because rewriting a published
  verdict on that evidence is a maintainer's call rather than the tool's.
- **A plugin can bring a fixture only its own parser reads**, through a `corpusExtensions` field in
  `packages/runner/src/plugins.json`. `eslint-plugin-svelte` was the reason: `svelte-eslint-parser`
  reads none of the six shared JavaScript and TypeScript fixtures, so all 84 of its rules were
  publishing CLEAN on both majors without having seen a line of code. It now gets a Svelte
  component alongside the shared corpus, and the CLEAN is a measurement. The extra file stays out
  of every other plugin's list, where it would only ever be parse noise.
- The config block the probe builds now takes its `files` glob from the files in front of it rather
  than a fixed list of extensions, which is what lets the above be linted at all. Every other row
  is unaffected: a five-plugin run before and after is identical field for field, including
  `eslint-plugin-react`'s 38 crashing rules and `eslint-plugin-vue`'s 2 unparsed fixtures.
- The static site gains a "not measured" pill, verdict, summary card and filter, and each such row
  expands to the excluded rules and the fix.
- Replaying the board 1.2.1 published through the new code moves no row into the new bucket and
  changes no plugin's tier. The only rows it moves are the two below, on the board published
  before they were fixed.

Fixed in the environment itself, so the board no longer carries either row:

- Each plugin's parser now parses every file, not only the TypeScript ones.
  `@typescript-eslint/eslint-plugin` was being run under espree on the `.js`, `.jsx`, `.mjs` and
  `.cjs` fixtures, and four of its rules read fields espree never produces, so they threw
  `Cannot read properties of undefined (reading 'length')` on both majors. It is clean on both
  now. `scan` picks up the same change, and resolves `@typescript-eslint/parser` whenever the
  repo has it installed rather than only when the repo contains `.ts` files.
  ([#10](https://github.com/Booyaka101/eslint10-matrix/issues/10))
- `eslint-plugin-jest` is measured with `jest` installed, the way a repo that lints jest tests
  has it. `no-deprecated-functions` reads a version out of the jest package and threw
  `Unable to detect Jest version` without it, again on both majors. Clean on both now.
  ([#11](https://github.com/Booyaka101/eslint10-matrix/issues/11))

`schemaVersion` stays 1 and a board written by 1.3.0 stays readable by 1.2.1 and earlier: the
`harness` object is an extra field they ignore, and the new status does not fail their shape check.
Checked against the published 1.2.1, a `harness-misconfig` row reads as CLEAN when the plugin
declares `^10` and as SAFE TO FORCE when it does not, and does not count towards `--ci`. So an old
CLI calls such a row ready rather than broken, which is the optimistic answer, not the alarming
one, and matches 1.3.0 on the part that matters: it never blocks an upgrade on a measurement we do
not stand behind. Upgrade to see the cause and the fix. In practice a published board should never
carry one, which is what the new `harness-guard` nightly job is for.

## 1.2.1 - 2026-09-10

- Fixes a probe hang introduced in 1.2.0. The probe got a scratch directory of its own so that a
  killed run could not leave its answer behind for the next one, and that directory became the
  process's working directory. A plugin that resolves its own toolchain from there, such as
  `eslint-plugin-tailwindcss`, found no `node_modules` and deadlocked in a worker thread until
  the six-minute kill. The scratch directory stays, but the probe now reads and writes it by its
  own path and leaves the process in the environment root. Measuring
  `eslint-plugin-tailwindcss@4.4.0` went from 729s and two timeouts to 14s, and the board reports
  its five crashing rules again instead of a bare load failure.

## 1.2.0 - 2026-09-10

ESLint 9 went end of life on 2026-08-06 and ESLint 10.10.0 is now the release everyone is landing
on, so the two gaps the README already admitted stopped being acceptable: the board measured each
plugin's *latest* version against a *fixture corpus*, and neither of those is the repo you are
actually trying to upgrade. `scan` closes both.

- **`eslint10-matrix scan [dir]`** executes your installed plugin versions, read from
  `node_modules` and falling back to the lockfile, against real ESLint 9 and ESLint 10 over your
  own source files. Same five verdicts, same snippets, but a BLOCKED row now names the file in
  your repo that triggered the crash. Flags: `--eslint`, `--max-files`, `--concurrency`,
  `--quiet`, plus the shared `--ci`, `--json`, `--no-cache` and `--no-color`.
- `scan` refuses to guess rather than quietly answering a different question. No `node_modules`
  exits 2 and says to install rather than falling back to registry latest, a repo still on
  `.eslintrc` is told ESLint 10 removed eslintrc, a workspace root is told its packages were not
  walked, a plugin installed but unused by the config is skipped and named, and every regression
  is measured twice so a crash that does not reproduce is not reported.
- `--plugins` now applies to `scan` as well as `check`. A config that default-exports a function,
  or a TypeScript config this Node cannot strip, used to end the scan; naming the packages gets a
  measurement anyway, against your installed versions and your files, and the report says which
  config's `ignores` and `settings` were skipped to get it.
- Installs are cached under `~/.cache/eslint10-matrix/envs`, keyed by the exact dependency set and
  pruned after 14 days, so a second `scan` is much faster than the first.
- The crash classifier and the `@eslint/compat` rescue logic moved out of the nightly runner into
  the CLI package, and both commands now call the same code. A regression fixture captured before
  the move asserts the corpus still tiers every plugin exactly as it did.

Two measurement fixes changed published verdicts:

- The rescue pass no longer decides from the error text whether a wrapper could help. It only
  skips causes no wrapper can touch: install failure, missing dependency, Node engine mismatch,
  parser failure. `eslint-plugin-import@2.32.0` was the casualty of the old gate. Its crashes read
  `Cannot use 'in' operator to search for 'sourceType' in undefined`, which does not look like a
  removed `context` API, and `fixupPluginRules()` repairs all three rules. It moves from BLOCKED
  to RESCUABLE. Board blocked count drops from 3 to 2, rescuable rises from 4 to 5.
- The printed snippet used to emit `import import from 'eslint-plugin-import'`, which is not valid
  JavaScript. Import bindings that collide with a reserved word are now prefixed. Every plugin on
  the board is checked with `node --check` in CI.
- A plugin's `meta.name` is no longer trusted ahead of the naming convention when it is not
  plugin-shaped. `eslint-plugin-vitest@0.5.4` reports `meta.name: 'vitest'`, so in a repo that also
  runs vitest the scan measured the test runner and suggested forcing an eslint override onto it.
- `--matrix matrix.json` (a bare relative path) parsed as a URL, failed to fetch, and silently
  reported the cached board instead. Anything that is not http(s) is now read as a file.

Found in review before this shipped:

- Install specs are quoted. npm is spawned through a shell, which joins the arguments with spaces
  and quotes nothing, so a peer range such as `>=4.8.4 <5.9.0` or one containing `||` arrived as
  several words and the plugin came back `install-fail`.
- Each probe run gets its own scratch directory inside the cached environment. A run killed on
  timeout used to leave its `probe-result.json` behind, and the next run over the same dependency
  set read that stale file as its own answer.
- An environment whose move into the cache failed is now used where it was built instead of after
  being deleted, which had reported every plugin in that run as `install-fail`.
- Per-rule attribution is bounded: 25 files of evidence per crashing rule, and a deadline that
  reports what it found rather than letting the probe be killed and read as a load failure. A count
  that stopped at the cap is marked, and the report says "at least 24 more files".
- An `ignores` list beside `files` in a flat config block is scoped to that block. It was being
  hoisted into the global ignore list, so `scan` skipped files ESLint would have linted.
- `--json` now carries the `notes` array. The caveats the human report prints in grey (files left
  unscanned, a version read from the lockfile, a workspace root whose packages were not walked) were
  missing from the machine-readable output, so a CI consumer read a verdict with none of its
  qualifications.
- A workspace root scanned with `--plugins` printed "(--plugins) is a workspace root". The note names
  the directory now.
- A global ignore written by ESLint's own `globalIgnores()` was not recognised. It emits
  `{ name, ignores }`, and the check required `ignores` to be the object's only key, so `scan` linted
  build output ESLint never looks at. `name` and `basePath` are metadata now, and a `basePath` scopes
  the patterns under it.
- npm v2 and v3 lockfiles are keyed by install path and written sorted, so a copy nested under
  another package sorts ahead of the hoisted one and won. A lockfile-only tree (`npm ci --omit=dev`)
  could report a transitive version as the repo's. The shallowest path wins now.
- Install specs are checked against the characters a package name and semver range can contain.
  `scan` builds its specs from versions and peer ranges read out of the caller's own
  `node_modules`, and npm is spawned through a shell, so `$(...)` in a dependency's declared range
  reached `sh` as syntax. Anything outside that set is refused with the spec named.
- The attribution budget is one deadline for the whole probe process rather than one per measured
  candidate. A rescue probe measures two, and two four-minute budgets plus the lint passes overran
  the six-minute kill, which reported a rescuable plugin as still failing to load.
- Both commands name the measured directory relative to where you ran them, and by its own name
  when that is the directory you are standing in. Reports get pasted into issues, and the header
  used to print the absolute path of the machine it ran on.

Board refreshed to ESLint 10.10.0 against the 9.39.5 maintenance line, 54 plugins, and
@eslint/compat 2.1.1. 7 of 54 plugins block the upgrade, 5 of them rescuable.

The closing summary line now agrees with itself when a single plugin blocks: "1 of 1 plugin blocks
the upgrade to ESLint 10.10.0 (rescuable with @eslint/compat)".

`matrix.json` is unchanged in shape: a `scan` row adds `file`, `fileCount` and `fileCountCapped` to
each crashing rule, the schema version stays 1, and nothing was renamed or removed.

## 1.1.0 - 2026-08-27

ESLint 9 reached end of life on 2026-08-06, so "wait on 9" stopped being an answer, and
@eslint/compat 2.1.0 now declares peer support for ESLint 10. This release measures whether that
wrapper actually rescues each BLOCKED plugin instead of leaving BLOCKED as a dead end.

- Two new verdicts, both measured by execution, never assumed from the wrapper's claims:
  **RESCUABLE** (every newly crashing rule recovers when the plugin is wrapped with
  @eslint/compat) and **PARTIAL-RESCUE** (the crash count drops but some rules remain, and the
  matrix stores exactly which ones).
- The nightly runner re-probes every BLOCKED plugin with `fixupPluginRules()`, and with
  `fixupConfigRules()` too when the plugin exports flat configs, recording whichever worked.
  Crashes that a rule wrapper cannot touch (install failures, missing dependencies, Node engine
  mismatches, parser failures) are classified and skipped with a reason, and a failure that
  reproduces identically on ESLint 9 stays out of the rescue pass entirely.
- `check` prints a copy-pasteable `eslint.config.js` snippet for each RESCUABLE or
  PARTIAL-RESCUE plugin, with the residual rules to disable in the partial case. Verified end to
  end in CI: the printed snippet takes a repo from an ESLint 10 rule crash to a clean run.
- `plugins` and the published site show the new tier. `matrix.json` gains an optional `rescue`
  field per plugin; every existing field is unchanged and the schema version stays 1, so older
  CLIs keep working.
- First measured result: `eslint-plugin-react@7.37.5`, 38 of 101 rules crashing on ESLint 10, is
  RESCUABLE. Wrapped in `fixupPluginRules()` all 38 recover.

Upgrading from 1.0.0: `--ci` exit codes and the `ready` flag are unchanged, because a rescuable
plugin still breaks a plain upgrade and still fails the check. Two things did move for anyone
parsing `--json`: a plugin that was reported in `blocked` may now appear in `rescuable` or
`partialRescue` instead, so read `ready` rather than `counts.blocked`, and each entry's `reason`
string is unchanged while the new rescue detail lives in its own `rescue` object.

## 1.0.0 - 2026-08-22

Initial release: nightly matrix of 54 plugins executed against real ESLint 9 and 10 installs,
the BLOCKED / SAFE TO FORCE / CLEAN verdicts, the `check` and `plugins` commands, and the
published site.
