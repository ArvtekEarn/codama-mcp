// End-to-end: generate servers, start them over stdio with the official MCP SDK client, talk to a real Solana
// validator: by default a local solana-test-validator started by scripts/test-validator.sh (CI does this).
// Skipped when CODAMA_MCP_OFFLINE=1. RPC: SOLANA_RPC_URL (default http://127.0.0.1:8899).
// The test itself (never the server) signs some of the returned transactions with throwaway keys and sends them,
// to prove the unsigned transactions are valid as built.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { visit } from '@codama/visitors-core';
import { generateKeyPairSigner, getBase64Encoder, getTransactionDecoder, signTransaction, getBase64EncodedWireTransaction } from '@solana/kit';
import { loadRootNode, mergeRootNodes, renderVisitor } from '../dist/index.js';
import { startServer, call, rpc, PKG_ROOT } from './e2e-helpers.mjs';

const offline = process.env.CODAMA_MCP_OFFLINE === '1';
const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const idl = name => loadRootNode(JSON.parse(readFileSync(join(PKG_ROOT, 'test/fixtures', name + '.json'), 'utf8')));
const gen = (name, root) => {
    const dir = mkdtempSync(join(tmpdir(), `codama-mcp-${name}-`));
    visit(root, renderVisitor(dir));
    return dir;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clients = {};
let payer;

async function fundedSigner() {
    const s = await generateKeyPairSigner();
    const sig = await rpc('requestAirdrop', [s.address, 2_000_000_000]);
    for (let i = 0; i < 60; i++) {
        const st = (await rpc('getSignatureStatuses', [[sig]])).value[0];
        if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') return s;
        await sleep(500);
    }
    throw new Error('airdrop not confirmed');
}

/** Sign a server-built unsigned transaction with throwaway test keys and send it; wait for confirmation. */
async function signAndSend(b64, signers) {
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
    const signed = await signTransaction(signers.map(s => s.keyPair), tx);
    const sig = await rpc('sendTransaction', [getBase64EncodedWireTransaction(signed), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
    for (let i = 0; i < 60; i++) {
        const st = (await rpc('getSignatureStatuses', [[sig]])).value[0];
        if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') {
            assert.equal(st.err, null, JSON.stringify(st.err));
            return sig;
        }
        await sleep(500);
    }
    throw new Error('transaction not confirmed');
}

before(async () => {
    if (offline) return;
    // Two servers only (keeps memory low next to the validator): System + SPL Token + Associated Token + Token-2022 +
    // Address Lookup Table in one, Meteora DLMM (Anchor) in the other.
    clients.dlmm = await startServer(gen('dlmm', idl('anchor-dlmm')));
    clients.multi = await startServer(gen('multi', mergeRootNodes([idl('system'), idl('token'), idl('token-2022'), idl('address-lookup-table')])));
    payer = await fundedSigner();
});
after(async () => {
    for (const c of Object.values(clients)) await c.close();
});

test('system + token server: list tools, build + simulate an unsigned SOL transfer, then (test-side) sign and send it', { skip: offline }, async () => {
    const c = clients.multi;
    const { tools } = await c.listTools();
    assert.equal(tools.length, 5 + 14 + 28 + 3 + 100 + 5); // generic + System + Token + Associated Token + Token-2022 + ALT instructions
    const info = await call(c, 'describe_program', {});
    assert.equal(info.address, '11111111111111111111111111111111');
    assert.deepEqual(info.otherPrograms.map(p => p.name), ['token', 'associatedToken', 'token2022', 'addressLookupTable']);
    const dest = (await generateKeyPairSigner()).address;
    const r = await call(c, 'ix_transfer_sol', { feePayer: payer.address, accounts: { source: payer.address, destination: dest }, args: { amount: '1000000' } });
    assert.equal(r.unsigned, true);
    assert.equal(r.simulation.err, null, JSON.stringify(r.simulation));
    assert.ok(r.simulation.logs.some(l => l.includes('success')));
    const raw = Buffer.from(r.transactionBase64, 'base64');
    assert.equal(raw[0], 1); // one signature slot
    assert.ok(raw.subarray(1, 65).every(b => b === 0)); // ... left empty: never signed
    await signAndSend(r.transactionBase64, [payer]);
    assert.equal(Number((await rpc('getBalance', [dest, { commitment: 'confirmed' }])).value), 1_000_000);
});

test('priority fee + CU limit from simulation on a real validator', { skip: offline }, async () => {
    const r = await call(clients.multi, 'ix_transfer_sol', {
        feePayer: payer.address,
        computeUnitPrice: 'auto',
        accounts: { source: payer.address, destination: SOL },
        args: { amount: 1 },
    });
    assert.equal(r.simulation.err, null, JSON.stringify(r.simulation));
    assert.equal(r.computeBudget.limitSource, 'auto: units consumed in simulation + 10%');
    assert.ok(r.computeBudget.computeUnitLimit > 150 && r.computeBudget.computeUnitLimit < 5000, String(r.computeBudget.computeUnitLimit));
    assert.ok(r.simulation.unitsConsumed <= r.computeBudget.computeUnitLimit);
    assert.match(r.computeBudget.priceSource, /75th percentile/);
    const fixed = await call(clients.multi, 'build_transaction', {
        instruction: 'transferSol', feePayer: payer.address, computeUnitPrice: 2_000_000, computeUnitLimit: 1000,
        accounts: { source: payer.address, destination: SOL }, args: { amount: 1 },
    });
    assert.equal(fixed.simulation.err, null);
    assert.equal(fixed.estimatedFeeLamports, String(5000 + 2000));
});

test('multi-program + multi-instruction: create a mint, its ATA and mint tokens in one transaction', { skip: offline }, async () => {
    const c = clients.multi;
    const mint = await generateKeyPairSigner();
    const rent = await rpc('getMinimumBalanceForRentExemption', [82]);
    const r = await call(c, 'build_transaction', {
        feePayer: payer.address,
        computeUnitPrice: 1000,
        instructions: [
            { program: 'system', instruction: 'createAccount', accounts: { newAccount: mint.address }, args: { lamports: rent, space: 82, programAddress: TOKEN } },
            { program: 'token', instruction: 'initializeMint2', accounts: { mint: mint.address }, args: { decimals: 6, mintAuthority: payer.address, freezeAuthority: null } },
            { program: 'associatedToken', instruction: 'createAssociatedTokenIdempotent', accounts: { owner: payer.address, mint: mint.address } },
            { program: 'token', instruction: 'mintTo', accounts: { mint: mint.address, token: '__ATA__', mintAuthority: payer.address }, args: { amount: '1234500' } },
        ],
    }).catch(e => e);
    // The ATA address is derived by the server in instruction 3; first ask for it, then use it in mintTo.
    const ata = (await call(c, 'build_transaction', { feePayer: payer.address, program: 'associatedToken', instruction: 'createAssociatedTokenIdempotent', accounts: { owner: payer.address, mint: mint.address }, simulate: false })).resolvedAccounts.ata;
    assert.ok(r instanceof Error); // '__ATA__' is not an address: errors name the instruction
    assert.match(r.message, /instructions\[3\] \(token\.mintTo\)/);
    const tx = await call(c, 'build_transaction', {
        feePayer: payer.address,
        computeUnitPrice: 1000,
        instructions: [
            { program: 'system', instruction: 'createAccount', accounts: { newAccount: mint.address }, args: { lamports: rent, space: 82, programAddress: TOKEN } },
            { program: 'token', instruction: 'initializeMint2', accounts: { mint: mint.address }, args: { decimals: 6, mintAuthority: payer.address, freezeAuthority: null } },
            { program: 'associatedToken', instruction: 'createAssociatedTokenIdempotent', accounts: { owner: payer.address, mint: mint.address } },
            { program: 'token', instruction: 'mintTo', accounts: { mint: mint.address, token: ata, mintAuthority: payer.address }, args: { amount: '1234500' } },
        ],
    });
    assert.equal(tx.simulation.err, null, JSON.stringify(tx.simulation, null, 1));
    assert.equal(tx.instructions.length, 4);
    assert.ok(tx.requiredSigners.some(s => s.includes(mint.address)));
    assert.ok(tx.computeBudget.computeUnitLimit < 200_000);
    await signAndSend(tx.transactionBase64, [payer, mint]);
    const acc = await call(c, 'fetch_account', { address: ata });
    assert.equal(acc.accountType, 'token');
    assert.equal(acc.data.amount, '1234500');
    assert.equal(acc.data.mint, mint.address);
    const m = await call(c, 'fetch_account', { address: mint.address });
    assert.equal(m.accountType, 'mint');
    assert.equal(m.data.supply, '1234500');
});

test('token: fetch and decode the USDC mint (mainnet copy loaded in the validator)', { skip: offline }, async () => {
    const r = await call(clients.multi, 'fetch_account', { address: USDC });
    assert.equal(r.accountType, 'mint');
    assert.equal(r.data.decimals, 6);
    assert.equal(r.data.isInitialized, true);
});

test('anchor (Meteora DLMM): find + filter + decode lbPair accounts', { skip: offline }, async () => {
    const c = clients.dlmm;
    const r = await call(c, 'find_accounts', { accountType: 'lbPair', limit: 10 });
    assert.ok(r.total >= 3, String(r.total));
    const pair = r.accounts[0];
    const one = await call(c, 'fetch_account', { address: pair.address });
    assert.equal(one.accountType, 'lbPair');
    const filtered = await call(c, 'find_accounts', { accountType: 'lbPair', where: { tokenXMint: SOL, tokenYMint: USDC }, limit: 50 });
    assert.ok(filtered.total >= 3 && filtered.total <= r.total);
    assert.ok(filtered.accounts.every(a => a.data.tokenXMint === SOL && a.data.tokenYMint === USDC));
    const none = await call(c, 'find_accounts', { accountType: 'lbPair', where: { tokenYMint: SOL }, limit: 5 });
    assert.equal(none.total, 0);
});

test('errors come back as MCP tool errors, not crashes', { skip: offline }, async () => {
    const res = await clients.multi.callTool({ name: 'ix_transfer_sol', arguments: { feePayer: '11111111111111111111111111111112', accounts: {}, args: { amount: 1 } } });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Missing accounts/);
});

const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

test('Token-2022 extension flow: transfer-fee mint, mint to an ATA, transferCheckedWithFee; then get_transaction decodes it', { skip: offline }, async () => {
    const c = clients.multi;
    const mint = await generateKeyPairSigner();
    const dest = await generateKeyPairSigner();
    const space = 82 + 83 + 1 + 4 + 108; // base mint padded to 165, account type, TLV header, TransferFeeConfig
    const rent = await rpc('getMinimumBalanceForRentExemption', [space]);
    const ataOf = async owner => (await call(c, 'build_transaction', { feePayer: payer.address, program: 'associatedToken', instruction: 'createAssociatedTokenIdempotent', accounts: { owner, mint: mint.address, tokenProgram: TOKEN_2022 }, simulate: false })).resolvedAccounts.ata;
    const [srcAta, destAta] = [await ataOf(payer.address), await ataOf(dest.address)];
    const setup = await call(c, 'build_transaction', {
        feePayer: payer.address,
        instructions: [
            { program: 'system', instruction: 'createAccount', accounts: { newAccount: mint.address }, args: { lamports: rent, space, programAddress: TOKEN_2022 } },
            { program: 'token2022', instruction: 'initializeTransferFeeConfig', accounts: { mint: mint.address }, args: { transferFeeConfigAuthority: payer.address, withdrawWithheldAuthority: payer.address, transferFeeBasisPoints: 100, maximumFee: '5000000' } },
            { program: 'token2022', instruction: 'initializeMint2', accounts: { mint: mint.address }, args: { decimals: 6, mintAuthority: payer.address, freezeAuthority: null } },
            { program: 'associatedToken', instruction: 'createAssociatedTokenIdempotent', accounts: { owner: payer.address, mint: mint.address, tokenProgram: TOKEN_2022 } },
            { program: 'token2022', instruction: 'mintTo', accounts: { mint: mint.address, token: srcAta, mintAuthority: payer.address }, args: { amount: '1000000000' } },
        ],
    });
    assert.equal(setup.simulation.err, null, JSON.stringify(setup.simulation, null, 1));
    await signAndSend(setup.transactionBase64, [payer, mint]);
    const m = await call(c, 'fetch_account', { address: mint.address });
    assert.equal(m.owner, TOKEN_2022);
    assert.equal(m.accountType, 'mint'); // 278 bytes: identified by the Token-2022 AccountType byte
    const feeExt = m.data.extensions.value.find(e => e.__kind === 'TransferFeeConfig');
    assert.ok(feeExt, JSON.stringify(m.data.extensions));
    assert.equal(feeExt.newerTransferFee.transferFeeBasisPoints, 100);

    const transfer = await call(c, 'build_transaction', {
        feePayer: payer.address,
        instructions: [
            { program: 'associatedToken', instruction: 'createAssociatedTokenIdempotent', accounts: { owner: dest.address, mint: mint.address, tokenProgram: TOKEN_2022 } },
            { program: 'token2022', instruction: 'transferCheckedWithFee', accounts: { source: srcAta, mint: mint.address, destination: destAta }, args: { amount: '100000000', decimals: 6, fee: '1000000' } },
        ],
    });
    assert.equal(transfer.simulation.err, null, JSON.stringify(transfer.simulation, null, 1));
    const sig = await signAndSend(transfer.transactionBase64, [payer]);
    const d = await call(c, 'fetch_account', { address: destAta });
    assert.equal(d.data.amount, String(100_000_000 - 1_000_000));
    assert.equal(d.data.extensions.value.find(e => e.__kind === 'TransferFeeAmount').withheldAmount, '1000000');

    const tx = await call(c, 'get_transaction', { signature: sig });
    assert.equal(tx.status, 'success');
    assert.deepEqual(tx.instructions.map(i => `${i.program}.${i.instruction}`), ['associatedToken.createAssociatedTokenIdempotent', 'token2022.transferCheckedWithFee']);
    const t = tx.instructions[1];
    assert.equal(t.args.fee, '1000000');
    assert.equal(t.accounts.destination, destAta);
    assert.equal(t.accounts.authority, payer.address);
    assert.ok(tx.instructions[0].inner.some(i => i.program === 'token2022' && i.instruction === 'initializeAccount3'));
    assert.equal(tx.tokenBalanceChanges.find(x => x.account === destAta).change, '99000000');
    assert.equal(tx.logs, undefined); // only with includeLogs
});

test('Address Lookup Table: create (PDA + bump defaults) and extend a table, decode it, and read the creation back with get_transaction', { skip: offline }, async () => {
    const c = clients.multi;
    const recentSlot = Number(await rpc('getSlot', [{ commitment: 'finalized' }]));
    const create = await call(c, 'build_transaction', { feePayer: payer.address, program: 'addressLookupTable', instruction: 'createLookupTable', args: { recentSlot } });
    assert.equal(create.simulation.err, null, JSON.stringify(create.simulation, null, 1));
    assert.deepEqual(create.defaultedAccounts.sort(), ['address', 'authority', 'payer', 'systemProgram']);
    const table = create.resolvedAccounts.address;
    const sig = await signAndSend(create.transactionBase64, [payer]);
    const extend = await call(c, 'ix_address_lookup_table_extend_lookup_table', { feePayer: payer.address, accounts: { address: table }, args: { addresses: [USDC, TOKEN, TOKEN_2022] } });
    assert.equal(extend.simulation.err, null, JSON.stringify(extend.simulation, null, 1));
    await signAndSend(extend.transactionBase64, [payer]);
    const acc = await call(c, 'fetch_account', { address: table });
    assert.equal(acc.accountType, 'addressLookupTable');
    assert.deepEqual(acc.data.addresses, [USDC, TOKEN, TOKEN_2022]);
    assert.equal(acc.data.authority?.value ?? acc.data.authority, payer.address);
    const tx = await call(c, 'get_transaction', { signature: sig, includeLogs: true });
    const ix = tx.instructions.find(i => i.program === 'addressLookupTable');
    assert.equal(ix.instruction, 'createLookupTable');
    assert.equal(ix.accounts.address, table);
    assert.equal(ix.args.recentSlot, String(recentSlot));
    assert.equal(typeof ix.args.bump, 'number');
    assert.ok(tx.logs.length > 0);
});
