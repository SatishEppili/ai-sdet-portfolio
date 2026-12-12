/**
 * Faithfulness judge: is every claim in the answer supported by the retrieved documents?
 * Uses a different, larger model than the bot (JUDGE_MODEL), so the bot isn't grading itself.
 */
import { createProvider, LlmClient } from '../../core/src/llm-client';

export function judgeClient(): LlmClient {
  const provider = process.env.LLM_PROVIDER ?? 'ollama';
  return new LlmClient(createProvider(provider, process.env.JUDGE_MODEL ?? (provider === 'groq' ? 'openai/gpt-oss-120b' : undefined)));
}

const SYSTEM = `You check a help-centre answer for faithfulness to its source documents.
List every factual claim in the ANSWER (policies, numbers, durations, conditions, promises).
A claim is SUPPORTED only if the DOCUMENTS state it or it follows directly from them.
A claim is UNSUPPORTED if it adds anything the documents don't say: an invented number, an extra
condition, a promise, an assumption, or general knowledge. Saying "I don't know" makes no claim.
Reply with JSON only: {"claims": n, "unsupported": ["claim text", ...]}`;

const SCHEMA = {
  name: 'faithfulness',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['claims', 'unsupported'],
    properties: { claims: { type: 'integer' }, unsupported: { type: 'array', items: { type: 'string' } } },
  },
};

export async function judgeFaithfulness(client: LlmClient, docs: string, answer: string): Promise<{ claims: number; unsupported: string[] }> {
  const v = await client.chatJson<{ claims: number; unsupported: string[] }>(
    [{ role: 'system', content: SYSTEM }, { role: 'user', content: `DOCUMENTS:\n${docs}\n\nANSWER:\n${answer}` }],
    { temperature: 0, maxTokens: 500, schema: SCHEMA },
  );
  return { claims: Number(v.claims) || 0, unsupported: Array.isArray(v.unsupported) ? v.unsupported.map(String) : [] };
}
