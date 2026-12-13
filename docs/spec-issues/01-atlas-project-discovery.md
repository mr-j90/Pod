# [spec] Let Atlas discover newly provisioned projects

Closes POC criterion 1. Give the authorized Atlas identity an inventory of enrolled Pod projects that updates as projects provision.

## Current state

`pod projects list` reads the Pod registry. `pod orca projects` lists Orca projects independently. Atlas can call `pod_list_projects`, which returns the intersection of Pod projects and the project IDs explicitly listed in Atlas's gateway configuration. The gateway test uses a list containing only `alpha` even though `beta` also exists. `src/cli.ts:59,99`, `src/gateway.ts:15–24,50–52,83–91`, `src/gateway.test.ts:13–23,32–49`.

## Scope

Add an explicit, owner-configured Atlas grant to discover enrolled projects through the existing project list. Use the registry's completed provisioning record and manifest relationship to Atlas as the enrollment signal. Include each enrolled project's persistent Orca bot identity and state in the Atlas inventory. Retain an enrolled project when paused. Keep the existing explicit scopes as the default for current principals. Project principals continue to see only their own project. The same discovery path should work over HTTP and MCP.

## Acceptance criteria

- An Atlas client authorized for discovery lists the first enrolled project, then automatically sees a second when it provisions with no gateway restart or per-project config edit. Both summaries identify the correct persistent bot and its state.
- The inventory excludes drafts that have never provisioned. Existing narrow Atlas scopes and project scopes still apply.
- An integration test starts the gateway against a temporary store, enrolls two fixtures in sequence and calls `pod_list_projects` as Atlas before and after the second enrollment. The same test verifies that a project principal cannot see its neighbor and a narrowly scoped Atlas principal remains restricted.

## Dependencies and order

Suggested order 2. Registry fixtures suffice for the local test. Issue #5 supplies persisted bot identities and the two deployments used in the live portfolio check. Atlas briefing in #8 consumes this inventory.
