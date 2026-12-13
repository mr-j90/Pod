# [spec] Let project identities resolve a cross-project dependency

Closes POC criterion 5. Let one project ask for work using its authenticated inbox and let the named project confirm and resolve the dependency under its own identity.

## Current state

Project principals can send, receive and acknowledge persisted messages through HTTP and MCP. The trusted operator CLI can create and resolve dependencies, and SQLite stores both message and dependency state. Project principals have no gateway operation for creating or resolving a dependency. `src/gateway.ts:50–58,63–80,93–96`, `src/cli.ts:46,105–118`, `src/store.ts:129–139,163–176,255–261`, `src/gateway.test.ts:53–61`.

## Scope

Expose scoped dependency creation and resolution through the gateway, using the existing store. Derive the requesting project from its token. Require both manifests' cross-project opt-in. Allow the named provider project to resolve the dependency under its own token. Return the dependency ID on creation so the two principals can refer to it in the existing message subject or body.

## Acceptance criteria

- Project A creates a dependency on project B and sends B a durable message containing the resulting ID. B reads and acknowledges that message, replies, and resolves the dependency. A receives the reply and the persisted dependency state is `resolved`.
- A third project cannot resolve the dependency. A dependency between projects without mutual opt-in is rejected.
- An automated gateway integration test drives the scenario with two scoped project tokens and a temporary SQLite file, restarts the gateway before B reads the first message, and verifies the persisted reply and resolution. The test checks the denied cases with separate tokens and fixtures.

## Dependencies and order

Suggested order 4. No prerequisite issues. Seed project principals and registered manifests locally. The protected dependency actions extend the same authorization boundary verified by criterion 7.
