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
- PostgreSQL with Drizzle ORM (available baseline; no live database provisioning)
- Modular monolith
- Node.js built-in test runner

## Checkpoints

- CP-03 — Agent Registry: 21 identities registered.
- CP-04 — Runtime & Integration Verification: 30 tests passed.
- CP-05 — Orchestrator Runtime: 43 tests passed.
- CP-06 — Contract & GitHub Integration: read-only GitHub REST adapter; 48 tests and TypeScript typecheck passed. No write operation or live provider activation.
- CP-07 — Persistent Task & Run Storage: local SQLite-backed RunStore using Node.js built-in `node:sqlite`; persistence and lifecycle tests added. No cloud database or migration activation.

## CP-06 integration boundary

The GitHub adapter accepts an injected transport and exposes only repository metadata, branch listing, and file reads. It issues GET requests only. It does not create branches, write files, open pull requests, merge, deploy, or activate credentials.

RENAISSANCE remains a read-only reference. Its Founder-only API contracts are not treated as AINUN agent permissions: AINUN's CEO identity cannot impersonate the human Founder or grant itself Founder authority.

## CP-07 persistence boundary

The SQLite RunStore creates only its own `ainun_runs` table and indexes in the caller-supplied local database file. It enforces unique run and idempotency identifiers and validates lifecycle transitions transactionally. It does not provision a cloud database, connect to RENAISSANCE data, or store Founder approvals or audit events.

## CP-37/CP-38 identity and task boundary

- CP-37 verifies mobile credentials through an injected trusted verifier and resolves an active human principal from the server-side directory. It does not issue tokens or activate a provider.
- CP-38 adds a provider-neutral application-level task API. It derives the task actor from the authenticated human principal, resolves authorization context through trusted server policy, and delegates execution to the existing capability router and orchestrator.
- The request ID is supplied by the trusted server request context so Founder approval remains bound to the exact request.
- Living Agents are eligible for runtime registration only through the explicit runtime registry. Physical characters are not AI runtimes or mobile operator identities.
- No HTTP listener, live mobile login, paid provider, deployment, or production activation is introduced by these checkpoints.

## CP-39 server composition and principal policy

- Adds an explicit dependency-injection composition root joining CP-37 mobile identity, a trusted human-principal directory, a server-owned task authorization policy, and the CP-38 authenticated task API.
- Mobile directory entries are limited to active human Founder/operator principals; AINUN CEO, Living Agents, FABER service identities, and physical characters cannot be admitted as mobile human principals.
- Task permissions and resource ownership/module/sensitivity are resolved only from exact server-configured mappings. Unknown actions/resources fail closed.
- Critical resource policy continues to require Founder authority; World State decision authority remains with FABER.
- The included static directory is an in-memory/local adapter for deterministic tests, not a production identity database. The token verifier, durable principal directory, policy configuration and task router remain injected dependencies.
- No HTTP listener, credential issuer, provider activation, live database, deployment, or paid service is introduced.

## CP-40 persistent human-principal directory

- Adds a local SQLite principal store with explicit registration, durable status changes, and restart persistence.
- Injects the mobile principal directory into the composition root instead of constructing an in-memory account list inside it.
- The SQLite mobile adapter exposes only active human Founder/operator records; Living Agents, AINUN CEO, FABER service identities, and physical characters remain excluded.
- The store does not authenticate callers, issue credentials, grant permissions, start an HTTP listener, activate providers, or deploy services.

## CP-41 principal lifecycle governance and audit

- Adds a Founder-governed lifecycle service for principal registration and status transitions; only the configured active human Founder may provision, suspend, reactivate, or revoke non-Founder principals.
- Keeps the Founder identity and Founder role immutable through the lifecycle service; Founder bootstrap remains a separate trusted provisioning responsibility.
- Records lifecycle requests, successful changes, failures, and denied operations in an append-only SQLite audit ledger with sequence numbers and a SHA-256 hash chain.
- Audit intent must be persisted before a principal mutation is attempted; if the audit sink is unavailable, the lifecycle operation fails closed without changing the principal store.
- Revocation is terminal; suspended principals may be reactivated, and active principals may be suspended or revoked.
- Defines a local guest context that is structurally separate from a remote human Principal and carries no remote credential or server role. Local guest use does not grant remote identity or task access.
- The lifecycle service is an application boundary and must be exposed only behind the trusted authenticated server boundary. It does not create a public HTTP listener, issue tokens, activate providers, deploy services, or change the main branch.

## CP-42 external AI provider and model routing boundary

