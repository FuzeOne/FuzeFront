import { z } from 'zod';
/**
 * Org invitations v2 (FFRNT-305). Emitted when an invitation is accepted and the
 * membership is bound — whether the invitee was an existing account-holder or an
 * external identity that signed up and auto-bound via the bindToken. Carries the
 * `memberType` so authorization/billing consumers record how the new member
 * relates to the org (employee|customer), orthogonal to the access role.
 *
 * Ids are the storage-native uuids (consistent with the other identity.* events).
 */
export declare const identityInvitationAcceptedSchemaV1: z.ZodObject<{
    organizationId: z.ZodString;
    invitationId: z.ZodString;
    userId: z.ZodString;
    role: z.ZodEnum<["admin", "member", "viewer"]>;
    memberType: z.ZodEnum<["employee", "customer"]>;
}, "strip", z.ZodTypeAny, {
    organizationId: string;
    userId: string;
    role: "admin" | "member" | "viewer";
    invitationId: string;
    memberType: "employee" | "customer";
}, {
    organizationId: string;
    userId: string;
    role: "admin" | "member" | "viewer";
    invitationId: string;
    memberType: "employee" | "customer";
}>;
export type IdentityInvitationAcceptedPayloadV1 = z.infer<typeof identityInvitationAcceptedSchemaV1>;
