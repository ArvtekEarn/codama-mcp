// Real demo run: the Metaplex Agent Registry (mpl-agent identity + tools programs) plus Metaplex Core, served by
// `codama-mcp serve` straight from the IDL URLs in Metaplex's repos, driven through the official MCP SDK client like an
// agent would, against mainnet. Read-only: no keys, nothing signed or sent. Writes docs/demo-metaplex-agent-registry.md.
// Usage: npm run build && SOLANA_RPC_URL=https://api.mainnet-beta.solana.com node scripts/demo-metaplex-agent.mjs
import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RPC = (process.env.SOLANA_RPC_URL ||= 'https://api.mainnet-beta.solana.com');
const IDLS = [
    'https://raw.githubusercontent.com/metaplex-foundation/mpl-agent/main/idls/mpl_agent_identity.json',
    'https://raw.githubusercontent.com/metaplex-foundation/mpl-agent/main/idls/mpl_agent_tools.json',
    'https://raw.githubusercontent.com/metaplex-foundation/mpl-core/main/idls/mpl_core.json',
];
const IDENTITY = '1DREGFgysWYxLnRnKQnwrxnJQeSMk2HmGaC6whw2B2p';

const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(PKG_ROOT, 'dist/cli.js'), 'serve', ...IDLS],
    env: { ...process.env, SOLANA_RPC_URL: RPC },
    stderr: 'inherit',
});
const client = new Client({ name: 'codama-mcp-demo', version: '0.0.0' });
await client.connect(transport);

const log = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const short = (v, n = 1500) => { const s = JSON.stringify(v, null, 2); return s.length > n ? s.slice(0, n) + '\n  … (truncated)' : s; };
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o && k in o).map(k => [k, o[k]]));
async function call(name, args, { keep, argsShown } = {}) {
    let res;
    for (let attempt = 0; ; attempt++) {
        res = await client.callTool({ name, arguments: args });
        if (!(res.isError && /429|Too Many/i.test(res.content[0].text) && attempt < 6)) break;
        await sleep(2000 * (attempt + 1)); // public RPC rate limit
    }
    const text = res.content[0].text;
    if (res.isError) throw new Error(`${name}: ${text}`);
    const out = JSON.parse(text);
    log.push(`**→ \`${name}\`** \`${JSON.stringify(argsShown ?? args)}\`\n\n\`\`\`json\n${short(keep ? keep(out) : out, keep ? 4000 : 1500)}\n\`\`\``);
    await sleep(400);
    return out;
}
async function rpc(method, params) {
    const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const j = await r.json();
    if (j.error) throw new Error(JSON.stringify(j.error));
    return j.result;
}

const started = new Date().toISOString();
const { tools } = await client.listTools();
const steps = [];

// 1. How many agents are registered?
const v2 = await call('find_accounts', { accountType: 'agentIdentityV2', limit: 100000 }, {
    argsShown: { accountType: 'agentIdentityV2', limit: 100000 },
    keep: o => ({ program: o.program, accountType: o.accountType, total: o.total, returned: o.returned, accounts: [o.accounts[0], '…'] }),
});
const v1 = await call('find_accounts', { accountType: 'agentIdentityV1', limit: 1 });
const withToken = v2.accounts.filter(a => a.data?.agentToken?.__option === 'Some');
steps.push({ v2: v2.total, v1: v1.total, withToken: withToken.length });

// 2. The latest registration on chain, decoded (signature from getSignaturesForAddress: plain RPC, not a tool).
const sigs = await rpc('getSignaturesForAddress', [IDENTITY, { limit: 20 }]);
const sig = sigs.find(s => !s.err)?.signature;
const tx = await call('get_transaction', { signature: sig }, {
    keep: o => ({
        ...pick(o, ['signature', 'slot', 'blockTime', 'status', 'fee']),
        instructions: (o.instructions ?? []).map(i => i.decoded
            ? { index: i.index, program: i.program, instruction: i.instruction, args: i.args, accounts: i.accounts, inner: (i.inner ?? []).map(n => n.decoded ? `${n.program}.${n.instruction}` : n.programAddress) }
            : { index: i.index, programAddress: i.programAddress, decoded: false }),
        '…': 'events, balances and logs left out',
    }),
});

// 3. Look the agent up by its Core asset, then read the asset itself (Metaplex Core IDL, same server).
const agentIx = (tx.instructions ?? []).flatMap(i => [i, ...(i.inner ?? [])]).find(i => i.program === 'mplAgentIdentityProgram');
const asset = agentIx?.accounts?.asset ?? (withToken[0] ?? v2.accounts[0]).data.asset;
const byAsset = await call('find_accounts', { accountType: 'agentIdentityV2', where: { asset } });
const core = await call('fetch_account', { address: asset }, {
    keep: o => ({ ...pick(o, ['address', 'owner', 'accountType', 'dataLength']), data: pick(o.data, ['key', 'owner', 'updateAuthority', 'name', 'uri']) }),
});

// 4. An agent whose token is set (fixedSizeOption → Some), if any.
if (withToken[0]) await call('fetch_account', { address: withToken[0].address });

// 5. The tools program: executives and execution delegations.
const execs = await call('find_accounts', { accountType: 'executiveProfileV1', limit: 1 });
const delegs = await call('find_accounts', { accountType: 'executionDelegateRecordV1', limit: 1 });
await client.close();

const s = steps[0];
const md = `# Metaplex Agent Registry, agent-ready in one command (real run)

Generated by \`scripts/demo-metaplex-agent.mjs\` on ${started} against \`${RPC}\` (Solana mainnet). Read-only: no key,
nothing signed or sent. Every block below is the actual response of the MCP server, called through the official MCP SDK
client; long responses are truncated.

The server is started with one command, straight from the IDLs in Metaplex's repos (no code generated, no config):

\`\`\`
npx -y codama-mcp@0.3.0 serve \\
  ${IDLS.join(' \\\n  ')}
\`\`\`

(\`serve\` ships in codama-mcp 0.3.0. Until 0.3.0 is on npm, the same command runs from a clone:
\`npm ci && npm run build && node dist/cli.js serve <the three URLs>\`; this transcript was made that way.)

It exposes ${tools.length} tools: describe_program, fetch_account, find_accounts, build_transaction, get_transaction and
one \`ix_*\` tool per instruction of mpl-agent identity, mpl-agent tools and Metaplex Core. The identity program's
\`AgentIdentityV2.agentToken\` is a Shank \`fixedSizeOption\` (32 zero bytes = None), decoded as an option.

**User:** *How many AI agents are registered in the Metaplex Agent Registry, and what is the latest one?*

${log[0]}

${log[1]}

**Agent:** ${s.v2} agents registered with the current account version (AgentIdentityV2) and ${s.v1} with V1;
${s.withToken} of the V2 ones have an agent token set.

The latest registration transaction (its signature comes from a plain \`getSignaturesForAddress\` RPC call), decoded:

${log[2]}

Looking the agent up by its Core asset, then reading the asset with the Metaplex Core IDL in the same server:

${log[3]}

${log[4]}

${log.slice(5).join('\n\n')}
`;
writeFileSync(join(PKG_ROOT, 'docs/demo-metaplex-agent-registry.md'), md);
console.log(JSON.stringify({ tools: tools.length, ...s, sig, asset, name: core.data?.name, execs: execs.total, delegs: delegs.total, byAsset: byAsset.total }));
