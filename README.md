# codama-mcp

Generate a ready-to-run **MCP server** (Model Context Protocol) for any Solana program from its
**Codama IDL** or **Anchor IDL**. The generated server lets an AI agent (Claude, Cursor, any MCP client):

- list the program's instructions, accounts, types and errors;
- fetch an account by address and **decode** it (type detected from its discriminator);
- **find** program accounts of a type, filtered by field values (`where: { tokenXMint: "…" }`) or raw memcmp;
- **build an unsigned transaction** for any instruction (one typed tool per instruction, plus a generic one),
  resolve default accounts (sysvars, programs, payer/identity, PDAs), **simulate** it
  (`sigVerify: false`, `replaceRecentBlockhash: true`) and return base64 for the user's wallet to sign.

- put **several programs in one server** (an IDL's `additionalPrograms`, or several IDLs: `codama-mcp dlmm.json token.json`),
  and build **multi-instruction transactions** across them, with **priority fee** and **compute-unit limit from simulation**.

**No keys, ever.** The server never reads, stores or asks for a private key. Signing stays in the wallet.

## Demo (real run, mainnet)

One server generated from two IDLs (`codama-mcp anchor-dlmm.json token.json`, 111 tools), driven through the official MCP
SDK client. **User:** *"What are the biggest Meteora DLMM pools for SOL/USDC?"*

1. `find_accounts {"accountType":"lbPair","where":{"tokenXMint":"So111…112","tokenYMint":"EPjF…Dt1v"},"limit":200}`
   → `{"program":"lbClmm","total":138, "accounts":[{"address":"1jw5…","data":{"binStep":10,"reserveY":"DyDE…", …}}, …]}`
2. `fetch_account {"address":"<reserveY of each pair>"}` → decoded by the **token** program in the same server:
   `{"accountType":"token","data":{"mint":"EPjF…Dt1v","amount":"421982638", …}}`
3. **Agent:** the SOL/USDC pools holding the most USDC (138 pairs checked, 9 Dec 2026):

| # | lbPair | bin step | USDC in reserve |
|---|---|---|---|
| 1 | `5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6` | 4 | 757,622 |
| 2 | `GJA5EuRNESccQ86yTzBNKNz2JxMZhW6Z6xbmQyk7mLjQ` | 250 | 538,209 |
| 3 | `BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y` | 10 | 396,759 |

Full transcript with the raw responses: [docs/demo-transcript.md](docs/demo-transcript.md) (`npm run demo` regenerates it).

## 60-second quickstart

```sh
git clone https://github.com/ArvtekEarn/codama-mcp && cd codama-mcp
npm install && npm run build

# Any Codama or Anchor IDL (here: the SPL System program, shipped as a test fixture)
node dist/cli.js test/fixtures/system.json -o ./system-mcp

cd system-mcp && npm install && npm run build
SOLANA_RPC_URL=https://api.devnet.solana.com node dist/index.js   # MCP over stdio
```

Add it to Claude Desktop / Claude Code:

```json
{ "mcpServers": { "system-mcp": { "command": "node", "args": ["/abs/path/system-mcp/dist/index.js"],
  "env": { "SOLANA_RPC_URL": "https://api.devnet.solana.com" } } } }
```

Then ask: *"Prepare a transfer of 0.001 SOL from 2UWu… to 9xQe… and show me the simulation."*

## Use it as a Codama renderer

```js
import { readFileSync } from 'node:fs';
import { createFromRoot } from 'codama';
import { renderVisitor } from 'codama-mcp';
const codama = createFromRoot(JSON.parse(readFileSync('program/idl.json', 'utf8')));
codama.accept(renderVisitor('clients/mcp'));
```

or in `codama.json` (tested with `@codama/cli` 1.x):

```json
{ "idl": "program/idl.json", "scripts": { "mcp": { "from": "codama-mcp", "args": ["clients/mcp"] } } }
```

## CLI

```
codama-mcp <idl.json> [more-idl.json ...] [-o out] [-n name] [-p a,b] [--no-instruction-tools]
```

- Anchor IDLs (legacy and 0.30+) are converted with `@codama/nodes-from-anchor`.
- Every program of the IDL(s) is exposed: the main one, its `additionalPrograms` (SPL Token → Token + Associated Token),
  and the programs of any extra IDL file. The first IDL's program is the main one.
- `-p associatedToken` (or `-p token,associatedToken`) exposes only these programs, the first as main.
- `--no-instruction-tools` keeps 4 generic tools for programs with very many instructions.

## Generated tools

| Tool | What it does |
|---|---|
| `describe_program` | instructions (accounts, signer/writable, args), account types, defined types, errors (`program` to pick one) |
| `fetch_account` | getAccountInfo + decode; the program is chosen from the account owner |
| `find_accounts` | getProgramAccounts with discriminator filter + `where` field filters + raw memcmp, decoded, `limit` |
| `build_transaction` | one instruction, or `instructions: [...]` across programs → unsigned v0 tx (base64) + simulation (logs, CU, error name from the IDL of the failing instruction) |
| `ix_<instruction>` / `ix_<program>_<instruction>` | one instruction, with a typed JSON Schema for its accounts and arguments |

Every transaction tool takes `computeUnitPrice` (micro-lamports, or `"auto"`: 75th percentile of
`getRecentPrioritizationFees` on the writable accounts) and `computeUnitLimit` (number, or `"auto"`: simulate, then
units consumed + 10%; the default when a price is set). The answer reports the compute budget and the estimated fee.

Env of the generated server: `SOLANA_RPC_URL` (default devnet), `PROGRAM_ADDRESS` (override the IDL address).

## Tests

`npm test`: 26 tests. CI (GitHub Actions) runs the offline ones on Node 20, 22 and 24 on every push, and the e2e
job on a local `solana-test-validator` on every push and nightly.

- **Offline (20):** rendering on 5 real public IDLs (System, SPL Token, Token-2022 from `solana-program`, Meteora DLMM
  Anchor 0.30, Squads v4 Anchor legacy), generated single- and multi-program projects type-check, instruction data
  encoding, ATA PDA resolution, Anchor discriminators, decode round-trips, merged IDLs, compute-budget encoding, and
  multi-instruction transactions decoded byte by byte against a stub RPC.
- **E2E (6), real validator, via the official MCP SDK client over stdio:** `npm run validator` starts
  `solana-test-validator` preloaded with mainnet copies of the USDC mint and 3 Meteora DLMM pairs
  (`test/validator-accounts/`), then `SOLANA_RPC_URL=http://127.0.0.1:8899 npm run test:e2e`. The servers build
  unsigned transactions; the **test** (never the server) signs them with throwaway keys and sends them: a SOL transfer,
  and one 6-instruction transaction (CU limit + price + System `createAccount` + Token `initializeMint2` + Associated
  Token `createIdempotent` + Token `mintTo`) whose result is then decoded with `fetch_account`. Plus priority fee
  `auto`, USDC mint decode, DLMM find/filter/decode, error reporting.

`npm run test:offline` skips the network.

## Status

v0.2, prototype (private until the owner's Go). See [SPEC.md](SPEC.md) and [NEXT.md](NEXT.md). MIT © ArvtekEarn.
