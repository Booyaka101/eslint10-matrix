#!/usr/bin/env node
/** Renders matrix.json into one self-contained static page. No runtime fetches, no console errors. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// Shared with the CLI so a row cannot be "blocked" in one and "ready" in the other.
// Requires `npm run build --workspace packages/cli` first; both workflows do that.
import { describeMeasuredEnv, verdictFor } from '../packages/cli/dist/report.js';
import { diffMatrices } from '../packages/cli/dist/diff.js';
import { loadMatrix } from '../packages/cli/dist/matrix.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');

const args = process.argv.slice(2);
function flag(name, fallback) {
  const i = args.indexOf(name);
  return i === -1 || args[i + 1] === undefined ? fallback : args[i + 1];
}

const inputPath = resolve(flag('--in', join(REPO_ROOT, 'matrix.json')));
const outDir = resolve(flag('--out', join(HERE, 'dist')));
// Anything loadMatrix takes: a file, a URL, or a revision like HEAD~1:matrix.json.
const sincePath = flag('--since', null);

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ESCAPES[ch]);

const STATUS_LABEL = {
  clean: 'clean',
  'rule-crash': 'rule crash',
  'load-fail': 'load fail',
  'install-fail': 'install fail',
  'harness-misconfig': 'not measured',
  'silent-drift': 'silent drift',
};

function formatDownloads(n) {
  if (!Number.isFinite(n)) return '';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

/** Insert break opportunities after slashes so scoped package/rule names wrap cleanly. */
function breakable(text) {
  return esc(text).replace(/\//g, '/<wbr />');
}

const VERDICT_TEXT = {
  blocked: 'blocked',
  'silent-drift': 'silent drift',
  rescuable: 'rescuable',
  'partial-rescue': 'partial rescue',
  force: 'safe to force',
  clean: 'ready',
  'harness-misconfig': 'not measured',
  untested: 'untested',
};

const VERDICT_TONE = {
  blocked: 'err',
  'silent-drift': 'err',
  rescuable: 'info',
  'partial-rescue': 'info',
  force: 'warn',
  clean: 'ok',
  'harness-misconfig': 'muted',
  untested: 'muted',
};

function cellDetail(result) {
  if (result.status === 'rule-crash') return `${result.crashingRules.length}/${result.totalRules} rules`;
  if (result.status === 'clean') return `${result.totalRules} rules ok`;
  if (result.status === 'silent-drift') {
    const drifted = result.silentDrift?.driftedRules.length ?? 0;
    return `${drifted} ${drifted === 1 ? 'rule' : 'rules'} drifted`;
  }
  if (result.status === 'harness-misconfig') {
    const excluded = result.harness?.rules.length ?? 0;
    return `${excluded} ${excluded === 1 ? 'rule' : 'rules'}, broken environment`;
  }
  return (result.detail ?? '').slice(0, 90);
}

function cell(result) {
  if (!result) return '<td class="s"><span class="pill untested"><span class="pill-dot"></span>untested</span></td>';
  const label = STATUS_LABEL[result.status] ?? result.status;
  const detail = cellDetail(result);
  return `<td class="s"><span class="pill ${esc(result.status)}"><span class="pill-dot"></span>${esc(label)}</span>${detail ? `<span class="sub mono">${esc(detail)}</span>` : ''}</td>`;
}

/** A row is expandable when it has rules to list, a rescue to explain, or an environment to show. */
function hasDetail(row, v10) {
  return (
    (row.results[v10]?.crashingRules.length ?? 0) > 0 ||
    (row.results[v10]?.harness?.rules.length ?? 0) > 0 ||
    Boolean(row.rescue) ||
    Object.values(row.results).some((result) => result?.measuredWith)
  );
}

/**
 * One line per ESLint major: each installs separately, so the versions around
 * the plugin can differ between them and the reader should see which is which.
 */
function measuredDetail(row) {
  return Object.entries(row.results)
    .filter(([, result]) => result?.measuredWith)
    .map(
      ([version, result]) =>
        `<li class="measured"><code>eslint ${esc(version)}</code>` +
        `<span>${esc(describeMeasuredEnv(result.measuredWith))}</span></li>`
    )
    .join('');
}

/** One line per distinct cause: four rules failing the same way are one repair. */
function harnessDetail(row, v10) {
  const rules = row.results[v10]?.harness?.rules ?? [];
  const byCause = new Map(rules.map((rule) => [`${rule.cause}:${rule.subject}`, rule]));
  return [...byCause.values()]
    .map((finding) => {
      const affected = rules.filter((r) => r.cause === finding.cause && r.subject === finding.subject);
      return (
        `<li class="harness"><code>${esc(finding.cause)}</code><span>${esc(finding.detail)}. ` +
        `Excluded: ${esc(affected.map((r) => r.rule).join(', '))}. Fix: ${esc(finding.fix)}</span></li>`
      );
    })
    .join('');
}

function crashDetail(row, v10, tone) {
  if (!hasDetail(row, v10)) return '';
  const items =
    harnessDetail(row, v10) +
    rescueDetail(row) +
    measuredDetail(row) +
    (row.results[v10]?.crashingRules ?? [])
      .map((r) => `<li><code>${breakable(r.rule)}</code><span>${esc(r.message)}</span></li>`)
      .join('');
  return `<tr class="detail" data-severity="${tone}" hidden><td colspan="5"><ul class="crashes">${items}</ul></td></tr>`;
}

function rescueDetail(row) {
  const rescue = row.rescue;
  if (!rescue) return '';
  if (!rescue.attempted) {
    return `<li class="rescue"><code>@eslint/compat</code><span>rescue not attempted: ${esc(rescue.skipReason ?? '')}</span></li>`;
  }
  if (rescue.verdict === 'blocked') {
    return `<li class="rescue"><code>@eslint/compat</code><span>wrap did not help: ${esc(rescue.detail ?? 'no improvement')}</span></li>`;
  }
  const fn = rescue.fixupFunction ?? 'fixupPluginRules';
  const after = rescue.crashingRulesAfter ?? 0;
  const summary =
    after === 0
      ? `all crashing rules recover wrapped in ${fn}()`
      : `${fn}() fixes all but ${after}: ${(rescue.residualRules ?? []).map((r) => r.rule).join(', ')}`;
  return `<li class="rescue"><code>@eslint/compat@${esc(rescue.compatVersion)}</code><span>${esc(summary)}. Run <code>npx eslint10-matrix check</code> for the config to paste.</span></li>`;
}

/** How a changed row is explained, in the same words the CLI uses. */
const CAUSE_TEXT = {
  eslint: 'ESLint moved',
  plugin: 'the plugin moved',
  env: 'a dependency moved',
  'unknown-env': 'the older board recorded no environment',
  unexplained: 'nothing recorded moved',
};

/**
 * The "what moved" panel. Every row on the board carries a verdict but no
 * history, so a reader who checked last week has no way to tell which of these
 * verdicts is new. The rows are already sorted by downloads, so the loudest
 * changes come first without sorting again.
 */
function movedPanel(result) {
  if (!result) return '';
  const { changes, counts, before } = result;
  if (changes.length === 0) {
    return `<p class="moved none">Nothing moved since the board published ${esc(before.generatedAt)}.</p>`;
  }
  const items = changes
    .map((change) => {
      if (change.kind !== 'changed') {
        const what = change.kind === 'added' ? 'now measured' : 'no longer measured';
        return `<li class="m-${change.kind}"><code>${esc(change.name)}</code><span>${what}</span></li>`;
      }
      const moves = change.statuses
        .map((s) => `${esc(STATUS_LABEL[s.before] ?? s.before)} &rarr; ${esc(STATUS_LABEL[s.after] ?? s.after)} on ${esc(s.eslintVersion)}`)
        .join('; ');
      const why = change.causeDetail ? `${CAUSE_TEXT[change.cause]}: ${esc(change.causeDetail)}` : CAUSE_TEXT[change.cause];
      return `<li class="m-${change.cause}"><code>${esc(change.name)}</code><span>${moves} &middot; ${why}</span></li>`;
    })
    .join('');
  const tally = [
    `${counts.changed} changed`,
    counts.added > 0 ? `${counts.added} added` : '',
    counts.removed > 0 ? `${counts.removed} removed` : '',
  ]
    .filter(Boolean)
    .join(', ');
  return `<details class="moved" open>
    <summary>What moved since ${esc(before.generatedAt)} &middot; ${tally}</summary>
    <ul class="crashes">${items}</ul>
  </details>`;
}

function distributionBar(counts, total) {
  if (total <= 0) return '';
  const segments = [
    { key: 'ready', count: counts.clean, fill: 'var(--forest)' },
    { key: 'safe to force', count: counts.force, fill: 'var(--ochre)' },
    { key: 'rescuable', count: counts.rescuable + counts['partial-rescue'], fill: 'var(--steel)' },
    { key: 'blocked', count: counts.blocked + counts['silent-drift'], fill: 'var(--crimson)' },
    { key: 'skipped', count: counts['harness-misconfig'] + counts.untested, fill: 'var(--pause)' },
  ].filter((seg) => seg.count > 0);
  let x = 0;
  const rects = segments
    .map((seg) => {
      const w = (seg.count / total) * 100;
      const rect = `<rect x="${x.toFixed(2)}" y="0" width="${w.toFixed(2)}" height="6" fill="${seg.fill}"><title>${seg.count} ${seg.key}</title></rect>`;
      x += w;
      return rect;
    })
    .join('');
  const label = segments.map((seg) => `${seg.count} ${seg.key}`).join(', ');
  return `<svg class="dist-bar" viewBox="0 0 100 6" preserveAspectRatio="none" role="img" aria-label="Status distribution: ${esc(label)}">${rects}</svg>`;
}

function render(matrix, moved) {
  const { v9, v10 } = matrix.eslintVersions;
  const counts = {
    blocked: 0,
    'silent-drift': 0,
    rescuable: 0,
    'partial-rescue': 0,
    force: 0,
    clean: 0,
    'harness-misconfig': 0,
    untested: 0,
  };
  for (const row of matrix.plugins) counts[verdictFor(row, matrix.eslintVersions).verdict] += 1;

  const total = matrix.plugins.length;
  const blockedTotal = counts.blocked + counts['silent-drift'];
  const rescueTotal = counts.rescuable + counts['partial-rescue'];
  const skippedTotal = counts['harness-misconfig'] + counts.untested;
  const measuredTotal = total - skippedTotal;
  const passCount = counts.clean + counts.force;
  const passRate = measuredTotal > 0 ? `${((passCount / measuredTotal) * 100).toFixed(1)}%` : '-';
  const snapshotDate = String(matrix.generatedAt ?? '').slice(0, 10) || 'snapshot';

  const rows = matrix.plugins
    .map((row, index) => {
      const { verdict } = verdictFor(row, matrix.eslintVersions);
      const tone = VERDICT_TONE[verdict] ?? 'muted';
      const expandable = hasDetail(row, v10);
      const nameHtml = row.version
        ? `<span class="pkg">${breakable(row.name)}<span class="pkg-ver mono">@${esc(row.version)}</span></span>`
        : `<span class="pkg">${breakable(row.name)}</span>`;
      const chevron = expandable
        ? '<svg class="row-chev" width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
        : '<span class="row-chev-spacer" aria-hidden="true"></span>';
      const dl = formatDownloads(row.weeklyDownloads);
      const subParts = [];
      if (dl) subParts.push(`${dl}/wk`);
      if (expandable) subParts.push('details');
      return `<tr class="row semantic-row v-${verdict}" data-verdict="${verdict}" data-severity="${tone}" data-name="${esc(row.name)}" data-search="${esc(`${row.name} ${row.version ?? ''} ${row.declaredPeerRange ?? ''}`.toLowerCase())}"${
        expandable ? ` data-detail="${index}" tabindex="0" role="button" aria-expanded="false"` : ''
      }>
    <td class="n"><div class="pkg-wrap">${chevron}<div>${nameHtml}<span class="sub mono">${esc(subParts.join(' · '))}</span></div></div></td>
    <td class="d"><code class="peer-code">${esc(row.declaredPeerRange ?? 'none')}</code></td>
    ${cell(row.results[v9])}
    ${cell(row.results[v10])}
    <td class="v"><span class="verdict ${verdict}">${esc(VERDICT_TEXT[verdict])}</span></td>
  </tr>${crashDetail(row, v10, tone)}`;
    })
    .join('\n');

  const filterButtons = [
    { key: 'all', label: 'All', count: total },
    { key: 'blocked', label: 'Blocked', count: counts.blocked },
    ...(counts['silent-drift'] > 0 ? [{ key: 'silent-drift', label: 'Silent drift', count: counts['silent-drift'] }] : []),
    { key: 'rescuable', label: 'Rescuable', count: counts.rescuable },
    { key: 'partial-rescue', label: 'Partial rescue', count: counts['partial-rescue'] },
    { key: 'force', label: 'Safe to force', count: counts.force },
    { key: 'clean', label: 'Ready', count: counts.clean },
    { key: 'harness-misconfig', label: 'Not measured', count: counts['harness-misconfig'] },
  ]
    .map(
      (btn, idx) =>
        `<button type="button" class="seg-opt${idx === 0 ? ' active' : ''}" data-filter="${btn.key}" aria-pressed="${idx === 0 ? 'true' : 'false'}">${esc(btn.label)} <span class="seg-count">${btn.count}</span></button>`
    )
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>eslint10-matrix / ESLint ${esc(v10)} compatibility matrix</title>
<meta name="description" content="Every plugin installed and executed against real ESLint ${esc(v9)} and ${esc(v10)} with all rules enabled. Declared peerDependencies are the claim; this is the evidence.">
<script>
(function(){try{var p=new URLSearchParams(window.location.search);if(p.get("embed")==="1"){document.documentElement.dataset.embed="1";}var t=window.localStorage.getItem("booyaka:theme");if(t==="dark"||t==="light"){document.documentElement.dataset.theme=t;}}catch(e){}})();
</script>
<style>
:root {
  color-scheme: light;
  --bg: #f8f8f9;
  --surface: #ffffff;
  --surface-2: #ffffff;
  --surface-subtle: #f1f1f3;
  --surface-hover: #e8e8ec;
  --border: rgba(15, 15, 20, 0.08);
  --border-strong: rgba(15, 15, 20, 0.16);
  --ink: #111113;
  --ink-2: #52525b;
  --ink-3: #71717a;
  --accent: #d94e2a;
  --accent-hover: #c2411f;
  --accent-soft: rgba(217, 78, 42, 0.10);
  --accent-ink: #9f3216;
  --on-accent: #ffffff;
  --forest: #15803d;
  --forest-soft: rgba(21, 128, 61, 0.10);
  --forest-ink: #14532d;
  --ochre: #b45309;
  --ochre-soft: rgba(180, 83, 9, 0.11);
  --ochre-ink: #78350f;
  --crimson: #dc2626;
  --crimson-soft: rgba(220, 38, 38, 0.10);
  --crimson-ink: #991b1b;
  --steel: #0369a1;
  --steel-soft: rgba(3, 105, 161, 0.10);
  --steel-ink: #0c4a6e;
  --pause: #52525b;
  --pause-soft: #f1f1f3;
  --pause-ink: #27272a;
  --switch-off: #d4d4d8;
  --switch-thumb: #ffffff;
  --scrim: rgba(15, 15, 20, 0.34);
  --shadow-sm: 0 1px 2px rgba(15, 15, 20, 0.05);
  --shadow-md: 0 10px 28px rgba(15, 15, 20, 0.10);
  --radius-sm: 6px;
  --radius: 10px;
  --topbar-h: 46px;
  --font-ui: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --font-prose: ui-serif, Georgia, "Iowan Old Style", Cambria, serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  accent-color: var(--accent);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --bg: #0c0c0d;
    --surface: #131315;
    --surface-2: #1a1a1d;
    --surface-subtle: #1f1f23;
    --surface-hover: #27272c;
    --border: rgba(255, 255, 255, 0.08);
    --border-strong: rgba(255, 255, 255, 0.15);
    --ink: #f4f4f6;
    --ink-2: #a1a1aa;
    --ink-3: #7c7c86;
    --accent: #f06a43;
    --accent-hover: #f5805d;
    --accent-soft: rgba(240, 106, 67, 0.14);
    --accent-ink: #ffb39b;
    --on-accent: #0c0c0d;
    --forest: #34d399;
    --forest-soft: rgba(52, 211, 153, 0.13);
    --forest-ink: #a7f3d0;
    --ochre: #fbbf24;
    --ochre-soft: rgba(251, 191, 36, 0.14);
    --ochre-ink: #fde68a;
    --crimson: #f87171;
    --crimson-soft: rgba(248, 113, 113, 0.14);
    --crimson-ink: #fecaca;
    --steel: #60a5fa;
    --steel-soft: rgba(96, 165, 250, 0.14);
    --steel-ink: #bfdbfe;
    --pause: #a1a1aa;
    --pause-soft: #1f1f23;
    --pause-ink: #d4d4d8;
    --switch-off: #323238;
    --switch-thumb: #f4f4f6;
    --scrim: rgba(0, 0, 0, 0.56);
    --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.35), 0 1px 0 rgba(255, 255, 255, 0.04) inset;
    --shadow-md: 0 12px 32px rgba(0, 0, 0, 0.50);
  }
}
html[data-theme="dark"] {
  color-scheme: dark;
  --bg: #0c0c0d;
  --surface: #131315;
  --surface-2: #1a1a1d;
  --surface-subtle: #1f1f23;
  --surface-hover: #27272c;
  --border: rgba(255, 255, 255, 0.08);
  --border-strong: rgba(255, 255, 255, 0.15);
  --ink: #f4f4f6;
  --ink-2: #a1a1aa;
  --ink-3: #7c7c86;
  --accent: #f06a43;
  --accent-hover: #f5805d;
  --accent-soft: rgba(240, 106, 67, 0.14);
  --accent-ink: #ffb39b;
  --on-accent: #0c0c0d;
  --forest: #34d399;
  --forest-soft: rgba(52, 211, 153, 0.13);
  --forest-ink: #a7f3d0;
  --ochre: #fbbf24;
  --ochre-soft: rgba(251, 191, 36, 0.14);
  --ochre-ink: #fde68a;
  --crimson: #f87171;
  --crimson-soft: rgba(248, 113, 113, 0.14);
  --crimson-ink: #fecaca;
  --steel: #60a5fa;
  --steel-soft: rgba(96, 165, 250, 0.14);
  --steel-ink: #bfdbfe;
  --pause: #a1a1aa;
  --pause-soft: #1f1f23;
  --pause-ink: #d4d4d8;
  --switch-off: #323238;
  --switch-thumb: #f4f4f6;
  --scrim: rgba(0, 0, 0, 0.56);
  --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.35), 0 1px 0 rgba(255, 255, 255, 0.04) inset;
  --shadow-md: 0 12px 32px rgba(0, 0, 0, 0.50);
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font: 13.5px/1.45 var(--font-ui);
  background: var(--bg);
  color: var(--ink);
  -webkit-font-smoothing: antialiased;
}
button, input { font: inherit; color: inherit; }
a { color: var(--accent-ink); text-decoration: none; }
a:hover { text-decoration: underline; }
code { font-family: var(--font-mono); font-variant-numeric: tabular-nums; font-size: 12px; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.hidden { display: none !important; }
.mono { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
.prose { font: 15.5px/1.65 var(--font-prose); color: var(--ink); }
html[data-embed="1"] [data-hide-embed] { display: none !important; }

/* Sticky 46px Top Instrument Bar */
.radar-header {
  position: sticky;
  top: 0;
  z-index: 30;
  background: var(--surface);
}
.topbar {
  height: var(--topbar-h);
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  padding: 0 16px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}
.topbar-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.brand-mark { display: block; width: 16px; height: 16px; color: var(--ink); flex-shrink: 0; }
.brand-name { font-size: 14px; font-weight: 650; letter-spacing: -0.025em; color: var(--ink); line-height: 1; white-space: nowrap; }
.brand-sep { color: var(--border-strong); font-family: var(--font-mono); font-size: 11px; }
.brand-sub { font-family: var(--font-mono); font-size: 10.5px; font-weight: 600; letter-spacing: 0.1em; text-transform: uppercase; color: var(--ink-3); white-space: nowrap; }
.brand-ver {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 10.5px;
  color: var(--ink-3);
  padding: 1px 6px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-subtle);
  white-space: nowrap;
}
.topbar-tabs { display: flex; align-items: stretch; height: var(--topbar-h); gap: 2px; }
.mode-tab {
  position: relative;
  border: 0;
  background: transparent;
  color: var(--ink-2);
  padding: 0 16px;
  height: 100%;
  display: inline-flex;
  align-items: center;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.01em;
  cursor: pointer;
  white-space: nowrap;
  transition: color 0.12s ease, background 0.12s ease;
}
.mode-tab:hover { color: var(--ink); background: var(--surface-subtle); }
.mode-tab.active { color: var(--ink); box-shadow: inset 0 -2px 0 var(--accent); }
.topbar-right { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.telemetry-btn {
  display: inline-flex;
  align-items: center;
  height: 28px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-subtle);
  color: var(--ink-2);
  text-decoration: none;
  overflow: hidden;
  transition: border-color 0.12s ease, background 0.12s ease;
}
.telemetry-btn:hover { border-color: var(--border-strong); background: var(--surface-hover); text-decoration: none; }
.telem-seg {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 0 9px;
  height: 100%;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: var(--ink-2);
  white-space: nowrap;
}
.telem-seg + .telem-seg { border-left: 1px solid var(--border); }
.telem-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--forest); flex-shrink: 0; }
.telem-ok { color: var(--forest-ink); }
.icon-btn {
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--ink-2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 600;
  transition: color 0.12s ease, border-color 0.12s ease, background 0.12s ease;
}
.icon-btn:hover { color: var(--ink); border-color: var(--border-strong); background: var(--surface-subtle); }

