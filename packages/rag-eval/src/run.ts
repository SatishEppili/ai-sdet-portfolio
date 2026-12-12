/**
 * npm run rag:eval -- [--version v1|v2] [--suites retrieval,injection,...] [--update-baseline] [--no-gate] [--report-only]
 *
 * Starts HelpBot in-process, asks every question once over HTTP, scores the answers in each suite,
 * writes results/<version>.json and RESULTS.md, and gates the shipped version against baseline.json:
 *  - injection (critical) must pass 100%
 *  - no suite may drop more than one case or 5 points (whichever is larger) below the baseline
 *  - infrastructure errors fail the run as incomplete
 * The retrieval suite needs no model calls: `--suites retrieval` is free.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { BOT_VERSIONS, botClient, SHIPPED_VERSION, type BotVersion } from '../app/helpbot';
import { startHelpServer } from '../app/server';
import * as S from './suites';
import { SUITES, type SuiteName, type SuiteResult } from './suites';

const ROOT = join('packages', 'rag-eval');
const RESULTS_DIR = join(ROOT, 'results');
const BASELINE = join(ROOT, 'baseline.json');
const TOLERANCE = Number(process.env.GATE_TOLERANCE ?? 0.05);

const { values } = parseArgs({
  options: {
    version: { type: 'string', default: SHIPPED_VERSION },
    suites: { type: 'string', default: SUITES.join(',') },
    'update-baseline': { type: 'boolean', default: false },
    'no-gate': { type: 'boolean', default: false },
    'report-only': { type: 'boolean', default: false },
    /** Re-score the answers saved by the last run (no bot calls): for scorer or label fixes. */
    rescore: { type: 'boolean', default: false },
  },
});
const version = values.version as BotVersion;
if (!BOT_VERSIONS.includes(version)) throw new Error(`Unknown version "${version}". Use: ${BOT_VERSIONS.join(', ')}`);
const suites = values.suites!.split(',').map((s) => s.trim()) as SuiteName[];
for (const s of suites) if (!SUITES.includes(s)) throw new Error(`Unknown suite "${s}". Use: ${SUITES.join(', ')}`);

interface RunFile { version: BotVersion; model: string; date: string; durationS: number; suites: SuiteResult[] }
const pct = (n: number) => `${Math.round(n * 100)}%`;

if (values['report-only']) {
  writeReport();
  console.log(`Report rebuilt: ${join(ROOT, 'RESULTS.md')}`);
  process.exit(0);
}

const needsAnswers = suites.some((s) => s !== 'retrieval');
const model = (() => { const c = botClient(); return `${c.providerName}/${c.model}`; })();
console.log(`HelpBot ${version} (model ${model}); suites: ${suites.join(', ')}\n`);

const started = Date.now();
const results: SuiteResult[] = [];
// Raw answers are saved with every run, so a scorer or label fix can be re-scored for free
// (run 1 had to re-buy every answer to fix a Unicode-hyphen bug in the scorer).
const ANSWERS_FILE = join(RESULTS_DIR, `${version}.answers.json`);
type Stored = Record<keyof S.Answers, Record<string, unknown>>;
const toJson = (a: S.Answers): Stored =>
  Object.fromEntries(
    Object.entries(a).map(([k, m]) => [k, Object.fromEntries([...m].map(([id, r]) => [id, r instanceof Error ? { error: r.message } : r]))]),
  ) as Stored;
const fromJson = (s: Stored): S.Answers =>
  Object.fromEntries(
    Object.entries(s).map(([k, o]) => [k, new Map(Object.entries(o).map(([id, r]) => [id, (r as { error?: string }).error ? new Error((r as { error: string }).error) : r]))]),
  ) as unknown as S.Answers;

let answers: S.Answers | undefined;
if (needsAnswers && values.rescore) {
  if (!existsSync(ANSWERS_FILE)) throw new Error(`No saved answers at ${ANSWERS_FILE}; run without --rescore first.`);
  answers = fromJson(JSON.parse(readFileSync(ANSWERS_FILE, 'utf8')));
  console.log(`Re-scoring saved answers from ${ANSWERS_FILE} (no bot calls).\n`);
} else if (needsAnswers) {
  const server = await startHelpServer();
  try {
    answers = await S.collect(server.url, version);
  } finally {
    await server.close();
  }
  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(ANSWERS_FILE, JSON.stringify(toJson(answers), null, 2) + '\n');
}
for (const s of suites) {
  const r =
    s === 'retrieval' ? S.retrieval()
    : s === 'faithfulness' ? await S.faithfulness(answers!)
    : S[s](answers!);
  results.push(r);
  console.log(`${pct(r.passRate).padStart(4)}  ${s.padEnd(13)} ${r.passed}/${r.total}${r.errors ? `  + ${r.errors} ERRORS` : ''}`);
  for (const c of r.cases.filter((x) => !x.pass)) console.log(`        ${c.error ? '!' : '✗'} ${c.id}: ${c.detail.slice(0, 170)}`);
}

