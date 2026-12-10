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
    // v0.3: 8 more real IDLs (13 total)
    'shank-mpl-core': { ix: 42, accounts: 6 }, // Metaplex Core (Shank)
    'shank-mpl-token-metadata': { ix: 58, accounts: 14 }, // Metaplex Token Metadata (Shank)
    'anchor-raydium-cpmm': { ix: 14, accounts: 4, events: 2 },
    'anchor-raydium-clmm': { ix: 34, accounts: 12, events: 15 },
    stake: { ix: 17, accounts: 1 }, // solana-program/stake (Codama)
    'address-lookup-table': { ix: 5, accounts: 1 },
    'compute-budget': { ix: 5, accounts: 0 },
    memo: { ix: 1, accounts: 0 },
    // Metaplex Agent Registry (mpl-agent, Shank; identity uses `fixedSizeOption`)
    'shank-mpl-agent-identity': { ix: 2, accounts: 2 },
    'shank-mpl-agent-reputation': { ix: 1, accounts: 1 },
    'shank-mpl-agent-tools': { ix: 7, accounts: 2 },
    'shank-mpl-agent-validation': { ix: 1, accounts: 1 },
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
        assert.equal(root.program.events?.length ?? 0, expected.events ?? (name === 'anchor-dlmm' ? 30 : 0));
        const generic = ['describe_program', 'fetch_account', ...(expected.accounts ? ['find_accounts'] : []), 'build_transaction', 'get_transaction'];
        assert.deepEqual(tools.slice(0, generic.length).map(t => t.name).sort(), generic.sort());
        assert.equal(tools.length, generic.length + ixCount);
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
    assert.deepEqual(tools.map(t => t.name), ['describe_program', 'fetch_account', 'find_accounts', 'build_transaction', 'get_transaction']);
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

test('Shank fixedSizeOption → zeroableOptionTypeNode (mpl-agent identity): sizes, schema, round trip, where filter', () => {
    const root = loadRootNode(fixture('shank-mpl-agent-identity'));
    assert.ok(!JSON.stringify(root).includes('codamaMcpFixedSizeOption'), 'placeholder types removed');
    const rt = new ProgramRuntime(root);
    const acc = rt.accountNode('agentIdentityV2');
    const field = acc.data.fields.find(f => f.name === 'agentToken');
    assert.equal(field.type.kind, 'zeroableOptionTypeNode');
    assert.equal(field.type.item.kind, 'publicKeyTypeNode');
    assert.equal(field.type.zeroValue.value.data, '00'.repeat(32));
    assert.deepEqual(typeToJsonSchema(field.type, root.program).anyOf.map(s => s.type), ['null', 'string']);
    assert.equal(rt.codecFor(acc).fixedSize, 104);
    const asset = '5PJrne2JnWqCwXLtXfmKPjSMrLbbQWV15qghpg6JkwwH';
    const token = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const base = { key: { __kind: 'AgentIdentityV2' }, bump: 255, padding: 'AAAAAAAA', asset, reserved: Buffer.alloc(32).toString('base64') };
    for (const agentToken of [null, token]) {
        const bytes = rt.codecFor(acc).encode(rt.normalize(acc.data, { ...base, agentToken }));
        assert.equal(bytes.length, 104);
        if (agentToken === null) assert.ok(bytes.subarray(40, 72).every(b => b === 0), 'None is the 32-byte zero sentinel');
        assert.equal(rt.identifyAccount(bytes).name, 'agentIdentityV2');
        const back = rt.decodeAccount(acc, bytes);
        assert.equal(back.asset, asset);
        assert.deepEqual(back.agentToken, agentToken === null ? { __option: 'None' } : { __option: 'Some', value: token });
    }
    assert.equal(rt.fieldOffset(acc, 'agentToken').offset, 40);
    assert.equal(rt.fieldOffset(acc, 'reserved').offset, 72);
});

