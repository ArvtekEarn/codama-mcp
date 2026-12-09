# DRAFT — Solana Foundation milestone grant: codama-mcp

> Draft for the applicant to edit and submit himself. Not submitted. Amounts and dates are proposals.
> Form: https://solana.org/grants-funding (rolling; review ~1 week, decision ~3 weeks; paid per milestone).

**Project:** codama-mcp — a Codama renderer that turns any Solana program's IDL into an MCP server for AI agents.
**Applicant:** [name], ArvtekEarn (individual). Senior software engineer (C++, safety-critical embedded); prior Tezos and Solana work.
**Repo:** github.com/ArvtekEarn/codama-mcp (MIT). **Ask:** $10,500 in 3 milestones over ~16 weeks.

## Problem
AI agents (Claude, Cursor, agent frameworks) talk to tools through the Model Context Protocol. Today an agent that should
read a Solana program's state or prepare one of its transactions needs a hand-written MCP server per program, or falls back
to generic RPC calls that return undecoded bytes. Program teams already describe their programs in Codama (or Anchor) IDLs,
and Codama already generates JS, Rust, Go and Umi clients from them, but there is no MCP output. Existing Solana MCP
servers are either documentation/RPC demos or Anchor-only runtimes, not generators (gap check on GitHub, Dec 2026).

## Solution and proof of work
codama-mcp v0.1 exists and works: `npx codama-mcp idl.json` (or a `codama.json` script) generates a typed TypeScript MCP
server that lists instructions/accounts/types, fetches and decodes accounts, finds accounts with field filters, and builds
**unsigned** transactions for any instruction, resolves default accounts and PDAs, simulates them (sigVerify off) and
returns base64 for the user's wallet to sign. No private key ever touches the server. 16 tests: 5 real IDLs (System, SPL
Token, Token-2022, Meteora DLMM, Squads v4) and end-to-end runs against devnet through the official MCP SDK client.

## Why it is a public good, and why Solana
- Every program with a Codama/Anchor IDL gets an agent interface for free; it increases the value of publishing IDLs.
- It extends the Foundation's own Codama toolchain (same visitor/RenderMap API as the official renderers) and could be
  upstreamed as `@codama/renderers-mcp`.
- Safety by design: unsigned transactions + simulation keep humans and wallets in control of agent actions.

## Milestones
| # | Deliverable (all open source, MIT) | Measurable outcome | Date | Ask |
|---|---|---|---|---|
| 1 | **v1.0 release.** npm package, public repo, CI, docs site page; multi-program servers (`additionalPrograms`), compute-budget (priority fee, CU limit from simulation), multi-instruction transactions; tested on 10 public IDLs incl. Token-2022 extensions, Metaplex Core, a major Anchor DEX | published on npm; CI green on 10 IDLs; e2e on devnet | +5 weeks | $3,500 |
| 2 | **Depth.** event decoding (Anchor `emit!`, Codama events) from simulation logs and past transactions (`get_transaction` tool); address lookup tables; `conditionalValueNode` defaults; paginated `find_accounts` | features covered by tests on real programs; 3 example servers published (Token-2022, a DEX, a DAO/multisig) | +10 weeks | $4,000 |
| 3 | **Ecosystem.** upstream proposal to codama-idl as `@codama/renderers-mcp` (PR + docs), security review write-up of the no-key/simulation model, guide "make your program agent-ready in 5 minutes", 3 months of maintenance (issues, new Codama versions) | PR opened upstream; guide published; issues answered < 1 week | +16 weeks | $3,000 |

Total **$10,500**. Basis: ~140 hours of senior engineering at ~$75/h, below market.

## Success metrics (6 months)
npm weekly downloads; number of programs with a generated server published (target 10); GitHub stars/issues; upstream
acceptance into the Codama org.

## Budget use
Engineering time only. Infrastructure: free tiers (GitHub Actions, public devnet RPC). No token, no paid services.
