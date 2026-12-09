# codama-mcp — what's left

Done in v0.1 (9 Dec 2026): renderer + CLI + runtime, 5 real IDLs offline, devnet e2e, Codama CLI `codama.json` script
integration checked by hand.

Done in v0.2 (9 Dec 2026):
- Multi-program servers: all `additionalPrograms` exposed (SPL Token → Token + Associated Token), several IDL files merged
  into one server (`codama-mcp dlmm.json token.json`), `-p a,b` to restrict. Account decoding picks the program by owner.
- `build_transaction`: multi-instruction transactions across programs; priority fee (given or `auto` from
  `getRecentPrioritizationFees`), CU limit (given or `auto` from simulation + 10%), estimated fee; simulation errors name
  the failing instruction and its IDL error.
- CI: GitHub Actions, offline tests on Node 20/22/24, e2e on `solana-test-validator` (Agave 2.3.13) on push + nightly;
  results also published to the `ci-results` branch (the org token can't read Actions runs).
- E2E moved from public devnet to a local validator preloaded with mainnet account copies; the test signs and sends the
  built transactions to prove they are valid.
- Real mainnet demo transcript (`docs/demo-transcript.md`, `npm run demo`).

Next, in order of value:
1. `conditionalValueNode` defaults; Anchor 0.30 `relations` already come through as account defaults; check more Anchor IDLs
   (Metaplex Core, a Token-2022 extension flow, Raydium/Orca) and bring the IDL test set to 10.
2. Event decoding from simulation/transaction logs (Anchor `emit!` and Codama `eventNode`).
3. Address lookup tables for large instructions (DLMM swaps).
4. `get_transaction` tool: fetch a signature and decode its instructions for every exposed program.
5. Pagination for big `find_accounts` scans (dataSlice first pass, then getMultipleAccounts), and a `sortBy`
   so "biggest pools" needs fewer calls.
6. Cross-instruction references in multi-instruction transactions (use an account resolved in instruction N, e.g. the
   ATA, in instruction N+1 without a second call).
7. Publish: npm `codama-mcp`, make the GitHub repo public, list on MCP directories; propose upstream as
   `@codama/renderers-mcp` (needs owner's Go).

Note: Agave 4.x `solana-test-validator` needs io_uring, which the agents' sandbox blocks; CI and local runs use 2.3.13.
