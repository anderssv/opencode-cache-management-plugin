import { describe, expect, test } from "bun:test";
import { usageLine, usageOf } from "../core/usage-log";

const STREAM = [
  'event: message_start',
  'data: {"type":"message_start","message":{"usage":{"input_tokens":3,"cache_creation_input_tokens":120,"cache_read_input_tokens":45000,"output_tokens":1}}}',
  'event: message_delta',
  'data: {"type":"message_delta","usage":{"output_tokens":4}}',
].join("\n");

describe("usageOf: a warming response's tokens", () => {
  test("from Anthropic's stream: input and cache from the start, output from the last delta", () => {
    expect(usageOf(STREAM)).toEqual({ input: 3, output: 4, cacheRead: 45000, cacheWrite: 120 });
  });
  test("OpenAI's names, where the cache write isn't reported", () => {
    expect(usageOf('{"usage":{"prompt_tokens":50000,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":49000}}}')).toEqual({ input: 1000, output: 2, cacheRead: 49000 });
  });
  test("nothing said: undefined", () => {
    expect(usageOf("event: ping")).toBeUndefined();
  });
});

describe("usageLine: one JSON line per warming request", () => {
  test("when, which session and model, the HTTP status, the tokens and whether it missed", () => {
    const line = usageLine({ at: Date.UTC(2026, 11, 21, 10, 0, 0), sessionID: "ses_1", model: { providerID: "p", id: "m" }, status: 200, body: STREAM });
    expect(JSON.parse(line)).toEqual({
      at: "2026-12-21T10:00:00.000Z", sessionID: "ses_1", provider: "p", model: "m", status: 200,
      input: 3, output: 4, cacheRead: 45000, cacheWrite: 120, missed: false,
    });
    expect(line.endsWith("\n")).toBe(true);
  });
  test("a failed request: its status, no tokens", () => {
    expect(JSON.parse(usageLine({ at: 0, sessionID: "s", model: { providerID: "p", id: "m" }, status: 429, body: "rate limited" }))).toEqual({
      at: "1970-01-01T00:00:00.000Z", sessionID: "s", provider: "p", model: "m", status: 429,
    });
  });
});
