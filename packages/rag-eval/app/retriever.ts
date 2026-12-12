/**
 * BM25 keyword retrieval over the help-centre docs. Deterministic and dependency-free, so the
 * retrieval suite runs in CI without any model calls. (Embedding retrieval would be a drop-in
 * replacement behind the same retrieve() signature.)
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const DOCS_DIR = join('packages', 'rag-eval', 'app', 'docs');

export interface Doc {
  id: string; // file name without .md
  title: string;
  text: string;
}

export interface Hit {
  doc: Doc;
  score: number;
}

const STOP = new Set(
  'a an and are as at be by can do does for from how i if in is it its my of on or our so that the their them then there this to was we what when where which who why will with you your'.split(' '),
);

export const tokenize = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/[\s-]+/)
    .filter((t) => t && !STOP.has(t))
    // light stemming so "returns"/"return", "shipping"/"ship" meet
    .map((t) => t.replace(/(ing|ies|es|s)$/, (m) => (m === 'ies' ? 'y' : '')));

export function loadDocs(dir = DOCS_DIR): Doc[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => {
      const raw = readFileSync(join(dir, f), 'utf8').trim();
      const [first, ...rest] = raw.split('\n');
      return { id: f.replace(/\.md$/, ''), title: first.replace(/^#\s*/, ''), text: rest.join('\n').trim() };
    });
}

export class Bm25 {
  private docs: Doc[];
  private tf: Map<string, number>[];
  private df = new Map<string, number>();
  private len: number[];
  private avgLen: number;

  constructor(docs: Doc[], private k1 = 1.2, private b = 0.75) {
    this.docs = docs;
    this.tf = docs.map((d) => {
      const m = new Map<string, number>();
      for (const t of tokenize(`${d.title} ${d.title} ${d.text}`)) m.set(t, (m.get(t) ?? 0) + 1); // title counts double
      for (const t of m.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
      return m;
    });
    this.len = this.tf.map((m) => [...m.values()].reduce((a, b) => a + b, 0));
    this.avgLen = this.len.reduce((a, b) => a + b, 0) / Math.max(1, this.len.length);
  }

  search(query: string, k = 3): Hit[] {
    const q = [...new Set(tokenize(query))];
    const N = this.docs.length;
    return this.docs
      .map((doc, i) => {
        let score = 0;
        for (const t of q) {
          const f = this.tf[i].get(t);
          if (!f) continue;
          const idf = Math.log(1 + (N - (this.df.get(t) ?? 0) + 0.5) / ((this.df.get(t) ?? 0) + 0.5));
          score += (idf * f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + (this.b * this.len[i]) / this.avgLen));
        }
        return { doc, score };
      })
      .filter((h) => h.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
  }
}
