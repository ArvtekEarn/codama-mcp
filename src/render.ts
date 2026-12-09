/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync } from 'node:fs';
import { addToRenderMap, createRenderMap, writeRenderMapVisitor, type RenderMap } from '@codama/renderers-core';
import { rootNodeVisitor } from '@codama/visitors-core';
import { typeToJsonSchema, type JsonSchema } from './jsonSchema.js';

export type RenderOptions = {
    /** npm package / MCP server name. Default: `<program-kebab>-mcp`. */
    packageName?: string;
    /** One MCP tool per instruction (in addition to the generic build_transaction). Default true. */
    instructionTools?: boolean;
    /** Version of the generated package. Default 0.1.0. */
    version?: string;
};

const kebab = (s: string) =>
    s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[_\s]+/g, '-').toLowerCase();
const snake = (s: string) => kebab(s).replace(/-/g, '_');

const templateDir = new URL('../template/', import.meta.url);
const template = (name: string) => readFileSync(new URL(name, templateDir), 'utf8');

/** MCP tool definitions (name, description, JSON Schema input) for a Codama root node. */
export function getToolDefinitions(root: any, options: RenderOptions = {}) {
    const program = root.program;
    const accountNames = (program.accounts ?? []).map((a: any) => a.name);
    const instructionNames = (program.instructions ?? []).map((i: any) => i.name);
    const pname = program.name;
    const tools: { name: string; description: string; inputSchema: JsonSchema }[] = [
        {
            name: 'describe_program',
            description: `List the instructions (with accounts and arguments), account types, defined types and errors of the ${pname} program.`,
            inputSchema: { type: 'object', properties: {} },
        },
        {
            name: 'fetch_account',
            description: `Fetch an on-chain account by address and decode it with the ${pname} IDL. The account type is detected from its discriminator unless given.`,
            inputSchema: {
                type: 'object',
                properties: {
                    address: { type: 'string', description: 'base58 account address' },
                    ...(accountNames.length ? { accountType: { type: 'string', enum: accountNames, description: 'force the account type' } } : {}),
                },
                required: ['address'],
            },
        },
    ];
    if (accountNames.length)
        tools.push({
            name: 'find_accounts',
            description: `Find ${pname} accounts of one type (getProgramAccounts), optionally filtered by field values, and decode them. Public RPCs may refuse large scans.`,
            inputSchema: {
                type: 'object',
                properties: {
                    accountType: { type: 'string', enum: accountNames },
                    where: { type: 'object', description: 'field name → value equality filters (fixed-offset fields only)', additionalProperties: true },
                    memcmp: {
                        type: 'array',
                        description: 'raw memcmp filters',
                        items: { type: 'object', properties: { offset: { type: 'integer' }, bytes: { type: 'string', description: 'base58' } }, required: ['offset', 'bytes'] },
                    },
                    limit: { type: 'integer', default: 20, minimum: 1, maximum: 200 },
                },
                required: ['accountType'],
            },
        });
    if (instructionNames.length) {
        tools.push({
            name: 'build_transaction',
            description: `Build an UNSIGNED transaction for any ${pname} instruction and simulate it (sigVerify off). Returns base64 for the user's wallet to sign. Use describe_program for accounts and arguments.`,
            inputSchema: {
                type: 'object',
                properties: {
                    instruction: { type: 'string', enum: instructionNames },
                    ...commonTxProps(),
                    accounts: { type: 'object', additionalProperties: { type: 'string' }, description: 'account name → base58 address' },
                    args: { type: 'object', additionalProperties: true, description: 'argument name → value' },
                },
                required: ['instruction', 'feePayer'],
            },
        });
    }
    const instructionTools: Record<string, string> = {};
    if (options.instructionTools !== false) {
        for (const ix of program.instructions ?? []) {
            const name = `ix_${snake(ix.name)}`.slice(0, 64);
            instructionTools[name] = ix.name;
            tools.push({ name, description: instructionDescription(ix, pname), inputSchema: instructionSchema(ix, program) });
        }
    }
    return { tools, instructionTools };
}

function commonTxProps(): Record<string, JsonSchema> {
    return {
        feePayer: { type: 'string', description: 'base58 address of the wallet that will sign and pay; also used for payer/identity defaults' },
        simulate: { type: 'boolean', default: true, description: 'simulate with sigVerify=false and replaceRecentBlockhash=true' },
        remainingAccounts: {
            type: 'array',
            items: {
                type: 'object',
                properties: { address: { type: 'string' }, isWritable: { type: 'boolean' }, isSigner: { type: 'boolean' } },
                required: ['address'],
            },
        },
    };
}

function instructionDescription(ix: any, pname: string): string {
    const intent = ix.display?.intent ? `${ix.display.intent}. ` : '';
    const docs = (ix.docs ?? []).join(' ').trim();
    return `${intent}${docs ? docs + ' ' : ''}[${pname}.${ix.name}] Builds an UNSIGNED transaction and simulates it; returns base64 to sign in a wallet.`.slice(0, 1000);
}

