"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.identityInvitationCreatedSchemaV1 = exports.invitationChannelV1 = exports.invitationRoleV1 = exports.invitationMemberTypeV1 = void 0;
const zod_1 = require("zod");
/**
 * Org invitations v2 (FFRNT-305). Emitted when an org owner/admin creates an
 * invitation. Carries enough for a notification worker to dispatch the invite
 * over the right CHANNEL (email + WhatsApp) without calling back to the security
 * service, and for authorization consumers to pre-stage the member's intended
 * role + memberType.
 *
 * Ids are the storage-native uuids (consistent with the other identity.* events,
 * e.g. identity.membership.added); the wire/API carries the prefixed TypeIDs.
 */
exports.invitationMemberTypeV1 = zod_1.z.enum(['employee', 'customer']);
exports.invitationRoleV1 = zod_1.z.enum(['admin', 'member', 'viewer']);
exports.invitationChannelV1 = zod_1.z.enum(['email', 'whatsapp']);
/** E.164 — '+' then 1–15 digits, first non-zero. Mirrors the OpenAPI pattern. */
const e164 = /^\+[1-9]\d{1,14}$/;
exports.identityInvitationCreatedSchemaV1 = zod_1.z
    .object({
    organizationId: zod_1.z.string().uuid(),
    invitationId: zod_1.z.string().uuid(),
    invitedByUserId: zod_1.z.string().uuid(),
    role: exports.invitationRoleV1,
    memberType: exports.invitationMemberTypeV1,
    channel: exports.invitationChannelV1,
    /** Present when the invitee is an EXISTING account-holder. */
    inviteeUserId: zod_1.z.string().uuid().optional(),
    /** Delivery/identity contact — required to match `channel`. */
    email: zod_1.z.string().email().optional(),
    phone: zod_1.z.string().regex(e164).optional(),
    expiresAt: zod_1.z.string().datetime(),
})
    .refine((v) => (v.channel === 'email' ? !!v.email : true), {
    message: 'email is required when channel is "email"',
    path: ['email'],
})
    .refine((v) => (v.channel === 'whatsapp' ? !!v.phone : true), {
    message: 'phone (E.164) is required when channel is "whatsapp"',
    path: ['phone'],
});