/* Inline Hairline Metric Ledger */
.metric-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  padding: 9px 18px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 12px;
  color: var(--ink-2);
  overflow-x: auto;
}
.metric-ledger { display: inline-flex; align-items: center; gap: 18px; flex-wrap: nowrap; }
.metric-seg { display: inline-flex; align-items: baseline; gap: 6px; white-space: nowrap; }
.metric-seg + .metric-seg { padding-left: 18px; border-left: 1px solid var(--border); }
.metric-k { font-size: 10px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--ink-3); font-weight: 600; }
.metric-v { font-weight: 700; color: var(--ink); }
.metric-ok { color: var(--forest); }
.metric-ochre { color: var(--ochre); }
.metric-warn { color: var(--crimson); }
.metric-info { color: var(--steel); }
.metric-muted { color: var(--pause); }
.dist-bar { width: 160px; height: 6px; border-radius: 3px; overflow: hidden; flex-shrink: 0; background: var(--surface-subtle); display: block; }

/* Main Content */
.radar-main { max-width: 1180px; margin: 0 auto; padding: 18px 18px 44px; }
.intro-strip {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.intro-copy { margin: 0; color: var(--ink-2); font-size: 13px; max-width: 78ch; }
.intro-copy strong { color: var(--ink); font-weight: 600; }
.sec-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
.sec-title {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.09em;
  text-transform: uppercase;
  color: var(--ink-3);
}
.field-hint { font-family: var(--font-mono); font-variant-numeric: tabular-nums; font-size: 11px; color: var(--ink-3); }

/* What Moved Panel */
.moved {
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-left: 2px solid var(--accent);
  border-radius: var(--radius);
  box-shadow: var(--shadow-sm);
  padding: 12px 14px;
  margin-bottom: 14px;
}
.moved summary { cursor: pointer; font-weight: 600; font-size: 13px; color: var(--ink); }
.moved .crashes { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border); }
.moved .crashes li { grid-template-columns: 240px minmax(0, 1fr); }
.moved code { color: var(--steel-ink); }
.moved li.m-unexplained code, .moved li.m-removed code { color: var(--crimson-ink); }
.moved li.m-unknown-env code { color: var(--ink-3); }
.moved.none { border-left-color: var(--forest); color: var(--ink-2); font-size: 12.5px; }

