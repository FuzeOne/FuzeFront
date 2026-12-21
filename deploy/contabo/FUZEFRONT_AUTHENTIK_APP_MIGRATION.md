# FuzeFront Authentik nested Application migration

The FuzeFront root chart renders the `fuzefront-authentik` Application. That
child renders the existing Authentik resources with Helm release name
`fuzefront`, and owns the dedicated `a2a-authentik-clients` SealedSecret. The
shared `fuzefront-secrets` Secret remains with `fuzefront-sealed` because other
FuzeFront workloads use it. OIDC consumer workloads and the general FuzeFront
Ingress remain with the root Application.

Do not combine these stages. The root and child both use annotation tracking;
sync waves alone do not transfer ownership safely.

## Staged production migration

1. **Freeze the root first.** Merge the first stage, which changes only the
   `fuzefront` Application policy. Confirm automated sync/self-heal/prune are
   absent and the root has no active operation before merging any chart change.

2. **Add the manual child.** Merge the second stage. The root chart now renders
   `fuzefront-authentik` with automated sync disabled, and the sealed-secret
   parent excludes only `a2a-authentik-clients.yaml` (its prune policy remains
   false). Sync `fuzefront` once without pruning so it creates the child. Confirm
   the child has not synced workloads and the moved Authentik-specific Ingresses
   still exist and remain tracked by the root.

3. **Remove root desired ownership, then adopt with the child.** Merge the
   third stage. Sync `fuzefront` with pruning disabled, then confirm its
   Authentik resources still exist. Sync `fuzefront-authentik` with pruning
   disabled. Verify every Authentik resource has the same Kubernetes UID as
   before, all pods keep their pod UIDs and remain Ready, the Service endpoints
   and all three Ingresses are unchanged, and the child is the only Application
   tracking those resources. Confirm the dedicated A2A SealedSecret also keeps
   its UID and has moved from `fuzefront-sealed` to the child. The sealed
   controller continues to own the generated Secret.

4. **Restore automation.** Merge the fourth stage, enabling automated
   sync/self-heal/prune on the child and restoring the same policy on the root.
   Verify both Applications are Synced/Healthy and no Authentik resources remain
   in the root's resource tree.

## Rollback

Before the child has synced any workload, restore Authentik rendering in the
root, restore the A2A secret to `fuzefront-sealed`, sync the root without
pruning, and verify all existing UIDs before removing the empty child.

After adoption, first make the child manual and keep the root manual. Update the
desired tree so the child renders no Authentik workloads and no A2A SealedSecret,
while the root renders Authentik and `fuzefront-sealed` includes the A2A secret
again. Sync the root without pruning so it adopts the existing objects, then
verify UIDs, pod readiness, Service endpoints, and Ingress routing. Only after
the child tracks none of those resources may its Application be removed and the
root's automated policy be restored. Never let both Applications automatically
reconcile the same resources during rollback.
