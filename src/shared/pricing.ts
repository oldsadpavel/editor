/** $ per million tokens: input, output, cache read (API list prices; cache write is 1.25× input for 5 min, 2× for 1 h). */
export function priceOf(model?: string): [number, number, number] {
  const m = (model ?? '').toLowerCase();
  if (!m || /opus-5-5|^opus$|^default$/.test(m)) return [4, 20, 0.2];
  if (/fable-5-2|mythos-5-2|^fable$/.test(m)) return [8, 40, 0.2];
  if (/fable|mythos/.test(m)) return [10, 50, 1];
  if (/opus-(5|4-[5-9])/.test(m)) return [5, 25, 0.5];
  if (/opus/.test(m)) return [15, 75, 1.5];
  if (/sonnet-5-5|^sonnet$/.test(m)) return [2, 10, 0.1];
  if (/sonnet-5/.test(m)) return [2, 10, 0.2];
  if (/haiku-5-5|^haiku$/.test(m)) return [0.1, 0.5, 0.01];
  if (/haiku/.test(m)) return [1, 5, 0.1];
  return [3, 15, 0.3];
}

/** Claude Code keeps the prompt cache for 1 hour from the last request that read it. */
export const CACHE_TTL_MS = 60 * 60_000;

/** What re-reading the chat history costs: from a warm cache, and written anew (1-hour cache) after it expired. */
export function historyCost(contextTokens: number, model?: string) {
  const [i, , r] = priceOf(model);
  return { warm: (contextTokens * r) / 1e6, cold: (contextTokens * i * 2) / 1e6 };
}

export const fmtUsd = (x: number) => (x < 0.01 ? '<$0.01' : `$${x < 10 ? x.toFixed(2) : x.toFixed(0)}`);
