// End-to-end: generate servers, start them over stdio with the official MCP SDK client, talk to Solana devnet.
// Skipped when CODAMA_MCP_OFFLINE=1. RPC: SOLANA_RPC_URL (default https://api.devnet.solana.com).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { visit } from '@codama/visitors-core';
import { loadRootNode, renderVisitor } from '../dist/index.js';
import { startServer, call, rpc, PKG_ROOT } from './e2e-helpers.mjs';

const offline = process.env.CODAMA_MCP_OFFLINE === '1';
const gen = name => {
    const dir = mkdtempSync(join(tmpdir(), `codama-mcp-${name}-`));
    visit(loadRootNode(JSON.parse(readFileSync(join(PKG_ROOT, 'test/fixtures', name + '.json'), 'utf8'))), renderVisitor(dir));
    return dir;
};
const clients = {};
before(async () => {
    if (offline) return;
    for (const n of ['system', 'token', 'anchor-dlmm']) clients[n] = await startServer(gen(n));
});
after(async () => {
    for (const c of Object.values(clients)) await c.close();
});

test('system: list tools, build + simulate an unsigned SOL transfer', { skip: offline }, async () => {
    const c = clients.system;
    const { tools } = await c.listTools();
    assert.equal(tools.length, 18);
    const info = await call(c, 'describe_program', {});
    assert.equal(info.address, '11111111111111111111111111111111');
    // A funded devnet address that exists for sure: a validator identity.
    const payer = (await rpc('getVoteAccounts', [])).current[0].nodePubkey;
    const r = await call(c, 'ix_transfer_sol', { feePayer: payer, accounts: { source: payer, destination: '11111111111111111111111111111112' }, args: { amount: '1000' } });
    assert.equal(r.unsigned, true);
    assert.equal(r.simulation.err, null, JSON.stringify(r.simulation));
    assert.ok(r.simulation.logs.some(l => l.includes('success')));
    const raw = Buffer.from(r.transactionBase64, 'base64');
    assert.equal(raw[0], 1); // one signature slot
    assert.ok(raw.subarray(1, 65).every(b => b === 0)); // ... left empty: never signed
});

test('token: fetch and decode the devnet USDC mint', { skip: offline }, async () => {
    const r = await call(clients.token, 'fetch_account', { address: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU' });
    assert.equal(r.accountType, 'mint');
    assert.equal(r.data.decimals, 6);
    assert.equal(r.data.isInitialized, true);
});

test('anchor (Meteora DLMM): find + filter + decode lbPair accounts', { skip: offline }, async () => {
    const c = clients['anchor-dlmm'];
    const r = await call(c, 'find_accounts', { accountType: 'lbPair', limit: 1 });
    assert.ok(r.total > 0);
    const pair = r.accounts[0];
    const one = await call(c, 'fetch_account', { address: pair.address });
    assert.equal(one.accountType, 'lbPair');
    const filtered = await call(c, 'find_accounts', { accountType: 'lbPair', where: { tokenXMint: pair.data.tokenXMint }, limit: 50 });
    assert.ok(filtered.total >= 1 && filtered.total <= r.total);
    assert.ok(filtered.accounts.every(a => a.data.tokenXMint === pair.data.tokenXMint));
});

test('errors come back as MCP tool errors, not crashes', { skip: offline }, async () => {
    const res = await clients.system.callTool({ name: 'ix_transfer_sol', arguments: { feePayer: '11111111111111111111111111111112', accounts: {}, args: { amount: 1 } } });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Missing accounts/);
});