test('Shank `key` discriminators: a real mainnet Metaplex Core asset (with plugins) is identified and decoded', () => {
    // getAccountInfo of AyMAr14PWDHZipykQcTbYmRmP18nL7WGGhzR24sC6ofE (mainnet, 10 Dec 2026): an Agent Registry agent's Core asset
    const data = Buffer.from('ATNgHop2XWdojDS7pdiFCSoAb5YQsmybuXk3qaMlnDiDATNgHop2XWdojDS7pdiFCSoAb5YQsmybuXk3qaMlnDiDFAAAAFRoZSBTaW5ndWxhcml0eSBNaW5kLAAAAGh0dHBzOi8vc2luZ3VsYXJpdHlvbnNvbC5jb20vbWluZC9hZ2VudC5qc29uAAPSAAAAAAAAAAY5AAAAaHR0cHM6Ly9zaW5ndWxhcml0eW9uc29sLmNvbS9taW5kL2FnZW50LXJlZ2lzdHJhdGlvbi5qc29uBAAAAAABAAAABgIBAwAAAAEHAAAAAwcAAAAEBwAAAJQAAAAAAAAAAAA=', 'base64');
    const core = new ProgramRuntime(loadRootNode(fixture('shank-mpl-core')));
    const acc = core.identifyAccount(new Uint8Array(data));
    assert.equal(acc?.name, 'assetV1');
    const asset = core.decodeAccount(acc, new Uint8Array(data));
    assert.equal(asset.name, 'The Singularity Mind');
    assert.equal(asset.uri, 'https://singularityonsol.com/mind/agent.json');
    assert.deepEqual(core.discriminatorFilters(acc), [{ memcmp: { offset: 0n, bytes: getBase58Decoder().decode(new Uint8Array([1])), encoding: 'base58' } }]);
    const tm = new ProgramRuntime(loadRootNode(fixture('shank-mpl-token-metadata')));
    // Token Metadata: `metadata` ↔ Key::MetadataV1 (4), `metadataDelegateRecord` ↔ Key::MetadataDelegate (12)
    assert.equal(tm.discriminatorFilters(tm.accountNode('metadata'))[0].memcmp.bytes, getBase58Decoder().decode(new Uint8Array([4])));
    assert.equal(tm.discriminatorFilters(tm.accountNode('metadataDelegateRecord'))[0].memcmp.bytes, getBase58Decoder().decode(new Uint8Array([12])));
    // agent identity V1 and V2 told apart by their key, not only their size
    const id = new ProgramRuntime(loadRootNode(fixture('shank-mpl-agent-identity')));
    assert.equal(id.identifyAccount(new Uint8Array([2, ...new Uint8Array(103)])).name, 'agentIdentityV2');
    assert.equal(id.identifyAccount(new Uint8Array([1, ...new Uint8Array(39)])).name, 'agentIdentityV1');
});

test('Shank fixedSizeOption with a non-zero sentinel (u64::MAX = None)', () => {
    const idl = {
        version: '0.1.0', name: 'fso_test', metadata: { origin: 'shank', address: '11111111111111111111111111111111' },
        instructions: [{ name: 'Set', accounts: [{ name: 'target', isMut: true, isSigner: false }], args: [{ name: 'limit', type: { fixedSizeOption: { inner: 'u64', sentinel: Array(8).fill(255) } } }], discriminant: { type: 'u8', value: 0 } }],
        accounts: [], types: [], errors: [],
    };
    const rt = new ProgramRuntime(loadRootNode(idl));
    const arg = rt.program.instructions[0].arguments.find(a => a.name === 'limit');
    assert.equal(arg.type.kind, 'zeroableOptionTypeNode');
    const c = rt.codecFor(arg.type);
    assert.equal(c.fixedSize, 8);
    assert.deepEqual([...c.encode(rt.normalize(arg.type, null))], Array(8).fill(255));
    assert.deepEqual([...c.encode(rt.normalize(arg.type, 0))], Array(8).fill(0));
    assert.deepEqual(c.decode(new Uint8Array(8).fill(255)), { __option: 'None' });
});

test('codama-mcp serve: an MCP server straight from IDL files (no generated project), over stdio with the MCP SDK client', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(PKG_ROOT, 'dist/cli.js'), 'serve', join(PKG_ROOT, 'test/fixtures/memo.json'), join(PKG_ROOT, 'test/fixtures/compute-budget.json')],
        env: { ...process.env, SOLANA_RPC_URL: 'http://127.0.0.1:1' }, // no network needed for these calls
        stderr: 'pipe',
    });
    const client = new Client({ name: 'serve-test', version: '0.0.0' });
    await client.connect(transport);
    try {
        const { tools } = await client.listTools();
        assert.deepEqual(tools.slice(0, 4).map(t => t.name), ['describe_program', 'fetch_account', 'build_transaction', 'get_transaction']);
        assert.equal(tools.length, 4 + 1 + 5); // memo + compute budget instructions
        const res = await client.callTool({ name: 'describe_program', arguments: { program: 'computeBudget' } });
        const d = JSON.parse(res.content[0].text);
        assert.equal(d.address, 'ComputeBudget111111111111111111111111111111');
        assert.ok(d.instructions.some(i => i.name === 'setComputeUnitPrice'));
        const err = await client.callTool({ name: 'ix_add_memo', arguments: { feePayer: '11111111111111111111111111111112', args: { memo: 'hi' } } });
        assert.equal(err.isError, true); // the RPC is unreachable: reported as a tool error, the server stays up
        const again = await client.callTool({ name: 'describe_program', arguments: {} });
        assert.equal(JSON.parse(again.content[0].text).program, 'memo');
    } finally {
        await client.close();
    }
});

test('MCP registry metadata: server.json matches package.json (name, version) and validates its own basics', () => {
    const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));
    const server = JSON.parse(readFileSync(join(PKG_ROOT, 'server.json'), 'utf8'));
    assert.equal(server.name, pkg.mcpName);
    assert.equal(server.version, pkg.version);
    assert.equal(server.packages[0].identifier, pkg.name);
    assert.equal(server.packages[0].version, pkg.version);
    assert.ok(server.description.length <= 100);
    assert.ok(pkg.files.includes('server.json'));
});
