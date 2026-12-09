#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { visit } from '@codama/visitors-core';
import { loadRootNode } from './load.js';
import { renderVisitor } from './render.js';

const HELP = `codama-mcp <idl.json> [options]

Generate an MCP server for a Solana program from its Codama or Anchor IDL.

Options:
  -o, --out <dir>          output directory (default: ./<program>-mcp)
  -n, --name <name>        package / server name (default: <program>-mcp)
  -p, --program <name>     use one of the IDL's additionalPrograms as the main program
  --no-instruction-tools   only the generic build_transaction tool, no ix_* tool per instruction
  -h, --help
`;

function main(argv: string[]) {
    const args = [...argv];
    let idlPath: string | undefined;
    let out: string | undefined;
    let name: string | undefined;
    let instructionTools = true;
    let programName: string | undefined;
    while (args.length) {
        const a = args.shift()!;
        if (a === '-h' || a === '--help') return void process.stdout.write(HELP);
        else if (a === '-o' || a === '--out') out = args.shift();
        else if (a === '-n' || a === '--name') name = args.shift();
        else if (a === '-p' || a === '--program') programName = args.shift();
        else if (a === '--no-instruction-tools') instructionTools = false;
        else if (!idlPath) idlPath = a;
        else throw new Error(`Unexpected argument ${a}`);
    }
    if (!idlPath) {
        process.stderr.write(HELP);
        process.exit(1);
    }
    const root = loadRootNode(JSON.parse(readFileSync(idlPath, 'utf8')), programName);
    const kebab = String(root.program.name).replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[_\s]+/g, '-').toLowerCase();
    const packageName = name ?? `${kebab}-mcp`;
    const dir = resolve(out ?? packageName);
    visit(root, renderVisitor(dir, { packageName, instructionTools }));
    const n = root.program.instructions?.length ?? 0;
    process.stdout.write(
        `Generated ${packageName} for ${root.program.name} (${root.program.publicKey}): ${n} instructions, ${root.program.accounts?.length ?? 0} account types.\n` +
            `Next:\n  cd ${dir}\n  npm install && npm run build\n  SOLANA_RPC_URL=https://api.devnet.solana.com node dist/index.js\n`,
    );
}

try {
    main(process.argv.slice(2));
} catch (e: any) {
    process.stderr.write(`codama-mcp: ${e?.message ?? e}\n`);
    process.exit(1);
}