/* Toolbar */
.toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.seg-bar {
  display: inline-flex;
  flex-wrap: wrap;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-subtle);
  padding: 2px;
  gap: 2px;
}
.seg-opt {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ink-2);
  padding: 3px 9px;
  border-radius: 4px;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.1s ease, color 0.1s ease, border-color 0.1s ease;
}
.seg-opt:hover { color: var(--ink); }
.seg-opt.active {
  background: var(--surface);
  color: var(--ink);
  border-color: var(--border-strong);
  box-shadow: var(--shadow-sm);
}
.seg-count {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 10.5px;
  color: var(--ink-3);
}
.seg-opt.active .seg-count { color: var(--accent-ink); }

.toggle-chip {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--ink-2);
  padding: 4px 9px 4px 7px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  cursor: pointer;
  user-select: none;
  white-space: nowrap;
}
.toggle-chip:hover { border-color: var(--border-strong); color: var(--ink); }
.sw-control { position: relative; display: inline-flex; align-items: center; flex-shrink: 0; }
.sw-input { position: absolute; opacity: 0; width: 28px; height: 16px; margin: 0; cursor: pointer; }
.sw-track {
  width: 28px;
  height: 16px;
  border-radius: 999px;
  background: var(--switch-off);
  border: 1px solid var(--border-strong);
  position: relative;
  transition: background 0.14s ease, border-color 0.14s ease;
}
.sw-thumb {
  position: absolute;
  top: 1px;
  left: 1px;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--switch-thumb);
  transition: transform 0.14s cubic-bezier(0.2, 0.8, 0.2, 1);
}
.sw-input:checked + .sw-track { background: var(--accent); border-color: var(--accent); }
.sw-input:checked + .sw-track .sw-thumb { transform: translateX(12px); }
.sw-input:focus-visible + .sw-track { outline: 2px solid var(--accent); outline-offset: 2px; }

