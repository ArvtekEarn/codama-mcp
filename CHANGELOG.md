# Changelog

## 0.3.0 — 10 Dec 2026

- **`get_transaction` tool**: fetch a transaction by signature and decode every top-level and inner instruction of the
  server's programs (name, arguments, accounts by IDL name, remaining accounts), including instructions reached through
  other programs' CPIs (e.g. a DEX swap inside a Jupiter route); v0 address lookup tables resolved; Anchor events;
  the error mapped to the IDL of the failing program; token balance changes. Asks for `maxSupportedTransactionVersion`
  1, falls back to 0.
- **Event decoding** (Anchor `emit!` "Program data:" logs, attributed through the invoke stack, and `emit_cpi!` event
  CPIs; Codama `eventNode`s): in `get_transaction` and in every simulation of `build_transaction`. `describe_program`
  lists the events.
- **Codama `conditionalValueNode` defaults** for accounts and arguments (account present / argument equal to a value),
  resolver-based conditions reported as warnings; **`accountBumpValueNode`** (PDA bump as an argument default);
  **extra arguments** (`extraArguments`, used by defaults but not encoded) in tool schemas; PDA seeds without a value
  filled from the instruction's account or argument of the same name.
- Token-2022 accounts with extensions (longer than the base size) identified by their AccountType byte.
- **`codama-mcp serve <idl…>`**: run the MCP server over stdio straight from IDL files or URLs, no generated project.
  `server.json` + `mcpName` for the official MCP registry; the publish workflow lists each release there (GitHub OIDC).
- Tests: 48 (40 offline, 8 e2e on `solana-test-validator`) on **13 real IDLs** (added Metaplex Core, Metaplex Token
  Metadata, Raydium CPMM, Raydium CLMM, Stake, Address Lookup Table, Compute Budget, Memo), two real mainnet
  transactions as fixtures, and new e2e flows: Token-2022 transfer fee, Address Lookup Table create + extend.

## 0.2.0 — 9 Dec 2026

Multi-program servers (`additionalPrograms`, several IDLs merged), multi-instruction transactions across programs,
priority fee and compute-unit limit from simulation, simulation errors mapped to the failing instruction's IDL error,
GitHub Actions CI (Node 20/22/24 + nightly e2e on `solana-test-validator`), mainnet demo transcript.

## 0.1.0 — 9 Dec 2026

Codama renderer + CLI: Codama or Anchor IDL → typed TypeScript MCP server (describe, fetch/find/decode accounts,
unsigned transactions with default accounts and PDAs, simulation).
