import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { symlinkSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const RPC = process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com';

/** Start a generated server (via tsx, using this package's node_modules) and connect an MCP client. */
export async function startServer(dir) {
    if (!existsSync(join(dir, 'node_modules'))) symlinkSync(join(PKG_ROOT, 'node_modules'), join(dir, 'node_modules'));
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(PKG_ROOT, 'node_modules/tsx/dist/cli.mjs'), join(dir, 'src/index.ts')],
        env: { ...process.env, SOLANA_RPC_URL: RPC },
        stderr: 'inherit',
    });
    const client = new Client({ name: 'codama-mcp-e2e', version: '0.0.0' });
    await client.connect(transport);
    return client;
}

export async function call(client, name, args) {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content[0].text;
    if (res.isError) throw new Error(text);
    return JSON.parse(text);
}

export async function rpc(method, params) {
    const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const j = await r.json();
    if (j.error) throw new Error(JSON.stringify(j.error));
    return j.result;
}
