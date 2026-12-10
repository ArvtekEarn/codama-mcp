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
    /**
     * Programs exposed by the server, by name. Default: the main program and all `additionalPrograms`
     * (e.g. SPL Token + Associated Token). The first one is the main program.
     */
    programs?: string[];
};

/** The programs a server exposes: main first, then the others, filtered by `options.programs`. */
export function exposedPrograms(root: any, options: RenderOptions = {}): any[] {
    const all = [root.program, ...(root.additionalPrograms ?? [])];
    if (!options.programs?.length) return all;
    return options.programs.map(name => {
        const p = all.find((x: any) => x.name === name);
        if (!p) throw new Error(`No program "${name}" in this IDL. Available: ${all.map((x: any) => x.name).join(', ')}`);
        return p;
    });
}

const kebab = (s: string) =>
    s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[_\s]+/g, '-').toLowerCase();
const snake = (s: string) => kebab(s).replace(/-/g, '_');

const templateDir = new URL('../template/', import.meta.url);
const template = (name: string) => readFileSync(new URL(name, templateDir), 'utf8');

/** MCP tool definitions (name, description, JSON Schema input) for a Codama root node. */
export function getToolDefinitions(root: any, options: RenderOptions = {}) {
    const programs = exposedPrograms(root, options);
    const main = programs[0];
    const multi = programs.length > 1;
    const programNames = programs.map((p: any) => p.name);
    const accountNames = [...new Set(programs.flatMap((p: any) => (p.accounts ?? []).map((a: any) => a.name)))];
    const instructionNames = [...new Set(programs.flatMap((p: any) => (p.instructions ?? []).map((i: any) => i.name)))];
    const pname = multi ? `${main.name} (+ ${programNames.slice(1).join(', ')})` : main.name;
    const programProp: Record<string, JsonSchema> = multi
        ? { program: { type: 'string', enum: programNames, description: `program name (default ${main.name})` } }
        : {};
    const tools: { name: string; description: string; inputSchema: JsonSchema }[] = [
        {
            name: 'describe_program',
            description: `List the instructions (with accounts and arguments), account types, defined types and errors of the ${pname} program${multi ? 's' : ''}.`,
            inputSchema: { type: 'object', properties: { ...programProp } },
        },
        {
            name: 'fetch_account',
            description: `Fetch an on-chain account by address and decode it with the ${pname} IDL. ${multi ? 'The program is picked from the account owner; the' : 'The'} account type is detected from its discriminator unless given.`,
            inputSchema: {
                type: 'object',
                properties: {
                    address: { type: 'string', description: 'base58 account address' },
                    ...(accountNames.length ? { accountType: { type: 'string', enum: accountNames, description: 'force the account type' } } : {}),
                    ...programProp,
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
                    ...programProp,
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
        const ixItem: JsonSchema = {
            type: 'object',
            properties: {
                ...programProp,
                instruction: { type: 'string', enum: instructionNames },
                accounts: { type: 'object', additionalProperties: { type: 'string' }, description: 'account name → base58 address' },
                args: { type: 'object', additionalProperties: true, description: 'argument name → value' },
                remainingAccounts: commonTxProps().remainingAccounts,
            },
            required: ['instruction'],
        };
        tools.push({
            name: 'build_transaction',
            description:
                `Build an UNSIGNED transaction for one ${pname} instruction, or several in order (\`instructions\`${multi ? ', mixing programs' : ''}), ` +
                `with optional priority fee and compute-unit limit, and simulate it (sigVerify off). Returns base64 for the user's wallet to sign. Use describe_program for accounts and arguments.`,
            inputSchema: {
                type: 'object',
                properties: {
                    ...ixItem.properties,
                    ...commonTxProps(),
                    instructions: { type: 'array', minItems: 1, maxItems: 16, items: ixItem, description: 'several instructions in one transaction, executed in order (instead of instruction/accounts/args)' },
                },
                required: ['feePayer'],
            },
        });
    }
    tools.push({
        name: 'get_transaction',
        description: `Fetch a confirmed transaction by signature and decode it with the ${pname} IDL${multi ? 's' : ''}: every top-level and inner instruction of ${multi ? 'these programs' : 'this program'} (name, arguments, accounts by name), its events (Anchor emit!/emit_cpi!), the error mapped to the IDL, and token balance changes.`,
        inputSchema: {
            type: 'object',
            properties: {
                signature: { type: 'string', description: 'base58 transaction signature' },
                commitment: { type: 'string', enum: ['confirmed', 'finalized'], default: 'confirmed' },
                includeLogs: { type: 'boolean', default: false, description: 'also return the raw log messages' },
            },
            required: ['signature'],
        },
    });
    const instructionTools: Record<string, { program: string; instruction: string }> = {};
    if (options.instructionTools !== false) {
        for (const [pi, program] of programs.entries()) {
            for (const ix of program.instructions ?? []) {
                const name = (pi === 0 ? `ix_${snake(ix.name)}` : `ix_${snake(program.name)}_${snake(ix.name)}`).slice(0, 64);
                if (name in instructionTools) continue;
                instructionTools[name] = { program: program.name, instruction: ix.name };
                tools.push({ name, description: instructionDescription(ix, program.name), inputSchema: instructionSchema(ix, program) });
            }
        }
    }
    return { tools, instructionTools, programs: programNames };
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
        computeUnitPrice: {
            anyOf: [{ type: 'integer', minimum: 0 }, { type: 'string', pattern: '^(auto|[0-9]+)$' }],
            description: 'priority fee in micro-lamports per compute unit, or "auto" (75th percentile of recent fees on the writable accounts)',
        },
        computeUnitLimit: {
            anyOf: [{ type: 'integer', minimum: 1, maximum: 1400000 }, { type: 'string', enum: ['auto'] }],
            description: 'compute unit limit, or "auto" (units consumed in simulation + 10%); default "auto" when a priority fee is set',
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
    for (const a of [...(ix.arguments ?? []), ...(ix.extraArguments ?? [])]) {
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
    const { tools, instructionTools, programs } = getToolDefinitions(root, options);
    const exposed = exposedPrograms(root, options);
    const program = exposed[0];
    if (program !== root.program) root = { ...root, program, additionalPrograms: [root.program, ...(root.additionalPrograms ?? [])].filter((p: any) => p !== program) };
    const others = exposed.slice(1);
    const packageName = options.packageName ?? `${kebab(program.name)}-mcp`;
    const version = options.version ?? '0.1.0';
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
        `export const PROGRAMS = ${JSON.stringify(programs)} as const;\n\n` +
        `export const INSTRUCTION_TOOLS: Record<string, { program: string; instruction: string }> = ${JSON.stringify(instructionTools, null, 2)};\n`;
    const server = template('server.ts')
        .replaceAll('__PROGRAM_NAME__', program.name)
        .replaceAll('__PROGRAM_ADDRESS__', program.publicKey)
        .replaceAll('__OTHER_PROGRAMS__', others.length ? ` and ${others.map((p: any) => `${p.name} (${p.publicKey})`).join(', ')}` : '')
        .replaceAll('__SERVER_NAME__', packageName)
        .replaceAll('__SERVER_VERSION__', version);
    const readme = template('GENERATED_README.md')
        .replaceAll('__PROGRAM_NAME__', program.name)
        .replaceAll('__PROGRAM_ADDRESS__', program.publicKey)
        .replaceAll('__OTHER_PROGRAMS__', others.length ? ` and ${others.map((p: any) => `**${p.name}** (\`${p.publicKey}\`)`).join(', ')}` : '')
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
