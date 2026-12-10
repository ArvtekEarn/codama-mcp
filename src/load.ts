/* eslint-disable @typescript-eslint/no-explicit-any */
import { defaultVisitor, rootNodeFromAnchorWithoutDefaultVisitor, typeNodeFromAnchorV00 } from '@codama/nodes-from-anchor';
import { visit } from '@codama/visitors-core';
import { bytesTypeNode, bytesValueNode, constantValueNode, enumValueNode, fieldDiscriminatorNode, fixedSizeTypeNode, zeroableOptionTypeNode } from 'codama';

const FSO_PREFIX = 'codamaMcpFixedSizeOption';

/**
 * Shank's `fixedSizeOption` ({ inner, sentinel }: an option stored in the inner type's size, None = the sentinel bytes,
 * e.g. a 32-byte all-zero public key) is not an Anchor type, and `rootNodeFromAnchor` rejects it. Before the
 * conversion each one is replaced by a placeholder defined type wrapping the inner type (same byte size, so sizes and
 * discriminators are still computed right); after it and before Codama's default visitors (fixed account sizes,
 * argument unwrapping), each link to a placeholder becomes a Codama
 * `zeroableOptionTypeNode` with the sentinel as its zero value, and the placeholders are removed.
 */
function replaceShankFixedSizeOptions(idl: any): { idl: any; options: Map<string, any> } {
    const options = new Map<string, any>();
    const walk = (v: any): any => {
        if (Array.isArray(v)) return v.map(walk);
        if (!v || typeof v !== 'object') return v;
        if (v.fixedSizeOption && typeof v.fixedSizeOption === 'object' && Object.keys(v).length === 1) {
            const name = `${FSO_PREFIX}${options.size}`;
            const inner = walk(v.fixedSizeOption.inner);
            options.set(name, { inner, sentinel: v.fixedSizeOption.sentinel });
            return { defined: name };
        }
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    };
    const out = walk(idl);
    if (!options.size) return { idl, options };
    out.types = [
        ...(out.types ?? []),
        ...[...options].map(([name, o]) => ({ name, type: { kind: 'struct', fields: [{ name: 'value', type: o.inner }] } })),
    ];
    return { idl: out, options };
}

function restoreShankFixedSizeOptions(root: any, options: Map<string, any>): any {
    if (!options.size) return root;
    const nodes = new Map<string, any>();
    for (const [name, o] of options) {
        const sentinel: number[] | undefined = Array.isArray(o.sentinel) ? o.sentinel : undefined;
        const zeroValue = sentinel
            ? constantValueNode(fixedSizeTypeNode(bytesTypeNode(), sentinel.length), bytesValueNode('base16', Buffer.from(sentinel).toString('hex')))
            : undefined;
        nodes.set(name, zeroableOptionTypeNode(typeNodeFromAnchorV00(o.inner) as any, zeroValue as any));
    }
    const walk = (v: any): any => {
        if (Array.isArray(v)) return v.map(walk);
        if (!v || typeof v !== 'object') return v;
        if (v.kind === 'definedTypeLinkNode' && nodes.has(v.name)) return nodes.get(v.name);
        const o: any = {};
        for (const [k, x] of Object.entries(v)) {
            if (k === 'definedTypes' && Array.isArray(x)) o[k] = x.filter((t: any) => !nodes.has(t.name)).map(walk);
            else o[k] = walk(x);
        }
        return o;
    };
    return walk(root);
}

/**
 * Shank convention (Metaplex programs): an account's first field is `key`, an enum whose variant names the account type
 * (`AssetV1`, `MasterEditionV2`, `AgentIdentityV2`). Shank IDLs carry no account discriminator, so accounts without a
 * fixed size (a Core asset with plugins, a Token Metadata metadata account) could not be identified or filtered. For each
 * account with no discriminator whose `key` enum has a matching variant (same name, or with `V1` added, or without a
 * `Record` suffix), the variant becomes the field's default value and a `fieldDiscriminatorNode` on `key`, as Metaplex's
 * own Codama/Kinobi configs do.
 */
function setShankKeyDiscriminators(root: any): any {
    const lower = (s: string) => s.toLowerCase();
    const mapProgram = (program: any) => {
        const types = new Map<string, any>((program.definedTypes ?? []).map((t: any) => [t.name, t]));
        const accounts = (program.accounts ?? []).map((acc: any) => {
            if (acc.discriminators?.length) return acc;
            const [first, ...rest] = acc.data?.fields ?? [];
            if (!first || first.name !== 'key' || first.defaultValue || first.type?.kind !== 'definedTypeLinkNode') return acc;
            const enumType = types.get(first.type.name)?.type;
            if (enumType?.kind !== 'enumTypeNode' || !enumType.variants.every((v: any) => v.kind === 'enumEmptyVariantTypeNode')) return acc;
            const candidates = [acc.name, `${acc.name}V1`, acc.name.replace(/Record$/, '')].map(lower);
            const variant = candidates.map(c => enumType.variants.find((v: any) => lower(v.name) === c)).find(Boolean);
            if (!variant) return acc;
            const key = { ...first, defaultValue: enumValueNode(first.type, variant.name) };
            return { ...acc, data: { ...acc.data, fields: [key, ...rest] }, discriminators: [fieldDiscriminatorNode('key', 0)] };
        });
        return { ...program, accounts };
    };
    return { ...root, program: mapProgram(root.program), additionalPrograms: (root.additionalPrograms ?? []).map(mapProgram) };
}

/**
 * Accept a Codama root node or an Anchor IDL (legacy or 0.30+) and return a Codama root node.
 * `programName` selects one of the root's additionalPrograms (e.g. "associatedToken" in the SPL Token IDL)
 * as the main program; the other programs stay available for link resolution.
 */
export function loadRootNode(idl: any, programName?: string): any {
    let root: any;
    if (idl && idl.kind === 'rootNode') root = idl;
    else if (idl && Array.isArray(idl.instructions)) {
        const pre = replaceShankFixedSizeOptions(idl);
        root = visit(restoreShankFixedSizeOptions(rootNodeFromAnchorWithoutDefaultVisitor(pre.idl), pre.options), defaultVisitor() as any);
        root = setShankKeyDiscriminators(root);
    }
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
