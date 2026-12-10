// Offline tests: multi-program servers, multi-instruction transactions, compute budget (priority fee, CU limit).
// The RPC is a stub, so the exact transaction bytes can be checked without a network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { visit } from '@codama/visitors-core';
import { getBase64Encoder, getTransactionDecoder, getCompiledTransactionMessageDecoder } from '@solana/kit';
import { getToolDefinitions, getRenderMap, loadRootNode, mergeRootNodes, renderVisitor } from '../dist/index.js';
import { McpRuntime, setComputeUnitLimitInstruction, setComputeUnitPriceInstruction, COMPUTE_BUDGET_PROGRAM } from '../template/runtime.ts';
import { PKG_ROOT } from './e2e-helpers.mjs';

const fixture = name => loadRootNode(JSON.parse(readFileSync(join(PKG_ROOT, 'test/fixtures', name + '.json'), 'utf8')));
const OWNER = '2UWuPRCUZHgDt4PdiarRx8YPBD5gUMaVA5EcPeg1sVzL';
const MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

/** Stub RPC: records calls, answers like a validator would. */
function stubRpc({ unitsConsumed = 12345, fees = [0, 10, 20, 30, 5000], err = null } = {}) {
    const calls = [];
    const m = (name, result) => (...params) => ({ send: async () => (calls.push({ name, params }), typeof result === 'function' ? result(...params) : result) });
    return {
        calls,
        getLatestBlockhash: m('getLatestBlockhash', { value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 100n } }),
        simulateTransaction: m('simulateTransaction', () => ({ value: { err, logs: ['Program log: ok'], unitsConsumed: BigInt(unitsConsumed) } })),
        getRecentPrioritizationFees: m('getRecentPrioritizationFees', fees.map((f, i) => ({ slot: BigInt(i), prioritizationFee: BigInt(f) }))),
        getAccountInfo: m('getAccountInfo', { value: null }),
    };
}

/** Decode a base64 wire transaction into [{ program, data(hex) }]. */
function decodeTx(b64) {
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
    const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    return {
        signers: Object.keys(tx.signatures),
        ixs: msg.instructions.map(i => ({ program: msg.staticAccounts[i.programAddressIndex], data: Buffer.from(i.data ?? []).toString('hex'), accounts: (i.accountIndices ?? []).map(x => msg.staticAccounts[x]) })),
    };
}

test('multi-program: the SPL Token IDL gives one server for Token + Associated Token', () => {
    const { tools, instructionTools, programs } = getToolDefinitions(fixture('token'));
    assert.deepEqual(programs, ['token', 'associatedToken']);
    assert.deepEqual(instructionTools.ix_associated_token_create_associated_token_idempotent, { program: 'associatedToken', instruction: 'createAssociatedTokenIdempotent' });
    assert.deepEqual(instructionTools.ix_transfer, { program: 'token', instruction: 'transfer' });
    const describe = tools.find(t => t.name === 'describe_program');
    assert.deepEqual(describe.inputSchema.properties.program.enum, ['token', 'associatedToken']);
    const build = tools.find(t => t.name === 'build_transaction');
    assert.ok(build.inputSchema.properties.instructions.items.properties.program);
    assert.ok(build.inputSchema.properties.instruction.enum.includes('createAssociatedTokenIdempotent'));
    assert.ok(build.inputSchema.properties.computeUnitPrice && build.inputSchema.properties.computeUnitLimit);
    // -p restricts (and reorders) the programs
    const only = getToolDefinitions(fixture('token'), { programs: ['associatedToken'] });
    assert.deepEqual(only.programs, ['associatedToken']);
    assert.equal(only.tools.length, 4 + 3); // no account types: no find_accounts (describe, fetch, build, get_transaction)
    assert.ok(!only.tools[0].inputSchema.properties.program, 'no program selector for a single program');
});

test('multi-program: merging two IDLs (Meteora DLMM + SPL Token) into one server', () => {
    const merged = mergeRootNodes([fixture('anchor-dlmm'), fixture('token'), fixture('token')]);
    assert.deepEqual([merged.program, ...merged.additionalPrograms].map(p => p.name), ['lbClmm', 'token', 'associatedToken']);
    const { tools, programs } = getToolDefinitions(merged);
    assert.deepEqual(programs, ['lbClmm', 'token', 'associatedToken']);
    assert.equal(tools.length, 5 + 76 + 28 + 3);
    const find = tools.find(t => t.name === 'find_accounts');
    assert.ok(find.inputSchema.properties.accountType.enum.includes('lbPair'));
    assert.ok(find.inputSchema.properties.accountType.enum.includes('token'));
    const names = new Set(tools.map(t => t.name));
    assert.equal(names.size, tools.length, 'tool names unique');
    const map = getRenderMap(merged);
    assert.match(map.get('src/tools.ts').content, /export const PROGRAMS = \["lbClmm","token","associatedToken"\]/);
    assert.match(map.get('README.md').content, /and \*\*token\*\*/);
});

test('multi-program: generated multi-program server type-checks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'codama-mcp-multi-'));
    visit(mergeRootNodes([fixture('system'), fixture('token')]), renderVisitor(dir));
    symlinkSync(join(PKG_ROOT, 'node_modules'), join(dir, 'node_modules'));
    execFileSync(process.execPath, [join(PKG_ROOT, 'node_modules/typescript/bin/tsc'), '-p', join(dir, 'tsconfig.json'), '--noEmit'], { stdio: 'inherit' });
});

