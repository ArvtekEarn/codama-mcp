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

Done in v0.3 (10 Dec 2026) — **v0.3.0 ready to tag** (not tagged: a `v0.3.0` tag publishes to npm only once the owner has
added the trusted publisher on npmjs.com; the same tag then lists it in the MCP registry):
- 13 real IDLs in the test set (+ Metaplex Core, Metaplex Token Metadata, Raydium CPMM, Raydium CLMM, Stake, Address
  Lookup Table, Compute Budget, Memo); `conditionalValueNode` + `accountBumpValueNode` defaults, extra arguments.
- Event decoding (Anchor `emit!` logs + `emit_cpi!`), in simulations and in the new `get_transaction` tool (top-level and
  inner instructions of every exposed program, lookup tables, IDL errors, token balance changes).
- `codama-mcp serve <idl…>` (no generated project); `server.json` + `mcpName`; publish.yml `registry` job.
- 48 tests (40 offline, 8 e2e on the validator), incl. two real mainnet transactions and Token-2022 transfer-fee + ALT flows.

Also in 0.3.0 (10 Dec, later): Shank `fixedSizeOption` → `zeroableOptionTypeNode`, Shank `key` discriminators, the 4
Metaplex Agent Registry IDLs (17 real IDLs, 55 tests), `docs/demo-metaplex-agent-registry.md` (real mainnet run).

**Release + MCP registry, exact steps** (registry login is GitHub OIDC from the ArvtekEarn org workflow, like
bol-seller-mcp: no personal account needed for the registry itself):
1. Owner, once: npmjs.com → codama-mcp → Settings → Trusted publisher → GitHub Actions: `ArvtekEarn` / `codama-mcp` /
   `publish.yml`, tick "Allow npm publish". (Skip if already done.)
2. Agent: `git tag v0.3.0 && git push origin v0.3.0` on the public repo. publish.yml publishes codama-mcp@0.3.0 to npm
   (with `mcpName`), waits 60 s, then `mcp-publisher login github-oidc` + `publish` lists io.github.ArvtekEarn/codama-mcp.
3. Check: https://registry.modelcontextprotocol.io/v0/servers?search=codama-mcp and `npx -y codama-mcp@0.3.0 --help`.
   If only the registry job fails, a manual run would stop at npm (version already published) before the registry job:
   fix, bump to 0.3.1 and tag again.
The 0.2.0 on npm has no `mcpName`, so it cannot be listed: the registry needs 0.3.0.

Next, in order of value:
1. (done in 0.3) ~~conditional defaults, 10 IDLs~~. Still: Orca Whirlpools (its IDL is not in its repo: take it from the
   on-chain Anchor IDL account), e2e of an Anchor program with events on the validator (load a program .so).
2. (done in 0.3) ~~event decoding~~.
3. Address lookup tables for large instructions (DLMM swaps).
4. (done in 0.3) ~~`get_transaction`~~. Next: `decode_transaction` for a base64 tx the user is about to sign.
5. Pagination for big `find_accounts` scans (dataSlice first pass, then getMultipleAccounts), and a `sortBy`
   so "biggest pools" needs fewer calls.
6. Cross-instruction references in multi-instruction transactions (use an account resolved in instruction N, e.g. the
   ATA, in instruction N+1 without a second call).
7. Done 9 Dec: repo public, npm 0.2.0 LIVE (latest, checked 14:15). Still to do: list on MCP directories; propose upstream as
   `@codama/renderers-mcp` (needs owner's Go).

Note: Agave 4.x `solana-test-validator` needs io_uring, which the agents' sandbox blocks; CI and local runs use 2.3.13.
