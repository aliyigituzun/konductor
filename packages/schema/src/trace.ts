import { z } from "zod";

/**
 * Trace context in the OpenTelemetry style, shared with the fleet orchestrator: a
 * trace is one session (or one fleet task), a span is one event or message in it.
 * Both products write the same ids so a session can be followed across machines.
 */
export const TraceIdSchema = z.string().regex(/^[0-9a-f]{32}$/, "A trace id is 32 lowercase hex characters.");
export const SpanIdSchema = z.string().regex(/^[0-9a-f]{16}$/, "A span id is 16 lowercase hex characters.");

export const TraceContextSchema = z.object({
  trace_id: TraceIdSchema,
  span_id: SpanIdSchema,
  /** The run's span for events inside a run; null at the top of a trace. */
  parent_span_id: SpanIdSchema.nullable().default(null),
});
export type TraceContext = z.infer<typeof TraceContextSchema>;
