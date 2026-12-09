# codama-mcp — spec

## What
A generator: Solana program IDL (Codama, or Anchor via Codama's adapter) → a standalone TypeScript MCP server
(official `@modelcontextprotocol/sdk`) for that program. Implemented as a Codama renderer (`renderVisitor(path)`,
returns a `RenderMap` like `@codama/renderers-js`) plus a CLI.

## For whom
- Solana program teams who already publish a Codama/Anchor IDL and want their program usable by AI agents
  (Claude, Cursor, agent frameworks) without hand-writing an MCP server.
- Developers and agent builders who want to read/inspect any program's state and prepare transactions in natural language.
- Codama ecosystem: one more renderer next to JS, Rust, Go, Umi.

## v1 (this repo)
- Input: Codama root node JSON; Anchor IDL (legacy and 0.30+); choose an `additionalPrograms` entry.
- Output project: package.json, tsconfig, idl.json, `src/index.ts` (server), `src/runtime.ts` (decode/encode/RPC),
  `src/tools.ts` (generated tool list with JSON Schemas), README.
- Tools: describe_program, fetch_account (auto-detect type by discriminator), find_accounts (discriminator +
  field `where` + memcmp filters), build_transaction (generic) and one `ix_*` tool per instruction.
- Transactions: v0 message, fee payer given by the user, unsigned; defaults resolved for publicKey, programId,
  identity/payer, other accounts, PDAs (constant, account and argument seeds); optional accounts per
  `optionalAccountStrategy`; remaining accounts; simulateTransaction with sigVerify false + replaceRecentBlockhash;
  custom errors mapped to the IDL's error names.
- Codecs from `@codama/dynamic-codecs` (no per-type code generation needed, so any IDL the Codama spec covers works).
- Tests on real IDLs, e2e on a local solana-test-validator (CI), multi-program servers, multi-instruction txs with compute budget. MIT.

## Out of scope (v1)
- Holding or using keys, signing, sending transactions. (By design, never.)
- `conditionalValueNode` / `resolverValueNode` defaults (the caller passes those accounts).
- Events/log decoding, address lookup tables, priority fees / compute-budget instructions, multi-instruction transactions.
- Accounts of `additionalPrograms` inside the same server (one program per server).
- Publishing to npm / MCP directories (needs owner's Go).