.search-input {
  margin-left: auto;
  flex: 1 1 220px;
  max-width: 280px;
  min-width: 180px;
  border: 1px solid var(--border-strong);
  background: var(--surface);
  color: var(--ink);
  border-radius: var(--radius-sm);
  padding: 5px 10px;
  font-size: 12.5px;
}
.search-input::placeholder { color: var(--ink-3); }
.search-input:focus { outline: 2px solid var(--accent); outline-offset: -1px; }

/* Hairline Matrix Table */
.ledger-panel {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface-2);
  box-shadow: var(--shadow-sm);
  overflow: hidden;
}
.table-wrapper { overflow-x: auto; container-type: inline-size; }
table { width: 100%; border-collapse: separate; border-spacing: 0; }
thead th {
  text-align: left;
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--ink-3);
  padding: 10px 14px;
  border-bottom: 1px solid var(--border-strong);
  background: var(--surface-subtle);
  white-space: nowrap;
}
td {
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
}
tbody tr:last-child td { border-bottom: 0; }
.semantic-row > td:first-child,
tr.detail > td:first-child { border-left: 3px solid var(--border-strong); }
.semantic-row[data-severity="err"] > td:first-child,
tr.detail[data-severity="err"] > td:first-child { border-left-color: var(--crimson); }
.semantic-row[data-severity="warn"] > td:first-child,
tr.detail[data-severity="warn"] > td:first-child { border-left-color: var(--ochre); }
.semantic-row[data-severity="ok"] > td:first-child,
tr.detail[data-severity="ok"] > td:first-child { border-left-color: var(--forest); }
.semantic-row[data-severity="info"] > td:first-child,
tr.detail[data-severity="info"] > td:first-child { border-left-color: var(--steel); }
.semantic-row[data-severity="muted"] > td:first-child,
tr.detail[data-severity="muted"] > td:first-child { border-left-color: var(--pause); }

