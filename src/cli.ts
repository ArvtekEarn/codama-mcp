#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { visit } from '@codama/visitors-core';
import { loadRootNode, mergeRootNodes } from './load.js';
import { renderVisitor } from './render.js';

const HELP = `codama-mcp <idl.json> [more-idl.json ...] [options]

Generate an MCP server for a Solana program from its Codama or Anchor IDL. Several IDLs (or an IDL
with additionalPrograms) give one server exposing all their programs; the first IDL's program is the main one.

Options:
  -o, --out <dir>          output directory (default: ./<program>-mcp)
  -n, --name <name>        package / server name (default: <program>-mcp)
  -p, --program <a,b,...>  expose only these programs (first = main), e.g. -p associatedToken
  --no-instruction-tools   only the generic build_transaction tool, no ix_* tool per instruction
  -h, --help
`;

function main(argv: string[]) {
    const args = [...argv];
    const idlPaths: string[] = [];
    let out: string | undefined;
    let name: string | undefined;
    let instructionTools = true;
    let programs: string[] | undefined;
    while (args.length) {
        const a = args.shift()!;
        if (a === '-h' || a === '--help') return void process.stdout.write(HELP);
        else if (a === '-o' || a === '--out') out = args.shift();
        else if (a === '-n' || a === '--name') name = args.shift();
        else if (a === '-p' || a === '--program') programs = String(args.shift() ?? '').split(',').map(x => x.trim()).filter(Boolean);
        else if (a === '--no-instruction-tools') instructionTools = false;
        else if (a.startsWith('-')) throw new Error(`Unknown option ${a}`);
        else idlPaths.push(a);
    }
    if (!idlPaths.length) {
        process.stderr.write(HELP);
        process.exit(1);
    }
    let root = mergeRootNodes(idlPaths.map(p => loadRootNode(JSON.parse(readFileSync(p, 'utf8')))));
    if (programs?.length) root = loadRootNode(root, programs[0]);
    const kebab = String(root.program.name).replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[_\s]+/g, '-').toLowerCase();
    const packageName = name ?? `${kebab}-mcp`;
    const dir = resolve(out ?? packageName);
    visit(root, renderVisitor(dir, { packageName, instructionTools, programs }));
    const exposed = programs?.length ? programs : [root.program, ...(root.additionalPrograms ?? [])].map((p: any) => p.name);
    const all = [root.program, ...(root.additionalPrograms ?? [])].filter((p: any) => exposed.includes(p.name));
    const n = all.reduce((s: number, p: any) => s + (p.instructions?.length ?? 0), 0);
    const accs = all.reduce((s: number, p: any) => s + (p.accounts?.length ?? 0), 0);
    process.stdout.write(
        `Generated ${packageName} for ${all.map((p: any) => `${p.name} (${p.publicKey})`).join(', ')}: ${n} instructions, ${accs} account types.\n` +
            `Next:\n  cd ${dir}\n  npm install && npm run build\n  SOLANA_RPC_URL=https://api.devnet.solana.com node dist/index.js\n`,
    );
}

try {
    main(process.argv.slice(2));
} catch (e: any) {
    process.stderr.write(`codama-mcp: ${e?.message ?? e}\n`);
    process.exit(1);
}
