// Offline unit tests: rendering on real public IDLs + runtime encoding/decoding/PDA resolution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { visit } from '@codama/visitors-core';
import { getProgramDerivedAddress, getBase58Encoder, getBase58Decoder, address } from '@solana/kit';
import { createHash } from 'node:crypto';
import { getRenderMap, getToolDefinitions, loadRootNode, renderVisitor, typeToJsonSchema } from '../dist/index.js';
import { ProgramRuntime } from '../template/runtime.ts';
import { PKG_ROOT } from './e2e-helpers.mjs';

const fixture = name => JSON.parse(readFileSync(join(PKG_ROOT, 'test/fixtures', name + '.json'), 'utf8'));
const FIXTURES = {
    system: { ix: 14, accounts: 1 },
    token: { ix: 28, accounts: 3, extraIx: 3 }, // + associatedToken
    'token-2022': { ix: 100, accounts: 3, extraIx: 3 },
    'anchor-dlmm': { ix: 76, accounts: 12 },
    'anchor-squads-v4': { ix: 36, accounts: 9 },
};

for (const [name, expected] of Object.entries(FIXTURES)) {
    test(`renders a server for ${name}`, () => {
        const root = loadRootNode(fixture(name));
        assert.equal(root.program.instructions.length, expected.ix);
        assert.equal(root.program.accounts.length, expected.accounts);
        const map = getRenderMap(root);
        for (const f of ['package.json', 'tsconfig.json', 'idl.json', 'src/index.ts', 'src/runtime.ts', 'src/tools.ts', 'README.md'])
            assert.ok(map.has(f), `missing ${f}`);
        const { tools, instructionTools } = getToolDefinitions(root);
        const ixCount = expected.ix + (expected.extraIx ?? 0);
        assert.equal(tools.length, 4 + ixCount);
        assert.equal(Object.keys(instructionTools).length, ixCount);
        const names = new Set();
        for (const t of tools) {
            assert.match(t.name, /^[a-zA-Z0-9_-]{1,64}$/);
            assert.ok(!names.has(t.name), `duplicate tool ${t.name}`);
            names.add(t.name);
            assert.equal(t.inputSchema.type, 'object');
            JSON.stringify(t.inputSchema); // serialisable, no cycles
        }
        assert.ok(!map.get('src/index.ts').content.includes('__PROGRAM_NAME__'));
        const pkg = JSON.parse(map.get('package.json').content);
        assert.equal(pkg.license, 'MIT');
    });
}

test('--no-instruction-tools keeps only the generic tools', () => {
    const { tools } = getToolDefinitions(loadRootNode(fixture('token')), { instructionTools: false });
    assert.deepEqual(tools.map(t => t.name), ['describe_program', 'fetch_account', 'find_accounts', 'build_transaction']);
});

test('instruction schema: transferSol', () => {
    const { tools } = getToolDefinitions(loadRootNode(fixture('system')));
    const t = tools.find(t => t.name === 'ix_transfer_sol');
    assert.deepEqual(t.inputSchema.required, ['feePayer', 'accounts', 'args']);
    assert.deepEqual(t.inputSchema.properties.accounts.required, ['source', 'destination']);
    assert.deepEqual(Object.keys(t.inputSchema.properties.args.properties), ['amount']); // discriminator omitted
    assert.deepEqual(t.inputSchema.properties.args.properties.amount.type, ['string', 'integer']);
});

test('JSON schema of option/enum/struct', () => {
    const program = { definedTypes: [] };
    assert.deepEqual(typeToJsonSchema({ kind: 'enumTypeNode', variants: [{ kind: 'enumEmptyVariantTypeNode', name: 'mintTokens' }] }, program), {
        type: 'string',
        enum: ['MintTokens'],
    });
    const opt = typeToJsonSchema({ kind: 'optionTypeNode', item: { kind: 'publicKeyTypeNode' } }, program);
    assert.equal(opt.anyOf[0].type, 'null');
});

test('renderVisitor writes a project that type-checks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'codama-mcp-'));
    visit(loadRootNode(fixture('system')), renderVisitor(dir));
    symlinkSync(join(PKG_ROOT, 'node_modules'), join(dir, 'node_modules'));
    execFileSync(process.execPath, [join(PKG_ROOT, 'node_modules/typescript/bin/tsc'), '-p', join(dir, 'tsconfig.json'), '--noEmit'], { stdio: 'inherit' });
});

test('runtime encodes system transferSol data', async () => {
    const rt = new ProgramRuntime(loadRootNode(fixture('system')));
    const payer = '2UWuPRCUZHgDt4PdiarRx8YPBD5gUMaVA5EcPeg1sVzL';
    const b = await rt.buildInstruction({ instruction: 'transferSol', feePayer: payer, accounts: { source: payer, destination: '11111111111111111111111111111112' }, args: { amount: '1000' } });
    assert.equal(Buffer.from(b.instruction.data).toString('hex'), '02000000e803000000000000');
    assert.deepEqual(b.instruction.accounts.map(a => a.role), [3, 1]); // writable signer, writable
});

test('runtime resolves defaults: identity, publicKey, and an ATA PDA', async () => {
    const tokenRoot = loadRootNode(fixture('token'));
    const rt = new ProgramRuntime(tokenRoot);
    const owner = '2UWuPRCUZHgDt4PdiarRx8YPBD5gUMaVA5EcPeg1sVzL';
    const t = await rt.buildInstruction({ instruction: 'transfer', feePayer: owner, accounts: { source: owner, destination: owner }, args: { amount: 5 } });
    assert.equal(t.resolvedAccounts.authority, owner);
    assert.ok(t.defaultedAccounts.includes('authority'));

    const ata = new ProgramRuntime(loadRootNode(fixture('token'), 'associatedToken'));
    const mint = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
    const ixName = ata.program.instructions[0].name;
    const b = await ata.buildInstruction({ instruction: ixName, feePayer: owner, accounts: { mint, owner } });
    const enc = getBase58Encoder();
    const [expected] = await getProgramDerivedAddress({
        programAddress: address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'),
        seeds: [enc.encode(owner), enc.encode('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'), enc.encode(mint)],
    });
    assert.equal(b.resolvedAccounts.ata, expected);
});

test('runtime: Anchor discriminator filter and decode round trip', () => {
    const rt = new ProgramRuntime(loadRootNode(fixture('anchor-dlmm')));
    const acc = rt.accountNode('lbPair');
    const [f] = rt.discriminatorFilters(acc);
    const disc = createHash('sha256').update('account:LbPair').digest().subarray(0, 8);
    assert.equal(f.memcmp.bytes, getBase58Decoder().decode(disc));
    assert.equal(f.memcmp.offset, 0n);
    const tokenX = rt.fieldOffset(acc, 'tokenXMint');
    assert.ok(tokenX.offset > 8);

    const token = new ProgramRuntime(loadRootNode(fixture('token')));
    const mint = token.accountNode('mint');
    const value = token.normalize(mint.data, { mintAuthority: null, supply: '18287918796258161695', decimals: 6, isInitialized: true, freezeAuthority: '11111111111111111111111111111112' });
    const bytes = token.codecFor(mint).encode(value);
    assert.equal(bytes.length, 82);
    assert.equal(token.identifyAccount(bytes).name, 'mint');
    const back = token.decodeAccount(mint, bytes);
    assert.equal(back.supply, 18287918796258161695n);
    assert.equal(back.mintAuthority.__option, 'None');
});
