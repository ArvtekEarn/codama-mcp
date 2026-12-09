# codama-mcp

Generate a ready-to-run **MCP server** (Model Context Protocol) for any Solana program from its
**Codama IDL** or **Anchor IDL**. The generated server lets an AI agent (Claude, Cursor, any MCP client):

- list the program's instructions, accounts, types and errors;
- fetch an account by address and **decode** it (type detected from its discriminator);
- **find** program accounts of a type, filtered by field values (`where: { tokenXMint: "…" }`) or raw memcmp;
- **build an unsigned transaction** for any instruction (one typed tool per instruction, plus a generic one),
  resolve default accounts (sysvars, programs, payer/identity, PDAs), **simulate** it
  (`sigVerify: false`, `replaceRecentBlockhash: true`) and return base64 for the user's wallet to sign.

**No keys, ever.** The server never reads, stores or asks for a private key. Signing stays in the wallet.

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
codama-mcp <idl.json> [-o out] [-n name] [-p program] [--no-instruction-tools]
```

- Anchor IDLs (legacy and 0.30+) are converted with `@codama/nodes-from-anchor`.
- `-p associatedToken` picks one of the IDL's `additionalPrograms` as the main program.
- `--no-instruction-tools` keeps 4 generic tools for programs with very many instructions.

## Generated tools

| Tool | What it does |
|---|---|
| `describe_program` | instructions (accounts, signer/writable, args), account types, defined types, errors |
| `fetch_account` | getAccountInfo + decode; checks the owner is the program |
| `find_accounts` | getProgramAccounts with discriminator filter + `where` field filters + raw memcmp, decoded, `limit` |
| `build_transaction` | any instruction by name → unsigned v0 tx (base64) + simulation (logs, CU, error name from the IDL) |
| `ix_<instruction>` | same, with a typed JSON Schema for that instruction's accounts and arguments |

Env of the generated server: `SOLANA_RPC_URL` (default devnet), `PROGRAM_ADDRESS` (override the IDL address).

## Tests

`npm test`: 16 tests. Offline: rendering on 5 real public IDLs (System, SPL Token, Token-2022 from `solana-program`,
Meteora DLMM Anchor 0.30, Squads v4 Anchor legacy), generated project type-checks, instruction data encoding,
ATA PDA resolution, Anchor discriminators, decode round-trips. Online (devnet, via the official MCP SDK client over stdio):
simulate a SOL transfer, decode the devnet USDC mint, find/filter/decode Meteora DLMM `lbPair` accounts.
`npm run test:offline` skips the network.

## Status

v0.1, prototype. See [SPEC.md](SPEC.md) and [NEXT.md](NEXT.md). MIT © ArvtekEarn.
