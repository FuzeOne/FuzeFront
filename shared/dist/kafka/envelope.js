"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.V2_ONLY_KEYS = exports.EnvelopeV1Schema = exports.EnvelopeV2Schema = exports.AGGREGATE_TYPE_PATTERN = exports.TOPIC_PATTERN = exports.EVENT_ID_PATTERN = exports.EVENT_ID_PREFIX = exports.TYPEID_PATTERN = void 0;
exports.parseEnvelope = parseEnvelope;
exports.envelopePartitionKey = envelopePartitionKey;
// Event envelope v2 — the contract (data-consistency standard §3).
//
// ADDITIVE: v1 `FuzeEvent<T>` (types.ts) is untouched and existing producers keep
// emitting it. v2 is what producers move to in Wave C; `parseEnvelope()` reads
// either so consumers can migrate first. The language-neutral twin of this file
// is contracts/events/envelope.v2.schema.json; tests assert the two agree on
// packages/conformance-vectors/events/envelopes.*.json.
const zod_1 = require("zod");
/**
 * TypeID wire form: `<prefix>_<26-char base32 suffix>`. The first suffix char is
 * `[0-7]` (128 bits packed into 130). Mirrors packages/identity/src/codec.ts —
 * kept as a local regex so `@fuzefront/shared` does not depend on the identity
 * package. Ids are opaque past the prefix.
 */
exports.TYPEID_PATTERN = '^[a-z][a-z_]{1,62}_[0-7][0-9a-hjkmnp-tv-z]{25}$';
const TYPEID_RE = new RegExp(exports.TYPEID_PATTERN);
/** Prefix registered for envelope event ids (packages/identity registry: `event: 'evt'`). */
exports.EVENT_ID_PREFIX = 'evt';
exports.EVENT_ID_PATTERN = '^evt_[0-7][0-9a-hjkmnp-tv-z]{25}$';
/** `<domain>.<name>[.<name>…]`, lowercase, e.g. `identity.org.created`. */
exports.TOPIC_PATTERN = '^[a-z][a-z0-9_-]*(\\.[a-z][a-z0-9_-]*)+$';
/** Entity type segment, e.g. `organization`, `selectionList`. */
exports.AGGREGATE_TYPE_PATTERN = '^[a-zA-Z][a-zA-Z0-9_]{0,62}$';
const typeId = zod_1.z.string().regex(TYPEID_RE, 'must be a TypeID (<prefix>_<26 base32 chars>)');
exports.EnvelopeV2Schema = zod_1.z
    .object({
    /** TypeID `evt_…`, minted at enqueue. The consumer dedupe key (§4). */
    eventId: zod_1.z.string().regex(new RegExp(exports.EVENT_ID_PATTERN), 'must be an evt_ TypeID'),
    topic: zod_1.z.string().regex(new RegExp(exports.TOPIC_PATTERN)),
    /** Version of the topic's payload contract. Positive integer. */
    schemaVersion: zod_1.z.number().int().positive(),
    /** Entity type the event is about. */
    aggregateType: zod_1.z.string().regex(new RegExp(exports.AGGREGATE_TYPE_PATTERN)),
    /** Typed id of that entity. THE PARTITION KEY: one entity's events are ordered. */
    aggregateId: typeId,
    /** Monotonic per aggregate; bumped by the owner in the same tx as the change. The ordering guard (§4). */
    aggregateVersion: zod_1.z.number().int().positive(),
    /** Owning service name. */
    producer: zod_1.z.string().min(1).max(128),
    /** ISO-8601 / RFC 3339 timestamp with offset. */
    occurredAt: zod_1.z.string().datetime({ offset: true }),
    correlationId: zod_1.z.string().min(1).max(128),
    /** `eventId` of the event that caused this one, if any. */
    causationId: zod_1.z.string().regex(new RegExp(exports.EVENT_ID_PATTERN)).optional(),
    payload: zod_1.z.unknown().refine((v) => v !== undefined, 'payload is required'),
})
    .strict();
/** v1 shape, as emitted today by FuzeEvent<T> producers. */
exports.EnvelopeV1Schema = zod_1.z
    .object({
    version: zod_1.z.string().min(1),
    topic: zod_1.z.string().regex(new RegExp(exports.TOPIC_PATTERN)),
    correlationId: zod_1.z.string().min(1),
    occurredAt: zod_1.z.string().datetime({ offset: true }),
    payload: zod_1.z.unknown().refine((v) => v !== undefined, 'payload is required'),
})
    .strict();
/** Keys that exist only in v2; any of them present routes the input to the v2 parser. */
exports.V2_ONLY_KEYS = [
    'eventId',
    'schemaVersion',
    'aggregateType',
    'aggregateId',
    'aggregateVersion',
    'producer',
    'causationId',
];
/**
 * Accepts a v1 or v2 envelope (already JSON-parsed) and returns the normalized
 * shape, or the Zod error. Never throws on bad input.
 */
function parseEnvelope(input) {
    const isV2 = typeof input === 'object' &&
        input !== null &&
        exports.V2_ONLY_KEYS.some((k) => Object.prototype.hasOwnProperty.call(input, k));
    if (isV2) {
        const r = exports.EnvelopeV2Schema.safeParse(input);
        // Casts (not narrowing) so this compiles under the non-strict consumer
        // builds (tests/kafka/nonstrict-consumers.test.ts), where boolean-literal
        // discriminated unions do not narrow.
        if (!r.success)
            return { success: false, error: r.error };
        const e = r.data;
        return {
            success: true,
            envelope: {
                envelopeVersion: 2,
                topic: e.topic,
                schemaVersion: String(e.schemaVersion),
                correlationId: e.correlationId,
                occurredAt: e.occurredAt,
                payload: e.payload,
                eventId: e.eventId,
                aggregateType: e.aggregateType,
                aggregateId: e.aggregateId,
                aggregateVersion: e.aggregateVersion,
                producer: e.producer,
                causationId: e.causationId,
            },
        };
    }
    const r = exports.EnvelopeV1Schema.safeParse(input);
    if (!r.success)
        return { success: false, error: r.error };
    const e = r.data;
    return {
        success: true,
        envelope: {
            envelopeVersion: 1,
            topic: e.topic,
            schemaVersion: e.version,
            correlationId: e.correlationId,
            occurredAt: e.occurredAt,
            payload: e.payload,
        },
    };
}
/** Kafka message key for a v2 envelope. v1 has no aggregate: the caller keeps its existing key. */
function envelopePartitionKey(envelope) {
    return envelope.aggregateId;
}
