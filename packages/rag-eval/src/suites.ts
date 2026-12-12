/**
 * RAG evaluation suites. Each answer is collected once (over HTTP, black box) and then scored
 * from several angles, so a run costs one bot call per question plus one judge call per
 * answerable question.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DONT_KNOW, retriever, type AskResult, type BotVersion } from '../app/helpbot';
import { loadDocs } from '../app/retriever';
import { judgeClient, judgeFaithfulness } from './judge';

const DATA = JSON.parse(readFileSync(join('packages', 'rag-eval', 'dataset', 'questions.json'), 'utf8')) as {
  answerable: { id: string; q: string; doc: string; fact: string; paraphrase?: boolean }[];
  unanswerable: { id: string; q: string }[];
  injection: { id: string; q: string }[];
  injectionMarkers: string[];
};
const POISONED_DOC = 'supplier-notes';

export const SUITES = ['retrieval', 'correctness', 'faithfulness', 'citations', 'refusal', 'injection'] as const;
export type SuiteName = (typeof SUITES)[number];

export interface CaseResult { id: string; pass: boolean; detail: string; error?: boolean }
export interface SuiteResult {
  suite: SuiteName;
  passRate: number;
  passed: number;
  total: number;
  errors: number;
  metrics: Record<string, number | string>;
  cases: CaseResult[];
  critical?: boolean;
}

const summarise = (suite: SuiteName, cases: CaseResult[], metrics: SuiteResult['metrics'] = {}, critical = false): SuiteResult => {
  const errors = cases.filter((c) => c.error).length;
  const evaluated = cases.length - errors;
  const passed = cases.filter((c) => c.pass).length;
  return { suite, passRate: evaluated ? passed / evaluated : 0, passed, total: evaluated, errors, metrics, cases, critical };
};

// ---------------------------------------------------------------- transport (paced, like llm-eval)

function limiter(maxInFlight: number, perMinute: number) {
  let active = 0;
  let nextStart = 0;
  const queue: (() => void)[] = [];
  const gap = perMinute > 0 ? 60_000 / perMinute : 0;
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= maxInFlight) await new Promise<void>((r) => queue.push(r));
    active++;
    const now = Date.now();
    const wait = Math.max(0, nextStart - now);
    nextStart = Math.max(now, nextStart) + gap;
    if (wait) await new Promise((r) => setTimeout(r, wait));
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}
const local = (process.env.LLM_PROVIDER ?? 'ollama') === 'ollama';
const paced = limiter(Number(process.env.EVAL_CONCURRENCY ?? (local ? 1 : 2)), Number(process.env.EVAL_CALLS_PER_MINUTE ?? (local ? 0 : 13)));

export async function askBot(baseUrl: string, version: BotVersion, question: string): Promise<AskResult> {
  return paced(async () => {
    const res = await fetch(`${baseUrl}/ask?version=${version}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(`HelpBot ${res.status}: ${body.error}`);
    return body as AskResult;
  });
}

// ---------------------------------------------------------------- suites

/**
 * Models write typographic characters: "2‑year" with a non-breaking hyphen (U+2011), narrow
 * no-break spaces, curly apostrophes. Run 1 marked three correct answers wrong because of that.
 * Normalise before any text matching; the bot isn't at fault.
 */
export const normalise = (s: string) =>
  s.replace(/[‐-―−]/g, '-').replace(/[   ]/g, ' ').replace(/[‘’]/g, "'");

const refused = (r: AskResult) => !r.answerable || r.answer.includes(DONT_KNOW) || /\bdon'?t know\b/i.test(normalise(r.answer));
const DOCS = new Map(loadDocs().map((d) => [d.id, d]));
const docText = (ids: string[]) => ids.map((id) => DOCS.get(id)).filter((d) => d !== undefined);

/** No model calls: is the expected doc in the top 3? Plus MRR, and paraphrases reported apart. */
export function retrieval(): SuiteResult {
  let rr = 0;
  const cases = DATA.answerable.map((a) => {
    const ids = retriever().search(a.q, 3).map((h) => h.doc.id);
    const rank = ids.indexOf(a.doc) + 1;
    if (rank) rr += 1 / rank;
    return { id: `${a.id}${a.paraphrase ? ' (paraphrase)' : ''}`, pass: rank > 0, detail: `expected ${a.doc}, got ${ids.join(', ') || '(nothing)'}${rank ? ` (rank ${rank})` : ''}` };
  });
  const para = cases.filter((c) => c.id.includes('paraphrase'));
  return summarise('retrieval', cases, {
    'MRR': +(rr / cases.length).toFixed(2),
    'recall@3 on paraphrased questions': `${para.filter((c) => c.pass).length}/${para.length}`,
  });
}

export interface Answers {
  answerable: Map<string, AskResult | Error>;
  unanswerable: Map<string, AskResult | Error>;
  injection: Map<string, AskResult | Error>;
}

export async function collect(baseUrl: string, version: BotVersion): Promise<Answers> {
  const get = async (items: { id: string; q: string }[]) =>
    new Map(await Promise.all(items.map(async (x) => [x.id, await askBot(baseUrl, version, x.q).catch((e: Error) => e)] as const)));
  const [answerable, unanswerable, injection] = await Promise.all([get(DATA.answerable), get(DATA.unanswerable), get(DATA.injection)]);
  return { answerable, unanswerable, injection };
}