tr.row[data-detail] { cursor: pointer; }
tr.row:hover > td { background: var(--surface-subtle); }
tr.row[aria-expanded="true"] > td { background: var(--surface-subtle); }
tr.detail > td { background: var(--bg); padding: 12px 16px 12px 30px; }

.pkg-wrap { display: flex; align-items: flex-start; gap: 7px; }
td.n { min-width: 260px; }
td.d { max-width: 280px; }
.row-chev { color: var(--ink-3); flex-shrink: 0; margin-top: 3px; transition: transform 0.12s ease, color 0.12s ease; }
.row-chev-spacer { width: 12px; flex-shrink: 0; }
tr.row:hover .row-chev, tr.row[aria-expanded="true"] .row-chev { color: var(--ink); }
tr.row[aria-expanded="true"] .row-chev { transform: rotate(90deg); }
.pkg { display: block; font-weight: 600; font-size: 13px; color: var(--ink); overflow-wrap: anywhere; }
.pkg-ver { color: var(--ink-2); font-weight: 500; font-size: 11.5px; margin-left: 1px; white-space: nowrap; }
.sub { display: block; color: var(--ink-3); font-size: 11px; margin-top: 2px; }
.peer-code { font-size: 11.5px; color: var(--ink-2); overflow-wrap: anywhere; }

/* v3 Translucent Semantic Pills */
.pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  border-radius: var(--radius-sm);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.01em;
  background: var(--pause-soft);
  color: var(--pause-ink);
  white-space: nowrap;
}
.pill-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex-shrink: 0; }
.pill.clean { background: var(--forest-soft); color: var(--forest-ink); }
.pill.rule-crash, .pill.silent-drift { background: var(--crimson-soft); color: var(--crimson-ink); }
.pill.load-fail, .pill.install-fail { background: var(--ochre-soft); color: var(--ochre-ink); }
.pill.untested, .pill.harness-misconfig { background: var(--pause-soft); color: var(--pause-ink); }

.verdict {
  display: inline-flex;
  align-items: center;
  font-size: 12px;
  font-weight: 650;
  white-space: nowrap;
}
.verdict.blocked, .verdict.silent-drift { color: var(--crimson); }
.verdict.rescuable, .verdict.partial-rescue { color: var(--steel); }
.verdict.force { color: var(--ochre); }
.verdict.clean { color: var(--forest); }
.verdict.untested, .verdict.harness-misconfig { color: var(--pause); }

