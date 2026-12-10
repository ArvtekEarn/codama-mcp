# Test fixtures: where they come from

All files are unmodified copies of public IDLs, used only as test input. Licenses are those of their source repos.

| File | Source | License |
|---|---|---|
| system.json, token.json, token-2022.json | github.com/solana-program/{system,token,token-2022} | Apache-2.0 |
| stake.json, address-lookup-table.json, compute-budget.json, memo.json | github.com/solana-program/{stake,address-lookup-table,compute-budget,memo} (`idl.json`, 10 Dec 2026) | Apache-2.0 |
| anchor-dlmm.json | Meteora DLMM IDL (github.com/MeteoraAg) | see source |
| anchor-squads-v4.json | github.com/Squads-Protocol/v4 | see source |
| anchor-raydium-cpmm.json, anchor-raydium-clmm.json | github.com/raydium-io/raydium-idl (programs: raydium-io/raydium-cp-swap, raydium-io/raydium-clmm) | Apache-2.0 (programs) |
| shank-mpl-core.json, shank-mpl-token-metadata.json | github.com/metaplex-foundation/{mpl-core,mpl-token-metadata} `idls/` | Metaplex NFT Open Source License 1.0, copy in [LICENSE-METAPLEX.txt](LICENSE-METAPLEX.txt) |
| shank-mpl-agent-{identity,reputation,tools,validation}.json | github.com/metaplex-foundation/mpl-agent `idls/mpl_agent_*.json` (commit 304ba0f, 10 Dec 2026; renamed, content unchanged) | Metaplex NFT Open Source License 1.0 (the repo's LICENSE, identical to [LICENSE-METAPLEX.txt](LICENSE-METAPLEX.txt)) |
| tx/*.json | Solana mainnet-beta `getTransaction` (encoding `json`) answers for the signature in the file name, fetched 10 Dec 2026 | public chain data |
