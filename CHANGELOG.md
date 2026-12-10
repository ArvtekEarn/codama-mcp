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
- **Shank `fixedSizeOption`** (an option stored in the inner type's size, None = a sentinel such as 32 zero bytes)
  mapped to Codama's `zeroableOptionTypeNode` with the sentinel as zero value: the Metaplex Agent Registry identity IDL
  (`mpl-agent`), which failed with "Unrecognized Anchor IDL type", now generates a server.
- **Shank `key` discriminators**: accounts whose first field is the `key` enum (Metaplex convention) are identified and
  filtered by it, so variable-size accounts (a Core asset with plugins, a Token Metadata metadata account) are decoded by
  `fetch_account` without `accountType`, and `find_accounts` filters them on chain.
- **Metaplex Agent Registry demo**: `docs/demo-metaplex-agent-registry.md`, a real read-only mainnet run of
  `codama-mcp serve` on the mpl-agent IDL URLs (`npm run demo:metaplex-agent`).
- Tests: 48 (40 offline, 8 e2e on `solana-test-validator`) on **13 real IDLs** (added Metaplex Core, Metaplex Token
  Metadata, Raydium CPMM, Raydium CLMM, Stake, Address Lookup Table, Compute Budget, Memo), two real mainnet
  transactions as fixtures, and new e2e flows: Token-2022 transfer fee, Address Lookup Table create + extend.
  Then 55 (47 offline): the 4 Metaplex Agent Registry IDLs (17 real IDLs), `fixedSizeOption` round trips (zero and
  non-zero sentinel), a real mainnet Core asset identified by its `key`.

## 0.2.0 — 9 Dec 2026

Multi-program servers (`additionalPrograms`, several IDLs merged), multi-instruction transactions across programs,
priority fee and compute-unit limit from simulation, simulation errors mapped to the failing instruction's IDL error,
GitHub Actions CI (Node 20/22/24 + nightly e2e on `solana-test-validator`), mainnet demo transcript.

## 0.1.0 — 9 Dec 2026

Codama renderer + CLI: Codama or Anchor IDL → typed TypeScript MCP server (describe, fetch/find/decode accounts,
unsigned transactions with default accounts and PDAs, simulation).
