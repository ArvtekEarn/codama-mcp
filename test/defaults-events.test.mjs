// Offline tests on real IDLs and real mainnet transactions:
// - conditionalValueNode defaults (Metaplex Token Metadata with the defaults from Metaplex's own Codama config),
//   PDA bumps as argument defaults (Address Lookup Table), PDA seeds filled from same-name accounts;
// - instruction identification + decoding, Anchor events from "Program data:" logs and from event CPIs (emit_cpi!),
//   get_transaction on two mainnet transactions (Raydium CPMM swap; Jupiter route through Meteora DLMM + Raydium CPMM,
//   v0 with address lookup tables). The fixtures are the raw getTransaction(json) answers, checkable on any explorer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { visit } from '@codama/visitors-core';
import {
    addPdasVisitor,
    updateInstructionsVisitor,
    conditionalValueNode,
    argumentValueNode,
    accountValueNode,
    enumValueNode,
    pdaValueNode,
    pdaSeedValueNode,
    publicKeyValueNode,
    pdaNode,
    constantPdaSeedNodeFromString,
    constantPdaSeedNode,
    variablePdaSeedNode,
    publicKeyTypeNode,
    programIdValueNode,
    definedTypeLinkNode,
    resolverValueNode,
} from 'codama';
import { getProgramDerivedAddress, getAddressEncoder, address } from '@solana/kit';
import { loadRootNode, mergeRootNodes, getToolDefinitions } from '../dist/index.js';
import { ProgramRuntime, McpRuntime, ANCHOR_EVENT_IX_TAG } from '../template/runtime.ts';
import { PKG_ROOT } from './e2e-helpers.mjs';

const fixture = name => loadRootNode(JSON.parse(readFileSync(join(PKG_ROOT, 'test/fixtures', name + '.json'), 'utf8')));
const TM = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';
const AUTH_RULES_PROGRAM = 'auth9SigNpDKz4sJJ1DfCTuZrZNSAgh9sFD3rboVmgg';
const OWNER = '2UWuPRCUZHgDt4PdiarRx8YPBD5gUMaVA5EcPeg1sVzL';
const DEST_OWNER = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const TOKEN_ACC = 'Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr';
const DEST_TOKEN = '7UX2i7SucgLMQcfZ75s3VXmZZY4YRUyJN9X1RgfMoDUi';
const enc = getAddressEncoder();
const utf8 = s => new TextEncoder().encode(s);
const pda = async (program, seeds) => (await getProgramDerivedAddress({ programAddress: address(program), seeds }))[0];

/**
 * Token Metadata (Shank IDL from metaplex-foundation/mpl-token-metadata) + the PDAs and transfer defaults from that
 * repo's configs/kinobi.cjs, applied with Codama's own visitors, as a project's codama.json would.
 */
function tokenMetadataWithCodamaConfig() {
    let root = fixture('shank-mpl-token-metadata');
    const prefix = [constantPdaSeedNodeFromString('utf8', 'metadata'), constantPdaSeedNode(publicKeyTypeNode(), programIdValueNode()), variablePdaSeedNode('mint', publicKeyTypeNode())];
    root = visit(
        root,
        addPdasVisitor({
            tokenMetadata: [
                { name: 'metadata', seeds: prefix },
                { name: 'masterEdition', seeds: [...prefix, constantPdaSeedNodeFromString('utf8', 'edition')] },
                { name: 'tokenRecord', seeds: [...prefix, constantPdaSeedNodeFromString('utf8', 'token_record'), variablePdaSeedNode('token', publicKeyTypeNode())] },
            ],
        }),
    );
    const isPnft = ifTrue => conditionalValueNode({ condition: argumentValueNode('tokenStandard'), value: enumValueNode('tokenStandard', 'ProgrammableNonFungible'), ifTrue });
    root = visit(
        root,
        updateInstructionsVisitor({
            transfer: {
                accounts: {
                    metadata: { defaultValue: pdaValueNode('metadata') },
                    edition: { defaultValue: isPnft(pdaValueNode('masterEdition')) },
                    ownerTokenRecord: { defaultValue: isPnft(pdaValueNode('tokenRecord')) },
                    destinationTokenRecord: { defaultValue: isPnft(pdaValueNode('tokenRecord', [pdaSeedValueNode('token', accountValueNode('destination'))])) },
                    authorizationRulesProgram: {
                        defaultValue: conditionalValueNode({ condition: accountValueNode('authorizationRules'), ifTrue: publicKeyValueNode(AUTH_RULES_PROGRAM, 'mplTokenAuthRules') }),
                    },
                },
                arguments: { tokenStandard: { type: definedTypeLinkNode('tokenStandard') } },
            },
            mint: {
                accounts: {
                    masterEdition: {
                        defaultValue: conditionalValueNode({
                            condition: resolverValueNode('resolveIsNonFungible', { dependsOn: [argumentValueNode('tokenStandard')] }),
                            ifTrue: pdaValueNode('masterEdition'),
                        }),
                    },
                },
                arguments: { tokenStandard: { type: definedTypeLinkNode('tokenStandard') } },
            },
        }),
    );
    return root;
}

