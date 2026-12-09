# codama-mcp — what's left

Done in v0.1 (9 Dec 2026): renderer + CLI + runtime, 16 passing tests (5 real IDLs offline, devnet e2e), Codama CLI
`codama.json` script integration checked by hand.

Next, in order of value:
1. Multi-program servers: expose `additionalPrograms` (e.g. Token IDL → Token + Associated Token in one server).
2. Compute-budget (priority fee, CU limit from simulation) and multi-instruction transactions (e.g. create ATA + transfer).
3. `conditionalValueNode` defaults; Anchor 0.30 `relations` already come through as account defaults; check more Anchor IDLs.
4. Event decoding from simulation/transaction logs (Anchor `emit!` and Codama `eventNode`).
5. Address lookup tables for large instructions (DLMM swaps).
6. `get_transaction` tool: fetch a signature and decode its instructions for this program.
7. Pagination for big `find_accounts` scans (dataSlice first pass, then getMultipleAccounts).
8. Publish: npm `codama-mcp`, make the GitHub repo public, list on MCP directories; propose upstream as
   `@codama/renderers-mcp` (needs owner's Go).
9. CI (GitHub Actions: offline tests on every push, e2e nightly).
