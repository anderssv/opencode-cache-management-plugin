import { missedCache } from "./warming";

export interface Usage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite?: number;
}

const all = (body: string, field: string) => [...body.matchAll(new RegExp(`"${field}"\\s*:\\s*(\\d+)`, "g"))].map((m) => Number(m[1]));
const first = (body: string, field: string) => all(body, field)[0];
const last = (body: string, field: string) => all(body, field).at(-1);

/** A warming response's tokens: Anthropic's usage (a stream or a body), else OpenAI's; undefined when it says none. */
export function usageOf(body: string): Usage | undefined {
  const read = first(body, "cache_read_input_tokens");
  const write = first(body, "cache_creation_input_tokens");
  const input = first(body, "input_tokens");
  if (read !== undefined || write !== undefined || input !== undefined) {
    return { input: input ?? 0, output: last(body, "output_tokens") ?? 0, cacheRead: read ?? 0, cacheWrite: write ?? 0 };
  }
  const prompt = first(body, "prompt_tokens");
  if (prompt === undefined) return undefined;
  const cached = first(body, "cached_tokens") ?? 0;
  return { input: prompt - cached, output: last(body, "completion_tokens") ?? 0, cacheRead: cached };
}

/** One line of the warming log, for analysing warming's cost and misses over time. */
export function usageLine(request: {
  readonly at: number;
  readonly sessionID: string;
  readonly model: { readonly providerID: string; readonly id: string };
  readonly status: number;
  readonly body: string;
}): string {
  const usage = request.status < 400 ? usageOf(request.body) : undefined;
  return (
    JSON.stringify({
      at: new Date(request.at).toISOString(),
      sessionID: request.sessionID,
      provider: request.model.providerID,
      model: request.model.id,
      status: request.status,
      ...(usage ? { ...usage, missed: missedCache({ read: usage.cacheRead, write: usage.cacheWrite ?? 0 }) } : {}),
    }) + "\n"
  );
}