const transferInput = (tokenStandard, extra = {}) => ({
    instruction: 'transfer',
    feePayer: OWNER,
    accounts: { token: TOKEN_ACC, tokenOwner: OWNER, destination: DEST_TOKEN, destinationOwner: DEST_OWNER, mint: MINT, ...extra },
    args: { tokenStandard, transferArgs: { __kind: 'V1', amount: 1, authorizationData: null } },
});

test('conditionalValueNode: Token Metadata transfer of a programmable NFT gets edition + token record PDAs', async () => {
    const root = tokenMetadataWithCodamaConfig();
    const ix = root.program.instructions.find(i => i.name === 'transfer');
    assert.equal(ix.extraArguments[0].name, 'tokenStandard');
    // The extra argument is part of the tool schema even though it is not encoded in the instruction data.
    const tool = getToolDefinitions(root).tools.find(t => t.name === 'ix_transfer');
    assert.ok(tool.inputSchema.properties.args.properties.tokenStandard);

    const rt = new ProgramRuntime(root);
    const b = await rt.buildInstruction(transferInput('ProgrammableNonFungible'));
    const tm = enc.encode(TM);
    const m = enc.encode(MINT);
    assert.equal(b.resolvedAccounts.metadata, await pda(TM, [utf8('metadata'), tm, m]));
    assert.equal(b.resolvedAccounts.edition, await pda(TM, [utf8('metadata'), tm, m, utf8('edition')]));
    assert.equal(b.resolvedAccounts.ownerTokenRecord, await pda(TM, [utf8('metadata'), tm, m, utf8('token_record'), enc.encode(TOKEN_ACC)]));
    assert.equal(b.resolvedAccounts.destinationTokenRecord, await pda(TM, [utf8('metadata'), tm, m, utf8('token_record'), enc.encode(DEST_TOKEN)]));
    assert.equal(b.resolvedAccounts.authorizationRulesProgram, undefined); // no authorizationRules account → condition false, no ifFalse
    assert.ok(b.defaultedAccounts.includes('edition') && b.defaultedAccounts.includes('destinationTokenRecord'));
    // tokenStandard is an extra argument: not in the data (1-byte discriminator 49 + V1 + u64 + None).
    assert.deepEqual([...b.instruction.data], [49, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
});

test('conditionalValueNode: a plain NFT leaves the pNFT accounts out (program-id placeholders); an account condition picks the rules program', async () => {
    const rt = new ProgramRuntime(tokenMetadataWithCodamaConfig());
    const b = await rt.buildInstruction(transferInput('NonFungible'));
    assert.equal(b.resolvedAccounts.edition, undefined);
    assert.equal(b.resolvedAccounts.ownerTokenRecord, undefined);
    const ix = rt.instructionNode('transfer');
    const idx = name => ix.accounts.findIndex(a => a.name === name);
    assert.equal(String(b.instruction.accounts[idx('edition')].address), TM); // optionalAccountStrategy "programId"
    const rules = '5DTmMFdnLpd1xAqjsbDjzE1Ak9WQgeWy5cGxoRbn6Nf6';
    const withRules = await rt.buildInstruction(transferInput('ProgrammableNonFungible', { authorizationRules: rules }));
    assert.equal(withRules.resolvedAccounts.authorizationRulesProgram, AUTH_RULES_PROGRAM);
    // Round trip: the instruction we built decodes back to the same name, arguments and accounts.
    const d = rt.decodeInstruction(withRules.instruction.data, withRules.instruction.accounts.map(a => String(a.address)));
    assert.equal(d.instruction, 'transfer');
    assert.equal(d.args.transferArgs.__kind, 'V1');
    assert.equal(d.args.transferArgs.amount, 1n);
    assert.equal(d.accounts.authorizationRules, rules);
    assert.equal(d.accounts.edition, withRules.resolvedAccounts.edition);
});

test('conditionalValueNode on a client resolver: the account is left out with a warning, or used when given', async () => {
    const rt = new ProgramRuntime(tokenMetadataWithCodamaConfig());
    const ix = rt.instructionNode('mint');
    const accounts = {};
    for (const a of ix.accounts) if (!a.isOptional && !a.defaultValue) accounts[a.name] = OWNER;
    const out = await rt.buildInstruction({ instruction: 'mint', feePayer: OWNER, accounts, args: { tokenStandard: 'NonFungible', mintArgs: { __kind: 'V1', amount: 1, authorizationData: null } } });
    assert.equal(out.resolvedAccounts.masterEdition, undefined);
    assert.match(out.warnings.join(' '), /masterEdition.*resolveIsNonFungible/);
    const given = await rt.buildInstruction({ instruction: 'mint', feePayer: OWNER, accounts: { ...accounts, masterEdition: DEST_TOKEN }, args: { tokenStandard: 'NonFungible', mintArgs: { __kind: 'V1', amount: 1, authorizationData: null } } });
    assert.equal(given.resolvedAccounts.masterEdition, DEST_TOKEN);
    assert.equal(given.warnings.length, 0);
});

test('accountBumpValueNode: Address Lookup Table createLookupTable derives the table PDA and passes its bump', async () => {
    const rt = new ProgramRuntime(fixture('address-lookup-table'));
    const b = await rt.buildInstruction({ instruction: 'createLookupTable', feePayer: OWNER, args: { recentSlot: 123456789 } });
    const slot = new Uint8Array(8);
    new DataView(slot.buffer).setBigUint64(0, 123456789n, true);
    const [table, bump] = await getProgramDerivedAddress({ programAddress: address('AddressLookupTab1e1111111111111111111111111'), seeds: [enc.encode(OWNER), slot] });
    assert.equal(b.resolvedAccounts.address, table);
    assert.equal(b.instruction.data.length, 4 + 8 + 1); // u32 discriminator, u64 slot, u8 bump
    assert.equal(b.instruction.data[12], bump);
    // Given explicitly, the address still gets the right bump (derived and checked).
    const given = await rt.buildInstruction({ instruction: 'createLookupTable', feePayer: OWNER, accounts: { address: table }, args: { recentSlot: '123456789' } });
    assert.equal(given.instruction.data[12], bump);
});

// ------------------------------------------------------------------ decoding real mainnet transactions

const txFixture = prefix => {
    const dir = join(PKG_ROOT, 'test/fixtures/tx');
    return JSON.parse(readFileSync(join(dir, readdirSync(dir).find(f => f.startsWith(prefix))), 'utf8'));
};
const rpcReturning = tx => {
    const calls = [];
    return { calls, getTransaction: (...params) => ({ send: async () => (calls.push(params), tx) }) };
};
const dexServer = rpc =>
    new McpRuntime(mergeRootNodes(['anchor-dlmm', 'anchor-raydium-cpmm', 'token', 'token-2022', 'system', 'compute-budget'].map(fixture)), { rpc });

test('get_transaction: a Raydium CPMM swap (mainnet) decodes instructions, inner transfers, the SwapEvent and balance changes', async () => {
    const tx = txFixture('2L5Xs2');
    const rpc = rpcReturning(tx);
    const r = await dexServer(rpc).getTransaction(tx.transaction.signatures[0]);
    assert.equal(rpc.calls[0][1].maxSupportedTransactionVersion, 1);
    assert.equal(r.status, 'success');
    assert.deepEqual(r.instructions.map(i => i.instruction), ['setComputeUnitLimit', 'setComputeUnitPrice', 'createAssociatedTokenIdempotent', 'swapBaseInput']);
    const swap = r.instructions[3];
    assert.equal(swap.program, 'raydiumCpSwap');
    assert.equal(swap.args.amountIn, 18996162177n);
    assert.equal(swap.accounts.outputTokenMint, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    assert.deepEqual(swap.inner.map(i => `${i.program}.${i.instruction}`), ['token.transferChecked', 'token.transferChecked']);
    assert.equal(r.events.length, 1);
    const ev = r.events[0];
    assert.equal(ev.event, 'swapEvent');
    assert.equal(ev.source, 'log');
    assert.equal(ev.instructionIndex, 3);
    assert.equal(ev.data.inputAmount, 18996162177n);
    assert.equal(ev.data.outputAmount, 10990528n);
    assert.equal(ev.data.poolId, swap.accounts.poolState);
    const usdc = r.tokenBalanceChanges.find(c => c.owner === r.feePayer && c.mint === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    assert.equal(usdc.change, String(ev.data.outputAmount)); // the event and the balances agree
    assert.deepEqual(r.undecodedPrograms, []);
});

test('get_transaction: a Jupiter route (v0 + lookup tables) through Meteora DLMM and Raydium CPMM: inner swaps and event CPIs', async () => {
    const tx = txFixture('iRi4X');
    const r = await dexServer(rpcReturning(tx)).getTransaction(tx.transaction.signatures[0]);
    assert.equal(r.version, 0);
    assert.ok(r.undecodedPrograms.includes('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'));
    const route = r.instructions[4];
    assert.equal(route.decoded, false); // Jupiter is not one of this server's programs...
    const inner = route.inner.filter(i => i.decoded);
    const dlmmSwap = inner.find(i => i.program === 'lbClmm' && i.instruction === 'swap');
    assert.ok(dlmmSwap, '...but the DLMM swap inside it is decoded');
    assert.ok(dlmmSwap.accounts.lbPair); // accounts come from the lookup tables (loadedAddresses)
    assert.ok(inner.some(i => i.program === 'raydiumCpSwap' && i.instruction === 'swapBaseInput'));
    assert.ok(inner.some(i => i.program === 'token2022' && i.instruction === 'transferChecked'));
    const cpiEvents = r.events.filter(e => e.source === 'cpi');
    assert.deepEqual(cpiEvents.map(e => e.event).sort(), ['swap', 'swap2Evt']);
    const dlmmEv = cpiEvents.find(e => e.event === 'swap');
    assert.equal(dlmmEv.data.lbPair, dlmmSwap.accounts.lbPair);
    assert.equal(dlmmEv.data.amountIn, dlmmSwap.args.amountIn);
    const cpmmEv = r.events.find(e => e.source === 'log' && e.event === 'swapEvent');
    assert.ok(cpmmEv.data.outputTransferFee > 0n); // Token-2022 transfer-fee output mint
});

test('events: Anchor "Program data:" logs are attributed to the program on top of the invoke stack', () => {
    const rt = dexServer({});
    const cpmm = rt.get('raydiumCpSwap');
    const ev = cpmm.program.events.find(e => e.name === 'lpChangeEvent');
    assert.ok(ev);
    const tx = txFixture('2L5Xs2');
    const line = tx.meta.logMessages.find(l => l.startsWith('Program data: '));
    // Same bytes, emitted while another (unknown) program is on top: not decoded.
    const logs = ['Program Unknown1111111111111111111111111111111 invoke [1]', line, 'Program Unknown1111111111111111111111111111111 success'];
    assert.equal(rt.decodeLogs(logs).length, 0);
    const ok = ['Program CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C invoke [1]', 'Program X invoke [2]', 'Program X success', line, 'Program CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C success'];
    assert.equal(rt.decodeLogs(ok)[0].event, 'swapEvent');
    assert.deepEqual([...ANCHOR_EVENT_IX_TAG], [0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d]);
});

test('get_transaction: not found, and a failed transaction mapped to the IDL error', async () => {
    const nf = await dexServer(rpcReturning(null)).getTransaction('5'.repeat(88));
    assert.equal(nf.found, false);
    const tx = structuredClone(txFixture('2L5Xs2'));
    tx.meta.err = { InstructionError: [3, { Custom: 6005 }] };
    tx.meta.logMessages = [
        'Program CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C invoke [1]',
        'Program CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C failed: custom program error: 0x1775',
    ];
    const r = await dexServer(rpcReturning(tx)).getTransaction(tx.transaction.signatures[0]);
    assert.equal(r.status, 'failed');
    const cpmmErr = fixture('anchor-raydium-cpmm').program.errors.find(e => e.code === 6005);
    assert.ok(r.error.startsWith(`raydiumCpSwap: ${cpmmErr.name} (6005)`), r.error);
});

test('get_transaction falls back to maxSupportedTransactionVersion 0 for nodes that reject 1', async () => {
    const tx = txFixture('2L5Xs2');
    const seen = [];
    const rpc = {
        getTransaction: (_sig, opts) => ({
            send: async () => {
                seen.push(opts.maxSupportedTransactionVersion);
                if (opts.maxSupportedTransactionVersion === 1) throw new Error('Invalid params');
                return tx;
            },
        }),
    };
    const r = await dexServer(rpc).getTransaction(tx.transaction.signatures[0]);
    assert.deepEqual(seen, [1, 0]);
    assert.equal(r.found, true);
});

test('build_transaction: events emitted during simulation are decoded next to the logs', async () => {
    const line = txFixture('2L5Xs2').meta.logMessages.find(l => l.startsWith('Program data: '));
    const logs = ['Program CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C invoke [1]', line, 'Program CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C success'];
    const rpc = {
        getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 100n } }) }),
        simulateTransaction: () => ({ send: async () => ({ value: { err: null, logs, unitsConsumed: 1000n } }) }),
    };
    const r = await dexServer(rpc).buildTransaction({ feePayer: OWNER, program: 'system', instruction: 'transferSol', accounts: { source: OWNER, destination: DEST_OWNER }, args: { amount: 1 } });
    assert.equal(r.simulation.events.length, 1);
    assert.equal(r.simulation.events[0].event, 'swapEvent');
    assert.equal(r.simulation.events[0].program, 'raydiumCpSwap');
});
