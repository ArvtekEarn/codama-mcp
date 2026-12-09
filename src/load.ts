/* eslint-disable @typescript-eslint/no-explicit-any */
import { rootNodeFromAnchor } from '@codama/nodes-from-anchor';

/**
 * Accept a Codama root node or an Anchor IDL (legacy or 0.30+) and return a Codama root node.
 * `programName` selects one of the root's additionalPrograms (e.g. "associatedToken" in the SPL Token IDL)
 * as the main program; the other programs stay available for link resolution.
 */
export function loadRootNode(idl: any, programName?: string): any {
    let root: any;
    if (idl && idl.kind === 'rootNode') root = idl;
    else if (idl && Array.isArray(idl.instructions)) root = rootNodeFromAnchor(idl);
    else throw new Error('Unrecognised IDL: expected a Codama root node ("kind": "rootNode") or an Anchor IDL ("instructions": [...]).');
    if (!programName || root.program.name === programName) return root;
    const all = [root.program, ...(root.additionalPrograms ?? [])];
    const chosen = all.find((p: any) => p.name === programName);
    if (!chosen) throw new Error(`No program "${programName}" in this IDL. Available: ${all.map((p: any) => p.name).join(', ')}`);
    return { ...root, program: chosen, additionalPrograms: all.filter((p: any) => p !== chosen) };
}

/**
 * Merge several IDLs into one root node: the first one's main program stays the main program, every other
 * program (main or additional, from any IDL) becomes an additional program. Programs are de-duplicated by address.
 * Used to put e.g. Meteora DLMM + SPL Token in one MCP server.
 */
export function mergeRootNodes(roots: any[]): any {
    if (!roots.length) throw new Error('No IDL given');
    const [first, ...rest] = roots;
    const seen = new Set<string>([first.program.publicKey]);
    const additional: any[] = [];
    for (const p of [...(first.additionalPrograms ?? []), ...rest.flatMap(r => [r.program, ...(r.additionalPrograms ?? [])])]) {
        if (seen.has(p.publicKey)) continue;
        seen.add(p.publicKey);
        additional.push(p);
    }
    return { ...first, additionalPrograms: additional };
}
