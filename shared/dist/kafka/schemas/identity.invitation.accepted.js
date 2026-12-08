"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.identityInvitationAcceptedSchemaV1 = void 0;
const zod_1 = require("zod");
const identity_invitation_created_1 = require("./identity.invitation.created");
/**
 * Org invitations v2 (FFRNT-305). Emitted when an invitation is accepted and the
 * membership is bound — whether the invitee was an existing account-holder or an
 * external identity that signed up and auto-bound via the bindToken. Carries the
 * `memberType` so authorization/billing consumers record how the new member
 * relates to the org (employee|customer), orthogonal to the access role.
 *
 * Ids are the storage-native uuids (consistent with the other identity.* events).
 */
exports.identityInvitationAcceptedSchemaV1 = zod_1.z.object({
    organizationId: zod_1.z.string().uuid(),
    invitationId: zod_1.z.string().uuid(),
    userId: zod_1.z.string().uuid(),
    role: identity_invitation_created_1.invitationRoleV1,
    memberType: identity_invitation_created_1.invitationMemberTypeV1,
});