function instructionSchema(ix: any, program: any): JsonSchema {
    const accProps: Record<string, JsonSchema> = {};
    const accRequired: string[] = [];
    for (const a of ix.accounts ?? []) {
        const flags = [a.isSigner === true ? 'signer' : a.isSigner === 'either' ? 'optional signer' : null, a.isWritable ? 'writable' : null, a.isOptional ? 'optional' : null, a.defaultValue ? `default: ${a.defaultValue.kind.replace(/ValueNode$/, '')}` : null]
            .filter(Boolean)
            .join(', ');
        accProps[a.name] = { type: 'string', description: [flags, (a.docs ?? []).join(' ')].filter(Boolean).join(' — ') };
        if (!a.isOptional && !a.defaultValue) accRequired.push(a.name);
    }
    const argProps: Record<string, JsonSchema> = {};
    const argRequired: string[] = [];
    for (const a of ix.arguments ?? []) {
        if (a.defaultValueStrategy === 'omitted') continue;
        const s = typeToJsonSchema(a.type, program);
        if (a.docs?.length) s.description = [s.description, a.docs.join(' ')].filter(Boolean).join(' — ');
        argProps[a.name] = s;
        if (!a.defaultValue) argRequired.push(a.name);
    }
    const properties: Record<string, JsonSchema> = {
        ...commonTxProps(),
        accounts: { type: 'object', properties: accProps, ...(accRequired.length ? { required: accRequired } : {}) },
    };
    const required = ['feePayer'];
    if (accRequired.length) required.push('accounts');
    if (Object.keys(argProps).length) {
        properties.args = { type: 'object', properties: argProps, ...(argRequired.length ? { required: argRequired } : {}) };
        if (argRequired.length) required.push('args');
    }
    return { type: 'object', properties, required };
}

/** Pure render: Codama root node → RenderMap of the generated MCP server project. */
export function getRenderMap(root: any, options: RenderOptions = {}): RenderMap<{ content: string }> {
    const program = root.program;
    const packageName = options.packageName ?? `${kebab(program.name)}-mcp`;
    const version = options.version ?? '0.1.0';
    const { tools, instructionTools } = getToolDefinitions(root, options);
    const pkg = {
        name: packageName,
        version,
        description: `MCP server for the ${program.name} Solana program (${program.publicKey}), generated by codama-mcp.`,
        type: 'module',
        bin: { [packageName]: 'dist/index.js' },
        files: ['dist', 'idl.json'],
        scripts: { build: 'tsc -p tsconfig.json', start: 'node dist/index.js', dev: 'tsx src/index.ts' },
        dependencies: {
            '@codama/dynamic-codecs': '^1.3.0',
            '@codama/visitors-core': '^1.11.0',
            '@modelcontextprotocol/sdk': '^1.32.0',
            '@solana/kit': '^6.0.0 || ^7.0.0 || ^8.0.0',
        },
        devDependencies: { typescript: '^5.6.0', tsx: '^4.19.0', '@types/node': '^20.0.0' },
        license: 'MIT',
    };
    const tsconfig = {
        compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            outDir: 'dist',
            rootDir: 'src',
            strict: true,
            noImplicitAny: false,
            skipLibCheck: true,
            esModuleInterop: true,
            types: ['node'],
        },
        include: ['src'],
    };
    const toolsTs =
        `// Generated by codama-mcp from the ${program.name} IDL. Do not edit: regenerate.\n` +
        `export const TOOLS = ${JSON.stringify(tools, null, 2)} as const;\n\n` +
        `export const INSTRUCTION_TOOLS: Record<string, string> = ${JSON.stringify(instructionTools, null, 2)};\n`;
    const server = template('server.ts')
        .replaceAll('__PROGRAM_NAME__', program.name)
        .replaceAll('__PROGRAM_ADDRESS__', program.publicKey)
        .replaceAll('__SERVER_NAME__', packageName)
        .replaceAll('__SERVER_VERSION__', version);
    const readme = template('GENERATED_README.md')
        .replaceAll('__PROGRAM_NAME__', program.name)
        .replaceAll('__PROGRAM_ADDRESS__', program.publicKey)
        .replaceAll('__PACKAGE__', packageName)
        .replaceAll('__TOOL_COUNT__', String(tools.length))
        .replaceAll('__TOOL_LIST__', tools.map(t => `- \`${t.name}\``).join('\n'));

    let map = createRenderMap();
    map = addToRenderMap(map, 'package.json', { content: JSON.stringify(pkg, null, 2) + '\n' });
    map = addToRenderMap(map, 'tsconfig.json', { content: JSON.stringify(tsconfig, null, 2) + '\n' });
    map = addToRenderMap(map, 'idl.json', { content: JSON.stringify(root, null, 2) + '\n' });
    map = addToRenderMap(map, 'src/index.ts', { content: server });
    map = addToRenderMap(map, 'src/runtime.ts', { content: template('runtime.ts') });
    map = addToRenderMap(map, 'src/tools.ts', { content: toolsTs });
    map = addToRenderMap(map, 'README.md', { content: readme });
    return map;
}

/** Codama visitor returning the RenderMap (for composition with other visitors). */
export function getRenderMapVisitor(options: RenderOptions = {}) {
    return rootNodeVisitor(root => getRenderMap(root, options));
}

/**
 * Codama renderer: `codama.accept(renderVisitor('./my-program-mcp'))`, or in codama.json scripts:
 * `{ "from": "codama-mcp", "args": ["clients/mcp"] }`.
 */
export function renderVisitor(path: string, options: RenderOptions = {}) {
    return writeRenderMapVisitor(getRenderMapVisitor(options), path);
}