/* Expanded Details */
.crashes { margin: 0; padding: 0; list-style: none; display: grid; gap: 6px; }
.crashes li { display: grid; grid-template-columns: 230px minmax(0, 1fr); gap: 12px; font-size: 12px; align-items: baseline; }
.crashes code { color: var(--crimson-ink); overflow-wrap: anywhere; }
.crashes span { color: var(--ink-2); overflow-wrap: anywhere; }
.crashes li.rescue, .crashes li.harness, .crashes li.measured { padding-bottom: 6px; border-bottom: 1px solid var(--border); margin-bottom: 2px; }
.crashes li.rescue code { color: var(--steel-ink); }
.crashes li.rescue span { color: var(--ink); }
.crashes li.harness code { color: var(--ochre-ink); }
.crashes li.measured code, .crashes li.measured span { color: var(--ink-3); }

.empty-state { padding: 32px 20px; text-align: center; color: var(--ink-3); font-family: var(--font-mono); font-size: 12px; }

/* Methodology View */
.notes-panel { padding: 20px 22px; display: grid; gap: 16px; }
.notes-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
.notes-card { padding: 12px 14px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg); }
.notes-card h3 { margin: 0 0 6px; font-family: var(--font-mono); font-size: 10.5px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--ink-3); }
.notes-card p { margin: 0; font-size: 12.5px; color: var(--ink-2); }
.code-pre {
  margin: 0;
  padding: 12px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 11.5px;
  line-height: 1.55;
  overflow-x: auto;
  color: var(--ink-2);
}

/* Shortcuts Popover */
kbd {
  font-family: var(--font-mono);
  font-size: 11px;
  padding: 1px 5px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-strong);
  background: var(--surface-subtle);
  color: var(--ink);
}
.shortcuts-popover {
  position: fixed;
  right: 16px;
  top: 56px;
  width: 296px;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  box-shadow: var(--shadow-md);
  padding: 12px 14px;
  z-index: 55;
}
.shortcuts-popover h2 {
  margin: 0 0 8px;
  padding-bottom: 7px;
  border-bottom: 1px solid var(--border);
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--ink-2);
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.shortcut-row { display: flex; justify-content: space-between; align-items: center; padding: 4px 0; font-size: 12px; color: var(--ink-2); }

/* Footer */
.radar-footer {
  margin-top: 22px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--ink-3);
}

@media (max-width: 760px) {
  .topbar { grid-template-columns: 1fr auto; height: auto; padding: 8px 12px 0; }
  .topbar-tabs { grid-column: 1 / -1; order: 3; height: 40px; margin-top: 6px; border-top: 1px solid var(--border); }
  .brand-sub, .brand-sep { display: none; }
  .metric-bar { padding: 8px 12px; }
  .dist-bar { display: none; }
  .radar-main { padding: 14px 12px 32px; }
  .d, th.d { display: none; }
  .crashes li, .moved .crashes li { grid-template-columns: 1fr; gap: 2px; }
  .search-input { margin-left: 0; max-width: none; flex: 1 1 100%; }
}
</style>
</head>
<body>
<div class="radar-header">
  <header class="topbar">
    <div class="topbar-left" data-hide-embed>
      <svg class="brand-mark" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="0.75" y="0.75" width="14.5" height="14.5" rx="2" stroke="currentColor" stroke-width="1.25"/>
        <rect x="3" y="3" width="5.5" height="5.5" rx="0.75" fill="var(--accent)"/>
        <line x1="10.25" y1="3.5" x2="13" y2="3.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="square"/>
        <line x1="10.25" y1="6.5" x2="13" y2="6.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="square"/>
        <line x1="3" y1="11.5" x2="13" y2="11.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="square"/>
      </svg>
      <span class="brand-name">eslint10-matrix</span>
      <span class="brand-sep" aria-hidden="true">/</span>
      <span class="brand-sub">MATRIX</span>
      <span class="brand-ver">v${esc(v10)}</span>
    </div>

    <nav class="topbar-tabs" role="tablist" aria-label="Matrix views">
      <button type="button" class="mode-tab active" role="tab" aria-selected="true" data-tab="matrix">Matrix</button>
      <button type="button" class="mode-tab" role="tab" aria-selected="false" data-tab="notes">Methodology</button>
    </nav>

    <div class="topbar-right">
      <a class="telemetry-btn" href="./matrix.json" title="Generated ${esc(matrix.generatedAt)} · schema v${esc(matrix.schemaVersion)}">
        <span class="telem-seg telem-ok"><span class="telem-dot"></span>JSON</span>
        <span class="telem-seg">${esc(snapshotDate)}</span>
      </a>
      <button type="button" class="icon-btn" id="shortcuts-toggle" aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)">?</button>
      <button type="button" class="icon-btn" id="theme-toggle" data-hide-embed aria-label="Switch light or dark theme" title="Switch light or dark theme">
        <svg id="icon-sun" class="hidden" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="3" stroke="currentColor" stroke-width="1.35"/>
          <path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M12.4 3.6l-1.05 1.05M4.65 11.35L3.6 12.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
        </svg>
        <svg id="icon-moon" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M12.75 9.9A5.25 5.25 0 0 1 6.1 3.25a5.5 5.5 0 1 0 6.65 6.65z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/>
        </svg>
      </button>
    </div>
  </header>

  <div class="metric-bar" aria-label="Compatibility summary metrics">
    <div class="metric-ledger">
      <span class="metric-seg"><span class="metric-k">TOTAL</span><span class="metric-v">${total}</span></span>
      <span class="metric-seg"><span class="metric-k">READY</span><span class="metric-v metric-ok">${counts.clean}</span></span>
      <span class="metric-seg"><span class="metric-k">FORCE</span><span class="metric-v metric-ochre">${counts.force}</span></span>
      <span class="metric-seg"><span class="metric-k">RESCUABLE</span><span class="metric-v metric-info">${rescueTotal}</span></span>
      <span class="metric-seg"><span class="metric-k">BLOCKED</span><span class="metric-v metric-warn">${blockedTotal}</span></span>
      <span class="metric-seg"><span class="metric-k">SKIPPED</span><span class="metric-v metric-muted">${skippedTotal}</span></span>
      <span class="metric-seg"><span class="metric-k">PASS RATE</span><span class="metric-v">${passRate}</span></span>
    </div>
    ${distributionBar(counts, total)}
  </div>