test('runtime picks the program by account owner and by account type', async () => {
    const rpc = stubRpc();
    rpc.getAccountInfo = () => ({ send: async () => ({ value: { owner: TOKEN, lamports: 1n, executable: false, data: [Buffer.alloc(82).toString('base64'), 'base64'] } }) });
    const rt = new McpRuntime(mergeRootNodes([fixture('system'), fixture('token')]), { rpc });
    assert.deepEqual(rt.runtimes.map(r => r.program.name), ['system', 'token', 'associatedToken']);
    const r = await rt.fetchAccount(MINT);
    assert.equal(r.accountType, 'mint');
    assert.equal(rt.describe().otherPrograms.length, 2);
    assert.equal(rt.describe('token').program, 'token');
});

test('compute budget instruction encoding', () => {
    const l = setComputeUnitLimitInstruction(200_000);
    assert.equal(l.programAddress, COMPUTE_BUDGET_PROGRAM);
    assert.equal(Buffer.from(l.data).toString('hex'), '02400d0300');
    assert.equal(Buffer.from(setComputeUnitPriceInstruction(1000n).data).toString('hex'), '03e803000000000000');
});

test('multi-instruction tx: create ATA (idempotent) + transferChecked, priority fee given, CU limit auto from simulation', async () => {
    const rpc = stubRpc({ unitsConsumed: 30_000 });
    const rt = new McpRuntime(fixture('token'), { rpc });
    const dest = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
    const r = await rt.buildTransaction({
        feePayer: OWNER,
        computeUnitPrice: 50_000,
        instructions: [
            { program: 'associatedToken', instruction: 'createAssociatedTokenIdempotent', accounts: { owner: dest, mint: MINT } },
            { program: 'token', instruction: 'transferChecked', accounts: { source: OWNER, mint: MINT, destination: dest }, args: { amount: '1000000', decimals: 6 } },
        ],
    });
    // two simulations: one at the max limit, one with the computed limit
    assert.equal(rpc.calls.filter(c => c.name === 'simulateTransaction').length, 2);
    assert.equal(r.computeBudget.computeUnitLimit, 33_300); // ceil(30000 * 1.1) + 300
    assert.equal(r.computeBudget.computeUnitPriceMicroLamports, 50_000n);
    assert.equal(r.estimatedFeeLamports, String(5000 + Math.ceil((50_000 * 33_300) / 1e6)));
    const { ixs, signers } = decodeTx(r.transactionBase64);
    assert.deepEqual(signers, [OWNER]);
    assert.deepEqual(ixs.map(i => i.program), [COMPUTE_BUDGET_PROGRAM, COMPUTE_BUDGET_PROGRAM, ATA_PROGRAM, TOKEN]);
    assert.equal(ixs[0].data, '02' + Buffer.from(Uint32Array.of(33_300).buffer).toString('hex'));
    assert.equal(ixs[1].data, '0350c3000000000000');
    assert.equal(ixs[2].data, '01'); // CreateIdempotent
    assert.equal(r.instructions[0].resolvedAccounts.payer, OWNER);
    assert.equal(r.instructions[1].resolvedAccounts.authority, OWNER);
    assert.equal(r.instructions.length, 2);
});

test('priority fee "auto" uses the 75th percentile of recent fees on the writable accounts', async () => {
    const rpc = stubRpc({ fees: [0, 0, 10, 20, 30, 40, 5000, 9000] });
    const rt = new McpRuntime(fixture('system'), { rpc });
    const r = await rt.buildTransaction({ feePayer: OWNER, instruction: 'transferSol', computeUnitPrice: 'auto', computeUnitLimit: 1000, accounts: { source: OWNER, destination: MINT }, args: { amount: 5 } });
    assert.equal(r.computeBudget.computeUnitPriceMicroLamports, 5000n);
    assert.equal(r.computeBudget.computeUnitLimit, 1000);
    const feeCall = rpc.calls.find(c => c.name === 'getRecentPrioritizationFees');
    assert.deepEqual(feeCall.params[0].map(String).sort(), [OWNER, MINT].sort());
    assert.equal(rpc.calls.filter(c => c.name === 'simulateTransaction').length, 1, 'fixed limit: one simulation');
    assert.equal(r.instruction, 'transferSol');
});

test('no compute budget asked: no compute budget instruction; errors name the failing instruction', async () => {
    const rpc = stubRpc({ err: { InstructionError: [1, { Custom: 1 }] } });
    const rt = new McpRuntime(fixture('token'), { rpc });
    const r = await rt.buildTransaction({
        feePayer: OWNER,
        instructions: [
            { program: 'associatedToken', instruction: 'createAssociatedTokenIdempotent', accounts: { owner: OWNER, mint: MINT } },
            { instruction: 'transfer', accounts: { source: OWNER, destination: OWNER }, args: { amount: 1 } },
        ],
    });
    assert.deepEqual(decodeTx(r.transactionBase64).ixs.map(i => i.program), [ATA_PROGRAM, TOKEN]);
    assert.equal(r.computeBudget.computeUnitLimit, null);
    assert.match(r.simulation.hint, /^instruction 1 \(token\.transfer\): insufficientFunds/);
    await assert.rejects(rt.buildTransaction({ feePayer: OWNER, instructions: [{ instruction: 'transfer', accounts: {} , args: { amount: 1 } }] }), /instructions\[0\] \(token\.transfer\)|Missing accounts/);
    await assert.rejects(rt.buildTransaction({ feePayer: OWNER, computeUnitLimit: 2_000_000, instruction: 'transfer', accounts: { source: OWNER, destination: OWNER }, args: { amount: 1 } }), /computeUnitLimit/);
});
