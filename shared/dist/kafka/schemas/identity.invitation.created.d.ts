import { z } from 'zod';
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
export declare const invitationMemberTypeV1: z.ZodEnum<["employee", "customer"]>;
export declare const invitationRoleV1: z.ZodEnum<["admin", "member", "viewer"]>;
export declare const invitationChannelV1: z.ZodEnum<["email", "whatsapp"]>;
export declare const identityInvitationCreatedSchemaV1: z.ZodEffects<z.ZodEffects<z.ZodObject<{
    organizationId: z.ZodString;
    invitationId: z.ZodString;
    invitedByUserId: z.ZodString;
    role: z.ZodEnum<["admin", "member", "viewer"]>;
    memberType: z.ZodEnum<["employee", "customer"]>;
    channel: z.ZodEnum<["email", "whatsapp"]>;
    /** Present when the invitee is an EXISTING account-holder. */
    inviteeUserId: z.ZodOptional<z.ZodString>;
    /** Delivery/identity contact — required to match `channel`. */
    email: z.ZodOptional<z.ZodString>;
    phone: z.ZodOptional<z.ZodString>;
    expiresAt: z.ZodString;
}, "strip", z.ZodTypeAny, {
    organizationId: string;
    role: "admin" | "member" | "viewer";
    invitationId: string;
    invitedByUserId: string;
    memberType: "employee" | "customer";
    channel: "email" | "whatsapp";
    expiresAt: string;
    inviteeUserId?: string | undefined;
    email?: string | undefined;
    phone?: string | undefined;
}, {
    organizationId: string;
    role: "admin" | "member" | "viewer";
    invitationId: string;
    invitedByUserId: string;
    memberType: "employee" | "customer";
    channel: "email" | "whatsapp";
    expiresAt: string;
    inviteeUserId?: string | undefined;
    email?: string | undefined;
    phone?: string | undefined;
}>, {
    organizationId: string;
    role: "admin" | "member" | "viewer";
    invitationId: string;
    invitedByUserId: string;
    memberType: "employee" | "customer";
    channel: "email" | "whatsapp";
    expiresAt: string;
    inviteeUserId?: string | undefined;
    email?: string | undefined;
    phone?: string | undefined;
}, {
    organizationId: string;
    role: "admin" | "member" | "viewer";
    invitationId: string;
    invitedByUserId: string;
    memberType: "employee" | "customer";
    channel: "email" | "whatsapp";
    expiresAt: string;
    inviteeUserId?: string | undefined;
    email?: string | undefined;
    phone?: string | undefined;
}>, {
    organizationId: string;
    role: "admin" | "member" | "viewer";
    invitationId: string;
    invitedByUserId: string;
    memberType: "employee" | "customer";
    channel: "email" | "whatsapp";
    expiresAt: string;
    inviteeUserId?: string | undefined;
    email?: string | undefined;
    phone?: string | undefined;
}, {
    organizationId: string;
    role: "admin" | "member" | "viewer";
    invitationId: string;
    invitedByUserId: string;
    memberType: "employee" | "customer";
    channel: "email" | "whatsapp";
    expiresAt: string;
    inviteeUserId?: string | undefined;
    email?: string | undefined;
    phone?: string | undefined;
}>;
export type IdentityInvitationCreatedPayloadV1 = z.infer<typeof identityInvitationCreatedSchemaV1>;