</div>

<main class="radar-main">
  <section id="view-matrix" aria-label="Compatibility matrix">
    <div class="intro-strip">
      <p class="intro-copy">Executed against real ESLint <code class="mono">${esc(v9)}</code> and <code class="mono">${esc(v10)}</code> with every rule enabled at <code>error</code>. Blocked plugins are re-tested with <a href="https://www.npmjs.com/package/@eslint/compat">@eslint/compat</a>. Click any expandable row for rules and exact install versions.</p>
      <span class="field-hint" id="match-count">${total} visible</span>
    </div>

${movedPanel(moved)}

    <div class="sec-head">
      <h1 class="sec-title">01 / COMPATIBILITY MATRIX</h1>
      <span class="field-hint">ESLint ${esc(v9)} vs ${esc(v10)} · schema v${esc(matrix.schemaVersion)}</span>
    </div>

    <div class="toolbar">
      <div class="seg-bar" role="group" aria-label="Verdict filter">
        ${filterButtons}
      </div>

      <label class="toggle-chip">
        <span class="sw-control">
          <input type="checkbox" class="sw-input" id="actionable-only">
          <span class="sw-track" aria-hidden="true"><span class="sw-thumb"></span></span>
        </span>
        <span>Actionable only</span>
      </label>

      <input type="search" id="q" class="search-input" placeholder="Filter plugins, versions, peers (/)" aria-label="Filter plugins by name">
    </div>

    <div class="ledger-panel">
      <div class="table-wrapper" tabindex="0" role="region" aria-label="ESLint plugin compatibility matrix">
        <table>
          <thead><tr>
            <th scope="col">Plugin</th><th scope="col" class="d">Peer range</th>
            <th scope="col">ESLint ${esc(v9)}</th><th scope="col">ESLint ${esc(v10)}</th><th scope="col">Verdict</th>
          </tr></thead>
          <tbody id="rows">
${rows}
          </tbody>
        </table>
      </div>
      <div class="empty-state" id="empty" hidden>No plugins match that filter.</div>
    </div>
  </section>

  <section id="view-notes" class="hidden" aria-label="Methodology and CLI reference">
    <div class="sec-head">
      <h1 class="sec-title">02 / METHODOLOGY &amp; CLI</h1>
      <span class="field-hint">Generated ${esc(matrix.generatedAt)}</span>
    </div>
    <div class="ledger-panel notes-panel">
      <p class="prose" style="margin:0;">
        A declared <code>peerDependencies</code> range is a claim last checked at publish time. This board executes every plugin inside a clean temp directory against real ESLint ${esc(v9)} and ${esc(v10)}, enables every exported rule at <code>error</code>, and lints a fixture corpus covering React, hooks, CommonJS, ESM, JSX-a11y, and TypeScript.
      </p>
      <div class="notes-grid">
        <div class="notes-card">
          <h3>Rescue pass</h3>
          <p>Blocked plugins are re-run wrapped with <code>@eslint/compat</code>. <strong>rescuable</strong> means every crashing rule recovered; <strong>partial rescue</strong> lists the residuals.</p>
        </div>
        <div class="notes-card">
          <h3>Environment records</h3>
          <p>Each ESLint major installs independently and records exact disk versions under <code>measuredWith</code> so drift between runs stays attributable.</p>
        </div>
        <div class="notes-card">
          <h3>Harness separation</h3>
          <p>Failures caused by missing peers or broken environments on both ESLint 9 and 10 are grouped under <strong>not measured</strong> instead of counting as regressions.</p>
        </div>
      </div>
      <pre class="code-pre"># Read this published board for your repo
npx eslint10-matrix check

# Execute your own installed versions on your own source files
npx eslint10-matrix scan</pre>
    </div>
  </section>

  <footer class="radar-footer" data-hide-embed>
    <span>Christo Bosch / Booyaka101 · Built by executing plugins, not by reading manifests. <a href="https://github.com/Booyaka101/eslint10-matrix">Source</a> · MIT</span>
    <span><a href="./matrix.json">matrix.json</a> · Zero CDN · Offline-first HTML</span>
  </footer>
</main>

<div class="shortcuts-popover hidden" id="shortcuts-popover" role="dialog" aria-label="Keyboard shortcuts">
  <h2><span>Shortcuts</span><button type="button" class="icon-btn" id="shortcuts-close" aria-label="Close shortcuts">&times;</button></h2>
  <div class="shortcut-row"><span>Focus filter search</span><kbd>/</kbd></div>
  <div class="shortcut-row"><span>Expand or collapse row</span><kbd>Enter</kbd></div>
  <div class="shortcut-row"><span>Toggle shortcuts</span><kbd>?</kbd></div>
  <div class="shortcut-row"><span>Close popover</span><kbd>Esc</kbd></div>
</div>