- Adds a vendor-neutral model capability record and adapter contract; the adapter contract is not a provider connection and is never invoked by route planning.
- Routes only candidates that satisfy requested capabilities, FREE-FIRST cost policy, license and privacy decisions, quality/latency constraints, and independent runtime-readiness checks.
- Paid models remain blocked unless a trusted server-side policy supplies a current explicit approval reference. Unknown cost, license, privacy, or readiness states fail closed.
- A model catalogue entry is not a live connection: routing requires approved status, runtime enablement, a registered adapter, credentials, permission, a successful health check, and passing contract tests.
- Returns an ordered fallback list only from independently eligible candidates; consumers must record why they use one. There is no silent paid fallback.
- Appends a privacy-minimizing route audit event containing request/task IDs, provider/model IDs, fallback IDs and rejection reason codes; audit failure blocks route planning.
- CP-42 performs deterministic route planning only. It does not invoke providers, send prompts, configure secrets, rent GPUs, activate paid services, deploy, or modify the main branch.

## CP-43 controlled provider invocation boundary

- Adds a server-composed execution gateway that consumes fresh CP-42 route plans and rechecks invocation permission immediately before calling a registered adapter.
- Requires an append-only audit intent before every adapter call and a completion/failure audit after it; audit failure blocks invocation or suppresses returning provider output.
- Persists the invocation intent before the final trusted authorization recheck; no awaited audit/network operation occurs between a successful recheck and adapter invocation. Authorization service errors are recorded as blocked using a safe reason code.
- Fallback is opt-in, limited to CP-42 eligible candidates, and attempted only after an adapter failure. Permission denial and adapter unavailability stop execution; no fallback bypasses a failed gate.
- Audit records contain identifiers and reason codes only, never prompts, input, output, credentials, or internal exception details.
- Provider output remains untrusted data. The gateway does not interpret model output as instructions or execute it.
- Adds only injected/mock adapter execution tests. No live external provider, network integration, API key, paid provider, service activation, deployment, or main-branch change is included.



## CP-44 provider response contract and validation

- Defines a provider-neutral response envelope with normalized success, refusal, and partial-result statuses.
- Validates adapter responses as untrusted JSON data, rejects unknown envelope/metadata fields and malformed status payloads, and returns a defensive copy.
- Applies bounds for serialized response size, nesting depth, node count, and string length; validates optional model/request identifiers, latency, token usage, and quota metadata when supplied.
- Invalid responses fail closed, are recorded with a safe audit reason code, and may use only the explicitly enabled CP-42 eligible fallback path.
- Provider response content remains untrusted data. It is never interpreted as instructions or executed.
- Uses deterministic mock-only tests. No live provider, external API, paid service, deployment, or main-branch change is included.


## CP-45 provider runtime reliability and failure recovery

- Adds a bounded, trusted runtime invocation deadline (default 30 seconds; configurable from 1 ms to 120 seconds by server composition, not task input).
- Extends the provider adapter invocation contract with an `AbortSignal`; adapters are expected to cooperate with cancellation and stop their underlying work when the signal is aborted.
- On deadline expiry, aborts the invocation, records only the safe `adapter_timeout` audit reason, and returns a typed timeout failure when no explicitly eligible fallback remains.
- An eligible fallback may be attempted after timeout only when the caller explicitly selects `fallback: "eligible"`; there is no automatic retry of the same provider.
- Timeout and cancellation tests use deterministic mock adapters. No live provider, external API, paid service, deployment, or main-branch change is included.


## CP-46 provider circuit breaker and recovery

- Adds a provider-scoped circuit breaker with closed, open, and half-open states; the default threshold is three consecutive adapter failures and the default cooldown is 30 seconds.
- Opens the circuit after repeated adapter failures, timeouts, or invalid provider responses. Authorization denials and audit failures do not count as provider health failures.
- After cooldown, permits a single half-open probe; a successful validated response closes and resets the circuit, while a failed probe reopens it.
- Blocks calls to an open provider with the safe audit reason `provider_circuit_open`. It may proceed to another CP-42 eligible candidate only when the execution request explicitly enables `fallback: "eligible"`.
- Circuit state is in-memory and scoped to an injected breaker instance/process. Multi-worker production deployments require shared coordination; no durable or distributed circuit state is claimed.
- Adds deterministic state-machine and execution-boundary tests. No live provider, external API, paid service, deployment, or main-branch change is included.


## CP-47 provider admission control and concurrency governance

- Adds a process-local per-provider in-flight admission limiter with a trusted server-composition default of four concurrent adapter invocations.
- Rejects excess work with the safe audit reason `provider_concurrency_limit`; an explicitly enabled eligible fallback may proceed to another candidate.
- Releases admission leases when the underlying adapter promise settles. A gateway timeout does not free capacity while non-cooperative adapter work may still be running; this avoids exceeding the configured real in-flight bound.
- Limits are scoped to a limiter instance/process. Multi-worker deployments require shared coordination and are not claimed.
- Adds deterministic tests for concurrency caps, provider isolation, idempotent release, and timeout lease retention. No live provider, external API, paid service, deployment, or main-branch change is included.


## CP-48 provider health observability and operational diagnostics

