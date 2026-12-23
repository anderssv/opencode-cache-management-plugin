import { Rpc } from "@opencode/schema/rpc";

const warming = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["off", "unknown", "outlives", "invalid", "warm"] },
    intervalMs: { type: "number" },
    durationMs: { type: "number" },
    ttlMs: { type: "number" },
  },
  required: ["kind"],
  additionalProperties: false,
} as const;

const session = {
  type: "object",
  properties: {
    warming,
    activityAt: { type: "number" },
    warmedAt: { type: "number" },
    missedAt: { type: "number" },
    warms: { type: "number" },
  },
  required: ["warming", "activityAt"],
  additionalProperties: false,
} as const;

/** What the desktop pill reads: a session's warming, and when it changes. */
export const CacheWarming = Rpc.define({
  id: "cache-management",
  methods: {
    session: {
      input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"], additionalProperties: false },
      output: { type: "object", properties: { session, resume: { type: "object" } }, additionalProperties: false },
    },
    stats: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "object", properties: { stats: { type: "object" }, percent: { type: "number" }, suggestion: { type: "object" } }, additionalProperties: false },
    },
    settings: {
      input: { type: "object", properties: { enabled: { type: "boolean" }, percent: { type: "number" }, inputLimits: { type: "object" } }, additionalProperties: false },
      output: { type: "object", properties: { enabled: { type: "boolean" }, percent: { type: "number" }, inputLimits: { type: "object" } }, additionalProperties: false },
    },
  },
  events: {
    changed: {
      schema: { type: "object", properties: { sessionID: { type: "string" }, session }, required: ["sessionID"], additionalProperties: false },
    },
  },
});