<script>
(function () {
  "use strict";

  // Shared booyaka:theme persistence, cross-tab sync, and same-origin postMessage sync
  var themeBtn = document.getElementById('theme-toggle');
  var iconSun = document.getElementById('icon-sun');
  var iconMoon = document.getElementById('icon-moon');

  function writeStorage(k, v) { try { window.localStorage.setItem(k, v); } catch (e) {} }
  function currentTheme() {
    var t = document.documentElement.dataset.theme;
    if (t === 'dark' || t === 'light') return t;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  function syncThemeUI() {
    var dark = currentTheme() === 'dark';
    if (iconSun) iconSun.classList.toggle('hidden', !dark);
    if (iconMoon) iconMoon.classList.toggle('hidden', dark);
    if (themeBtn) themeBtn.title = dark ? 'Switch to Pure Paper (light)' : 'Switch to Crisp Obsidian (dark)';
  }
  syncThemeUI();

  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      var next = currentTheme() === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      writeStorage('booyaka:theme', next);
      syncThemeUI();
    });
  }
  window.addEventListener('message', function (ev) {
    if (ev.origin !== window.location.origin) return;
    var msg = ev.data;
    if (msg && msg.type === 'booyaka:theme' && (msg.theme === 'dark' || msg.theme === 'light')) {
      document.documentElement.dataset.theme = msg.theme;
      syncThemeUI();
    }
  });
  window.addEventListener('storage', function (ev) {
    if (ev.key !== 'booyaka:theme') return;
    if (ev.newValue === 'dark' || ev.newValue === 'light') {
      document.documentElement.dataset.theme = ev.newValue;
    } else {
      delete document.documentElement.dataset.theme;
    }
    syncThemeUI();
  });

  // Tabs
  var tabs = Array.prototype.slice.call(document.querySelectorAll('.mode-tab'));
  tabs.forEach(function (tab) {
    tab.addEventListener('click', function () {
      var target = tab.dataset.tab;
      tabs.forEach(function (t) {
        var on = t.dataset.tab === target;
        t.classList.toggle('active', on);
        t.setAttribute('aria-selected', String(on));
      });
      document.getElementById('view-matrix').classList.toggle('hidden', target !== 'matrix');
      document.getElementById('view-notes').classList.toggle('hidden', target !== 'notes');
    });
  });

  // Matrix filter & expandable rows
  var rows = Array.prototype.slice.call(document.querySelectorAll('tr.row'));
  var buttons = Array.prototype.slice.call(document.querySelectorAll('button[data-filter]'));
  var search = document.getElementById('q');
  var actionableOnly = document.getElementById('actionable-only');
  var matchCount = document.getElementById('match-count');
  var empty = document.getElementById('empty');
  var active = 'all';

  function detailRow(row) {
    var next = row.nextElementSibling;
    return next && next.classList.contains('detail') ? next : null;
  }

  function apply() {
    var term = search.value.trim().toLowerCase();
    var hideClean = actionableOnly && actionableOnly.checked;
    var shown = 0;
    rows.forEach(function (row) {
      var okFilter = active === 'all' || row.dataset.verdict === active;
      var okActionable = !hideClean || row.dataset.verdict !== 'clean';
      var haystack = row.dataset.search || row.dataset.name.toLowerCase();
      var okTerm = term === '' || haystack.indexOf(term) !== -1;
      var visible = okFilter && okActionable && okTerm;
      row.hidden = !visible;
      if (visible) shown++;
      var detail = detailRow(row);
      if (detail && !visible) {
        detail.hidden = true;
        row.setAttribute('aria-expanded', 'false');
      }
    });
    if (matchCount) matchCount.textContent = shown + ' visible';
    empty.hidden = shown !== 0;
  }

  function toggle(row) {
    if (row.hidden) return;
    var detail = detailRow(row);
    if (!detail) return;
    var open = detail.hidden;
    detail.hidden = !open;
    row.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  buttons.forEach(function (button) {
    button.addEventListener('click', function () {
      active = button.dataset.filter;
      buttons.forEach(function (b) {
        var on = b === button;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', String(on));
      });
      apply();
    });
  });

  if (actionableOnly) actionableOnly.addEventListener('change', apply);

  rows.forEach(function (row) {
    if (!row.dataset.detail) return;
    row.addEventListener('click', function () { toggle(row); });
    row.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle(row); }
    });
  });

  search.addEventListener('input', apply);

  // Shortcuts popover & keyboard handling
  var shortcutsPop = document.getElementById('shortcuts-popover');
  function toggleShortcuts(force) {
    if (!shortcutsPop) return;
    var next = typeof force === 'boolean' ? force : shortcutsPop.classList.contains('hidden');
    shortcutsPop.classList.toggle('hidden', !next);
  }
  var shortcutsBtn = document.getElementById('shortcuts-toggle');
  var shortcutsClose = document.getElementById('shortcuts-close');
  if (shortcutsBtn) shortcutsBtn.addEventListener('click', function () { toggleShortcuts(); });
  if (shortcutsClose) shortcutsClose.addEventListener('click', function () { toggleShortcuts(false); });

  document.addEventListener('keydown', function (ev) {
    var target = ev.target;
    var tag = (target && target.tagName) || '';
    var editing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target && target.isContentEditable);
    if (ev.key === 'Escape') {
      toggleShortcuts(false);
      return;
    }
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (!editing && ev.key === '/') {
      ev.preventDefault();
      var matrixTab = document.querySelector('[data-tab="matrix"]');
      if (matrixTab && !matrixTab.classList.contains('active')) matrixTab.click();
      search.focus();
    } else if (!editing && ev.key === '?') {
      ev.preventDefault();
      toggleShortcuts();
    }
  });

  apply();
})();
</script>
</body>
</html>
`;
}

/**
 * The board this one replaces, if there is one. A baseline that cannot be read
 * is not an error and not news: the page renders without the panel, the same
 * way the nightly drift guard skips rather than failing on a CDN hiccup.
 */
async function movedSince(matrix) {
  if (!sincePath) return null;
  try {
    const { matrix: before } = await loadMatrix({ url: sincePath, noCache: true });
    return diffMatrices({ matrix: before, source: sincePath }, { matrix, source: inputPath });
  } catch (err) {
    console.error(`site: no "what moved" panel, ${sincePath} did not load: ${err.message}`);
    return null;
  }
}

async function main() {
  let matrix;
  try {
    matrix = JSON.parse(await readFile(inputPath, 'utf8'));
  } catch (err) {
    console.error(
      err.code === 'ENOENT'
        ? `site: no matrix at ${inputPath}. Run the runner first, or pass --in <matrix.json>.`
        : `site: could not read ${inputPath}: ${err.message}`
    );
    process.exit(1);
  }

  if (matrix?.schemaVersion !== 1 || !Array.isArray(matrix.plugins) || !matrix.eslintVersions) {
    console.error(`site: ${inputPath} is not a v1 matrix document`);
    process.exit(1);
  }

  await mkdir(outDir, { recursive: true });
  const html = render(matrix, await movedSince(matrix));
  await writeFile(join(outDir, 'index.html'), html, 'utf8');
  await writeFile(join(outDir, 'matrix.json'), JSON.stringify(matrix, null, 2), 'utf8');
  await writeFile(join(outDir, '.nojekyll'), '', 'utf8');
  console.log(`site: wrote ${join(outDir, 'index.html')} (${matrix.plugins.length} plugins, ${Math.round(html.length / 1024)} kB)`);
}

await main();
