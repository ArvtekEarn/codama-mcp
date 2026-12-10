/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `codama-mcp serve`: run an MCP server over stdio straight from one or more IDLs, without generating a project.
 * Same tools and runtime as a generated server (src/runtime.ts is copied from template/runtime.ts at build time).
 */
import { readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadRootNode, mergeRootNodes } from './load.js';
import { getToolDefinitions, exposedPrograms, type RenderOptions } from './render.js';
import { McpRuntime, callTool, toJson } from './runtime.js';

/** Read an IDL from a file path or an http(s) URL. */
export async function readIdl(source: string): Promise<any> {
    if (/^https?:\/\//.test(source)) {
        const res = await fetch(source);
        if (!res.ok) throw new Error(`Cannot fetch IDL ${source}: HTTP ${res.status}`);
        return res.json();
    }
    return JSON.parse(readFileSync(source, 'utf8'));
}

export async function serve(sources: string[], options: RenderOptions & { rpcUrl?: string; version?: string } = {}) {
    if (!sources.length) throw new Error('serve: give at least one IDL (path or URL), or set CODAMA_MCP_IDL');
    let root = mergeRootNodes(await Promise.all(sources.map(async s => loadRootNode(await readIdl(s)))));
    if (options.programs?.length) root = loadRootNode(root, options.programs[0]);
    const { tools, instructionTools, programs } = getToolDefinitions(root, options);
    const main = exposedPrograms(root, options)[0];
    const runtime = new McpRuntime(root, { rpcUrl: options.rpcUrl ?? process.env.SOLANA_RPC_URL, programAddress: process.env.PROGRAM_ADDRESS, programs });
    const server = new Server({ name: `${main.name}-mcp (codama-mcp serve)`, version: options.version ?? '0.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools as any }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
        try {
            const result = await callTool(runtime, instructionTools, request.params.name, request.params.arguments ?? {});
            return { content: [{ type: 'text', text: toJson(result) }] };
        } catch (e: any) {
            return { isError: true, content: [{ type: 'text', text: `Error: ${e?.message ?? String(e)}` }] };
        }
    });
    await server.connect(new StdioServerTransport());
    process.stderr.write(`codama-mcp serve: ${programs.join(', ')} (${tools.length} tools) on ${runtime.rpcUrl}\n`);
}