- Adds bounded process-local provider diagnostics for started, succeeded, failed, and blocked invocation attempts, including safe reason-code counts and last-event metadata.
- Exposes a gateway read-only diagnostics snapshot combining privacy-minimizing counters with provider circuit-breaker and concurrency-limiter state.
- Diagnostics retain only provider identifiers, lifecycle counters, timestamps, event types, and safe reason codes. They do not retain prompts, request/response bodies, credentials, or exception messages.
- Counters are updated only after the corresponding audit event is persisted successfully; diagnostics do not replace the append-only audit ledger.
- Provider cardinality is bounded (default 128 providers per diagnostics instance) to avoid unbounded process memory growth.
- State is process-local and ephemeral; it is not a durable metrics backend, distributed health service, alerting system, or production dashboard.
- Adds deterministic tests for aggregation, defensive snapshots, cardinality bounds, malformed events, and gateway integration.
- No live provider, external API, paid service, deployment, or main-branch change is included.


## CP-49 provider runtime policy and adaptive routing

- Adds a trusted runtime policy that re-ranks already-approved route candidates using current process-local circuit state, concurrency utilization, and privacy-minimizing success/failure counters.
- Excludes providers whose circuits remain open before cooldown or whose concurrency capacity is saturated; a cooled-down open circuit may be considered for the breaker's single half-open probe.
- Keeps FREE-FIRST as a hard ordering rule; adaptive score penalties never promote a paid provider ahead of an eligible free provider.
- Applies the runtime policy in the execution gateway before final atomic circuit/concurrency acquisition. Those final gates remain authoritative against state changes after the snapshot.
- Runtime exclusions are recorded as safe blocked audit reasons. Authorization checks, audit-intent ordering, response validation, explicit fallback controls, and existing timeout behavior remain in force.
- Policy state and diagnostics are process-local; this is not distributed scheduling, automatic paid-provider approval, or live-provider activation.
- Adds deterministic tests for circuit/capacity exclusions, half-open cooldown eligibility, adaptive ranking, FREE-FIRST ordering, and invalid policy/snapshot rejection.
- No live provider, external API, paid service, deployment, or main-branch change is included.


## CP-50 runtime routing decision audit and explainability

- Persists a bounded explanation of the CP-49 adaptive route decision alongside the first invocation audit intent.
- The explanation records the policy version, selected provider/model, adjusted candidate scores, concurrency utilization, and safe rejection reason codes.
- Runtime decision evidence is attached to the first relevant invocation audit event, before the final trusted authorization check and before adapter invocation.
- If that audit write fails, execution fails closed and the adapter is not invoked.
- The decision record excludes prompts, user input, provider output, credentials, exception messages, and raw provider payloads.
- Candidate explanation arrays are capped at 128 entries each; the existing runtime route and atomic admission checks remain authoritative.
- Adds integration tests for deterministic route explanation, privacy boundaries, and audit-failure blocking.
- No live provider, external API, paid service, deployment, or main-branch change is included.


## CP-51 runtime routing decision fingerprint

- Adds a deterministic SHA-256 fingerprint over the canonical, bounded CP-49 route decision evidence: policy version, ranked provider/model candidates, cost class, adjusted score, latency, eligibility, utilization, and safe rejection reasons.
- Persists the fingerprint alongside the CP-50 routing decision audit record so operators can correlate identical decisions and detect evidence changes without retaining provider payloads.
- Fingerprints are checksums for audit correlation only; they are not digital signatures, proof of authorization, or a replacement for the append-only audit ledger.
- Adds tests for deterministic output, evidence sensitivity, malformed input rejection, and gateway audit integration.
- No live provider, external API, paid service, deployment, or main-branch change is included.


## CP-52 routing fingerprint integrity verification

- Hardens canonical routing fingerprint inputs with strict field validation, duplicate candidate rejection, safe numeric bounds, policy-version limits, and a maximum of 128 candidates and 128 evaluations.
- Adds constant-time SHA-256 fingerprint comparison for complete routing evidence. Malformed fingerprints and altered evidence return a failed verification result.
- Verification is an audit-integrity utility only; it does not authorize provider execution, authenticate an audit source, or replace the append-only audit ledger.
- Adds tests for matching fingerprints, altered evidence, malformed values, duplicate candidates, and evidence cardinality limits.
- No live provider, external API, paid service, deployment, or main-branch change is included.


## CP-53 provider invocation audit chain integrity

- Adds a process-local append-only SHA-256 hash chain for provider invocation audit events, with monotonic sequence numbers and previous-record hash links.
- Serializes concurrent appends, validates bounded event fields, caps chain capacity, and verifies sequence, links, event content, and hashes using constant-time digest comparison.
- Snapshots are defensive copies. The utility retains only safe invocation identifiers, lifecycle event type, attempt, timestamp, and optional reason code; it does not accept prompts, provider payloads, credentials, or exception messages.
- The chain is process-local and ephemeral. Durable persistence, trusted external anchoring, source authentication, and cross-process coordination require a separately supplied protected store and are not claimed by this checkpoint.
- Adds deterministic tests for chain verification, tampering, concurrent appends, malformed events, and capacity bounds.
- No live provider, external API, paid service, deployment, or main-branch change is included.
