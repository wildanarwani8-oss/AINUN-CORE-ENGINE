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

Provider activation, persistent approval storage, and production identity verification are not included in this MVP checkpoint.