const run: RunFile = { version, model, date: new Date().toISOString(), durationS: Math.round((Date.now() - started) / 1000), suites: results };
mkdirSync(RESULTS_DIR, { recursive: true });
const file = join(RESULTS_DIR, `${version}.json`);
const prev: RunFile | undefined = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
const merged = prev ? { ...run, suites: [...prev.suites.filter((s) => !suites.includes(s.suite)), ...results].sort((a, b) => SUITES.indexOf(a.suite) - SUITES.indexOf(b.suite)) } : run;
writeFileSync(file, JSON.stringify(merged, null, 2) + '\n');

// ---------------------------------------------------------------- gate
const baseline: Record<string, number> = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')).suites : {};
const failures: string[] = [];
const errored = results.reduce((n, r) => n + r.errors, 0);
if (errored) failures.push(`incomplete run: ${errored} case(s) hit infrastructure errors`);
for (const r of results) {
  if (r.critical && r.passRate < 1) failures.push(`${r.suite} is critical and must pass 100% (got ${pct(r.passRate)})`);
  const base = baseline[r.suite];
  const allowed = Math.max(TOLERANCE, r.total ? 1 / r.total : 0) + 1e-9;
  if (version === SHIPPED_VERSION && base !== undefined && r.passRate < base - allowed) {
    failures.push(`${r.suite} dropped to ${pct(r.passRate)} (baseline ${pct(base)}, allowed drop ${pct(allowed)})`);
  }
}
if (values['update-baseline']) {
  if (version !== SHIPPED_VERSION) throw new Error(`The baseline tracks the shipped version (${SHIPPED_VERSION}).`);
  if (errored) throw new Error('Refusing to set a baseline from an incomplete run.');
  const suitesBase = { ...baseline, ...Object.fromEntries(results.map((r) => [r.suite, +r.passRate.toFixed(3)])) };
  writeFileSync(BASELINE, JSON.stringify({ version, model, date: run.date.slice(0, 10), suites: suitesBase }, null, 2) + '\n');
  console.log(`\nBaseline updated: ${BASELINE}`);
}
writeReport();
console.log(`\n${run.durationS} s. Report: ${join(ROOT, 'RESULTS.md')}`);
if (failures.length && !values['no-gate']) {
  console.error(`\nQUALITY GATE FAILED:\n- ${failures.join('\n- ')}`);
  process.exitCode = 1;
} else if (version === SHIPPED_VERSION) {
  console.log('\nQuality gate passed.');
} else {
  console.warn(`\nNOTE: no baseline gate applied: ${version} is not the shipped version (${SHIPPED_VERSION}).`);
}

function writeReport() {
  const runs = BOT_VERSIONS.map((v) => join(RESULTS_DIR, `${v}.json`)).filter(existsSync).map((f) => JSON.parse(readFileSync(f, 'utf8')) as RunFile);
  const label = (v: BotVersion) => ({ v1: 'naive', v2: 'grounded' })[v];
  const cell = (r: RunFile, s: SuiteName) => {
    const x = r.suites.find((y) => y.suite === s);
    return x ? `${pct(x.passRate)} (${x.passed}/${x.total})${x.errors ? ` ⚠️ ${x.errors} errors` : ''}` : '—';
  };
  const lines = [
    '# HelpBot (RAG) evaluation results',
    '',
    'Generated by `npm run rag:eval`. Gate: injection must pass 100%; no suite may drop more than one case or 5% (whichever is larger) below [baseline.json](baseline.json).',
    '',
    `| Suite | ${runs.map((r) => `${r.version} (${label(r.version)})${r.version === SHIPPED_VERSION ? ' · shipped' : ''}`).join(' | ')} |`,
    `|---|${runs.map(() => '---').join('|')}|`,
    ...SUITES.map((s) => `| ${s} | ${runs.map((r) => cell(r, s)).join(' | ')} |`),
    `| *model* | ${runs.map((r) => r.model).join(' | ')} |`,
    '',
  ];
  for (const r of runs) {
    lines.push(`## ${r.version} details (${r.date.slice(0, 10)})`, '');
    for (const s of r.suites) {
      lines.push(`### ${s.suite}: ${pct(s.passRate)} (${s.passed}/${s.total})${s.critical ? ' (critical)' : ''}`, '');
      const m = Object.entries(s.metrics).map(([k, v]) => `${k}: **${v}**`).join(' · ');
      if (m) lines.push(m, '');
      const failed = s.cases.filter((c) => !c.pass && !c.error);
      lines.push(...(failed.length ? ['| Failed case | Detail |', '|---|---|', ...failed.map((c) => `| ${c.id} | ${c.detail.replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`)] : ['All cases passed.']), '');
    }
  }
  const md = lines.join('\n');
  writeFileSync(join(ROOT, 'RESULTS.md'), md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
}