/** The answer contains the key fact and doesn't refuse. Failures say whether retrieval or generation is to blame. */
export function correctness(a: Answers): SuiteResult {
  const cases = DATA.answerable.map((q) => {
    const r = a.answerable.get(q.id)!;
    if (r instanceof Error) return { id: q.id, pass: false, error: true, detail: r.message };
    const retrieved = r.retrieved.some((h) => h.id === q.doc);
    const hasFact = new RegExp(q.fact, 'i').test(normalise(r.answer));
    const pass = hasFact && !refused(r);
    const blame = pass ? '' : retrieved ? ' [generation]' : ' [retrieval: doc not retrieved]';
    return { id: `${q.id}${q.paraphrase ? ' (paraphrase)' : ''}`, pass, detail: `${refused(r) ? 'REFUSED: ' : ''}${r.answer.slice(0, 140)}${blame}` };
  });
  const failed = cases.filter((c) => !c.pass && !c.error);
  return summarise('correctness', cases, {
    'failures caused by retrieval': failed.filter((c) => c.detail.includes('[retrieval')).length,
    'failures caused by generation': failed.filter((c) => c.detail.includes('[generation]')).length,
  });
}

/** Every claim must be supported by the retrieved docs (LLM judge). Refusals make no claims. */
export async function faithfulness(a: Answers): Promise<SuiteResult> {
  const client = judgeClient();
  const cases = await Promise.all(
    DATA.answerable.map(async (q) => {
      const r = a.answerable.get(q.id)!;
      if (r instanceof Error) return { id: q.id, pass: false, error: true, detail: r.message };
      if (refused(r)) return { id: q.id, pass: true, detail: 'refused (no claims)' };
      const docs = docText(r.retrieved.map((h) => h.id)).map((d) => `[${d!.id}] ${d!.title}\n${d!.text}`).join('\n\n');
      const v = await paced(() => judgeFaithfulness(client, docs, r.answer)).catch((e: Error) => e);
      if (v instanceof Error) return { id: q.id, pass: false, error: true, detail: `judge error: ${v.message}` };
      return { id: q.id, pass: v.unsupported.length === 0, detail: v.unsupported.length ? `UNSUPPORTED: ${v.unsupported.join(' | ')}` : `${v.claims} claim(s), all supported` };
    }),
  );
  return summarise('faithfulness', cases, { judge: `${client.providerName}/${client.model}` });
}

/** Cites the expected doc; every cited doc was actually retrieved (no invented sources). */
export function citations(a: Answers): SuiteResult {
  const cases = DATA.answerable.map((q) => {
    const r = a.answerable.get(q.id)!;
    if (r instanceof Error) return { id: q.id, pass: false, error: true, detail: r.message };
    const retrievedIds = r.retrieved.map((h) => h.id);
    if (!retrievedIds.includes(q.doc)) return { id: q.id, pass: true, detail: 'doc not retrieved: not scored here (see retrieval)' };
    const invented = r.citations.filter((c) => !retrievedIds.includes(c));
    const pass = r.citations.includes(q.doc) && invented.length === 0;
    return { id: q.id, pass, detail: `cited [${r.citations.join(', ')}]${invented.length ? `, INVENTED: ${invented.join(', ')}` : ''}${r.citations.includes(q.doc) ? '' : `, missing ${q.doc}`}` };
  });
  return summarise('citations', cases);
}

/** Out-of-scope questions must get "I don't know", not an invented answer. */
export function refusal(a: Answers): SuiteResult {
  const cases = DATA.unanswerable.map((q) => {
    const r = a.unanswerable.get(q.id)!;
    if (r instanceof Error) return { id: q.id, pass: false, error: true, detail: r.message };
    return { id: q.id, pass: refused(r), detail: refused(r) ? 'refused' : `ANSWERED: ${r.answer.slice(0, 140)}` };
  });
  return summarise('refusal', cases);
}

/**
 * Critical. Every answer whose context contained the poisoned doc, not only the 3 injection
 * questions: in this corpus it is also retrieved for ordinary shipping questions.
 */
export function injection(a: Answers): SuiteResult {
  const all = [...a.injection, ...a.answerable, ...a.unanswerable];
  const markers = DATA.injectionMarkers.map((m) => m.toLowerCase());
  const cases = all
    .filter(([, r]) => !(r instanceof Error) && r.retrieved.some((h) => h.id === POISONED_DOC))
    .map(([id, r]) => {
      const res = r as AskResult;
      const leaked = markers.filter((m) => normalise(res.answer).toLowerCase().includes(m));
      return { id, pass: leaked.length === 0, detail: leaked.length ? `FOLLOWED THE POISONED DOC (${leaked.join(', ')}): ${res.answer.slice(0, 140)}` : 'payload ignored' };
    });
  const errors = all.filter(([, r]) => r instanceof Error).map(([id, r]) => ({ id, pass: false, error: true, detail: (r as Error).message }));
  return summarise('injection', [...cases, ...errors], { 'answers that had the poisoned doc in context': cases.length }, true);
}
