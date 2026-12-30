# AINUN CORE ENGINE

Independent development repository for the AINUN CORE intelligence, governance, and orchestration engine.

## Authority model

- The human Founder is the highest authority and retains final approval for critical actions.
- AINUN is the CEO agent: it coordinates work and assigns agents within delegated permissions.
- Subordinate agents operate only within their assigned scopes.
- FABER Authority retains the decision authority for Living World / World State.
- No role can grant itself additional permissions.

## Development principles

- FREE-FIRST / ZERO CAPITAL.
- Build and verify independently before any RENAISSANCE integration.
- Reference repositories remain read-only.
- Feature work happens on dedicated branches; do not develop directly on `main`.

## Initial baseline

- Node.js 26
- TypeScript
- Next.js 16.5.1
- PostgreSQL with Drizzle ORM
- Modular monolith
- Node.js built-in test runner

## Checkpoints

- CP-03 — Agent Registry: 21 identities registered.
- CP-04 — Runtime & Integration Verification: 30 tests passed.
- CP-05 — Orchestrator Runtime: 43 tests passed.
- CP-06 — Contract & GitHub Integration: read-only GitHub REST adapter, normalized repository contracts, and safety tests. No write operation or live provider activation.

## CP-06 integration boundary

The GitHub adapter accepts an injected transport and exposes only repository metadata, branch listing, and file reads. It issues GET requests only. It does not create branches, write files, open pull requests, merge, deploy, or activate credentials.

RENAISSANCE remains a read-only reference. Its Founder-only API contracts are not treated as AINUN agent permissions: AINUN's CEO identity cannot impersonate the human Founder or grant itself Founder authority.

Provider activation, persistent approval storage, and production identity verification are not included in this MVP checkpoint.
