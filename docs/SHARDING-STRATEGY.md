# Sharding strategy

Assign each organization explicitly. Its workspaces share the assigned shard. Keep a stable UUID per shard and reference allowlisted endpoint keys. New capacity leaves existing assignments in place. `provisioning` and `retired` reject traffic. A `draining` shard serves its existing assignments during moves.

To add a shard, prepare the independent primary and tenant roles, reserve a UUID in the control directory, apply tenant migrations, distribute the approved endpoint configuration and validate readiness. Activate it before creating assignments. Route resolution reads the current assignment every time. Pool reuse does not cache tenant mappings.

## Move one organization

1. Prepare the destination at the required schema version. Inventory tenant tables, jobs, current routing version and the recovery checkpoint. Keep the destination route disabled.
2. Stop new work and drain in-flight reads and jobs that require an orderly cutover. Pause the directory assignment by comparing the known version and incrementing it. Require exactly one updated row.
3. Disable the source's `tenant.organization_routes` row and commit. The update takes a lock that waits for in-flight router writes. Quiesce privileged writers separately. Treat the committed disable as the source write fence.
4. Copy the fenced data with a reviewed operator job. Preserve IDs, process parents before children, and verify counts, checksums, constraints and isolation. While the directory is paused, enable the destination fence at the next directory version.
5. Atomically change the paused directory assignment to the target shard and active status. Compare the paused version and old shard, then increment the version. Verify consistent reads and a controlled write before resuming jobs. Retain the fenced source for recovery.

To abort while the directory is paused, prepare the source at the next version and resume its assignment. After target writes may have landed, use a reverse move with a new fence, copy, verification and version. F02 provides the routing and fence primitives. Operators own copy orchestration, cutover and reconciliation.
