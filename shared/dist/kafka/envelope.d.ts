import { z } from 'zod';
/**
 * TypeID wire form: `<prefix>_<26-char base32 suffix>`. The first suffix char is
 * `[0-7]` (128 bits packed into 130). Mirrors packages/identity/src/codec.ts —
 * kept as a local regex so `@fuzefront/shared` does not depend on the identity
 * package. Ids are opaque past the prefix.
 */
export declare const TYPEID_PATTERN = "^[a-z][a-z_]{1,62}_[0-7][0-9a-hjkmnp-tv-z]{25}$";
/** Prefix registered for envelope event ids (packages/identity registry: `event: 'evt'`). */
export declare const EVENT_ID_PREFIX = "evt";
export declare const EVENT_ID_PATTERN = "^evt_[0-7][0-9a-hjkmnp-tv-z]{25}$";
/** `<domain>.<name>[.<name>…]`, lowercase, e.g. `identity.org.created`. */
export declare const TOPIC_PATTERN = "^[a-z][a-z0-9_-]*(\\.[a-z][a-z0-9_-]*)+$";
/** Entity type segment, e.g. `organization`, `selectionList`. */
export declare const AGGREGATE_TYPE_PATTERN = "^[a-zA-Z][a-zA-Z0-9_]{0,62}$";
export declare const EnvelopeV2Schema: z.ZodObject<{
    /** TypeID `evt_…`, minted at enqueue. The consumer dedupe key (§4). */
    eventId: z.ZodString;
    topic: z.ZodString;
    /** Version of the topic's payload contract. Positive integer. */
    schemaVersion: z.ZodNumber;
    /** Entity type the event is about. */
    aggregateType: z.ZodString;
    /** Typed id of that entity. THE PARTITION KEY: one entity's events are ordered. */
    aggregateId: z.ZodString;
    /** Monotonic per aggregate; bumped by the owner in the same tx as the change. The ordering guard (§4). */
    aggregateVersion: z.ZodNumber;
    /** Owning service name. */
    producer: z.ZodString;
    /** ISO-8601 / RFC 3339 timestamp with offset. */
    occurredAt: z.ZodString;
    correlationId: z.ZodString;
    /** `eventId` of the event that caused this one, if any. */
    causationId: z.ZodOptional<z.ZodString>;
    payload: z.ZodEffects<z.ZodUnknown, {} | null, unknown>;
}, "strict", z.ZodTypeAny, {
    eventId: string;
    topic: string;
    schemaVersion: number;
    aggregateType: string;
    aggregateId: string;
    aggregateVersion: number;
    producer: string;
    occurredAt: string;
    correlationId: string;
    payload: {} | null;
    causationId?: string | undefined;
}, {
    eventId: string;
    topic: string;
    schemaVersion: number;
    aggregateType: string;
    aggregateId: string;
    aggregateVersion: number;
    producer: string;
    occurredAt: string;
    correlationId: string;
    causationId?: string | undefined;
    payload?: unknown;
}>;
export type EnvelopeV2<T = unknown> = Omit<z.infer<typeof EnvelopeV2Schema>, 'payload'> & {
    payload: T;
};
/** v1 shape, as emitted today by FuzeEvent<T> producers. */
export declare const EnvelopeV1Schema: z.ZodObject<{
    version: z.ZodString;
    topic: z.ZodString;
    correlationId: z.ZodString;
    occurredAt: z.ZodString;
    payload: z.ZodEffects<z.ZodUnknown, {} | null, unknown>;
}, "strict", z.ZodTypeAny, {
    topic: string;
    occurredAt: string;
    correlationId: string;
    payload: {} | null;
    version: string;
}, {
    topic: string;
    occurredAt: string;
    correlationId: string;
    version: string;
    payload?: unknown;
}>;
/** Keys that exist only in v2; any of them present routes the input to the v2 parser. */
export declare const V2_ONLY_KEYS: readonly ["eventId", "schemaVersion", "aggregateType", "aggregateId", "aggregateVersion", "producer", "causationId"];
/**
 * Normalized envelope: what consumers should code against while v1 and v2
 * coexist. For v1 the aggregate/event fields are `undefined`. A deduping
 * consumer keeps consuming v1 during the migration window and dedupes it on the
 * fallback key `<topic>:<partition>:<offset>` (stored in
 * `processed_events.event_id`); v1 has no aggregate version, so the version
 * guard does not apply to it. See contracts/events/tables.md.
 * `schemaVersion` is the v1 `version` string verbatim, or `String(n)` for v2.
 */
export interface NormalizedEnvelope<T = unknown> {
    envelopeVersion: 1 | 2;
    topic: string;
    schemaVersion: string;
    correlationId: string;
    occurredAt: string;
    payload: T;
    eventId?: string;
    aggregateType?: string;
    aggregateId?: string;
    aggregateVersion?: number;
    producer?: string;
    causationId?: string;
}
export type ParseEnvelopeResult<T = unknown> = {
    success: true;
    envelope: NormalizedEnvelope<T>;
} | {
    success: false;
    error: z.ZodError;
};
/**
 * Accepts a v1 or v2 envelope (already JSON-parsed) and returns the normalized
 * shape, or the Zod error. Never throws on bad input.
 */
export declare function parseEnvelope<T = unknown>(input: unknown): ParseEnvelopeResult<T>;
/** Kafka message key for a v2 envelope. v1 has no aggregate: the caller keeps its existing key. */
export declare function envelopePartitionKey(envelope: Pick<EnvelopeV2, 'aggregateId'>): string;
