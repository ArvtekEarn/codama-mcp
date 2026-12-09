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
