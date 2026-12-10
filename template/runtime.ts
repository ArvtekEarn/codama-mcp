/**
 * codama-mcp runtime: everything a generated MCP server needs to read and decode accounts,
 * and to build + simulate UNSIGNED transactions for one Solana program described by a Codama IDL.
 *
 * Copied verbatim into every generated server (src/runtime.ts) so the server has no dependency
 * on codama-mcp itself. No private key is ever read, stored or used here.
 *
 * MIT License, ArvtekEarn.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { getNodeCodecVisitor, getValueNodeVisitor } from '@codama/dynamic-codecs';
import { LinkableDictionary, NodeStack, getRecordLinkablesVisitor, visit } from '@codama/visitors-core';
import {
    address,
    appendTransactionMessageInstructions,
    compileTransaction,
    createSolanaRpc,
    createTransactionMessage,
    getBase58Decoder,
    getBase58Encoder,
    getBase64EncodedWireTransaction,
    getProgramDerivedAddress,
    signature as toSignature,
    pipe,
    setTransactionMessageFeePayer,
    setTransactionMessageLifetimeUsingBlockhash,
    AccountRole,
} from '@solana/kit';

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

const pascal = (s: string) => s.replace(/(^|[_\-\s]+)([a-zA-Z0-9])/g, (_m, _p, c: string) => c.toUpperCase());
const camel = (s: string) => {
    const p = pascal(s);
    return p.charAt(0).toLowerCase() + p.slice(1);
};

/** JSON.stringify that turns bigints into strings and Uint8Arrays into base64. */
export function toJson(value: unknown, space = 2): string {
    return JSON.stringify(
        value,
        (_k, v) => {
            if (typeof v === 'bigint') return v.toString();
            if (v instanceof Uint8Array) return ['base64', Buffer.from(v).toString('base64')];
            return v;
        },
        space,
    );
}

export class ProgramRuntime {
    readonly root: any;
    readonly program: any;
    readonly programAddress: string;
    readonly rpcUrl: string;
    readonly rpc: ReturnType<typeof createSolanaRpc>;
    private readonly linkables = new LinkableDictionary();

    constructor(
        root: any,
        opts: { rpcUrl?: string; programAddress?: string; programName?: string; rpc?: ReturnType<typeof createSolanaRpc> } = {},
    ) {
        this.root = root;
        const all = [root.program, ...(root.additionalPrograms ?? [])];
        this.program = opts.programName ? all.find((p: any) => p.name === opts.programName) : root.program;
        if (!this.program) throw new Error(`No program "${opts.programName}" in this IDL. Available: ${all.map((p: any) => p.name).join(', ')}`);
        this.programAddress = opts.programAddress || this.program.publicKey;
        this.rpcUrl = opts.rpcUrl || 'https://api.devnet.solana.com';
        this.rpc = opts.rpc ?? createSolanaRpc(this.rpcUrl);
        visit(root, getRecordLinkablesVisitor(this.linkables));
    }

    // ---------------------------------------------------------------- codecs and values

    private stack() {
        return new NodeStack([this.root, this.program] as any);
    }

    codecFor(node: any): any {
        return visit(node, getNodeCodecVisitor(this.linkables, { stack: this.stack() }) as any);
    }

    valueOf(valueNode: any): any {
        return visit(valueNode, getValueNodeVisitor(this.linkables, { stack: this.stack() }) as any);
    }

    definedType(name: string): any {
        const t = (this.program.definedTypes ?? []).find((d: any) => d.name === name);
        if (!t) throw new Error(`Unknown defined type "${name}"`);
        return t;
    }

    /**
     * Normalise JSON input coming from an AI agent into the value shapes Codama codecs expect:
     * big integers as bigint, `null` for None options, plain values for Some, enum variant names
     * as strings, bytes as base64 strings.
     */
    normalize(type: any, value: any, depth = 0): any {
        if (depth > 64) throw new Error('Type nesting too deep');
        if (!type) return value;
        switch (type.kind) {
            case 'numberTypeNode': {
                if (value === undefined || value === null) return value;
                const big = /^[iu](64|128)$/.test(type.format);
                if (big) return BigInt(typeof value === 'string' ? value.trim() : value);
                return typeof value === 'string' ? Number(value) : value;
            }
            case 'amountTypeNode':
            case 'solAmountTypeNode':
            case 'dateTimeTypeNode':
                return this.normalize(type.number, value, depth + 1);
            case 'fixedSizeTypeNode':
            case 'sizePrefixTypeNode':
            case 'sentinelTypeNode':
            case 'hiddenPrefixTypeNode':
            case 'hiddenSuffixTypeNode':
            case 'preOffsetTypeNode':
            case 'postOffsetTypeNode':
                return this.normalize(type.type, value, depth + 1);
            case 'definedTypeLinkNode':
                return this.normalize(this.definedType(type.name).type, value, depth + 1);
            case 'optionTypeNode':
            case 'zeroableOptionTypeNode':
            case 'remainderOptionTypeNode': {
                if (value === null || value === undefined) return { __option: 'None' };
                if (typeof value === 'object' && !Array.isArray(value) && '__option' in value) {
                    return value.__option === 'Some'
                        ? { __option: 'Some', value: this.normalize(type.item, value.value, depth + 1) }
                        : { __option: 'None' };
                }
                return { __option: 'Some', value: this.normalize(type.item, value, depth + 1) };
            }
            case 'bytesTypeNode':
                if (typeof value === 'string') return ['base64', value];
                return value;
            case 'arrayTypeNode':
            case 'setTypeNode':
                return Array.isArray(value) ? value.map(v => this.normalize(type.item, v, depth + 1)) : value;
            case 'tupleTypeNode':
                return Array.isArray(value) ? value.map((v, i) => this.normalize(type.items[i], v, depth + 1)) : value;
            case 'mapTypeNode':
                if (value && typeof value === 'object')
                    return Object.fromEntries(
                        Object.entries(value).map(([k, v]) => [k, this.normalize(type.value, v, depth + 1)]),
                    );
                return value;
            case 'structTypeNode': {
                if (!value || typeof value !== 'object') return value;
                const out: any = { ...value };
                for (const f of type.fields ?? []) {
                    if (f.name in value) out[f.name] = this.normalize(f.type, value[f.name], depth + 1);
                    else if (f.defaultValue) out[f.name] = this.valueOf(f.defaultValue);
                }
                return out;
            }
            case 'enumTypeNode': {
                if (typeof value === 'string') return { __kind: pascal(value) };
                if (!value || typeof value !== 'object') return value;
                const kind = pascal(String(value.__kind ?? ''));
                const variant = (type.variants ?? []).find((v: any) => pascal(v.name) === kind);
                if (!variant) throw new Error(`Unknown enum variant "${value.__kind}"`);
                if (variant.kind === 'enumStructVariantTypeNode') {
                    return { ...this.normalize(variant.struct, value, depth + 1), __kind: kind };
                }
                if (variant.kind === 'enumTupleVariantTypeNode') {
                    return { __kind: kind, fields: this.normalize(variant.tuple, value.fields, depth + 1) };
                }
                return { __kind: kind };
            }
            default:
                return value;
        }
    }

    // ---------------------------------------------------------------- discovery

    describe() {
        const p = this.program;
        return {
            program: p.name,
            address: this.programAddress,
            version: p.version,
            rpcUrl: this.rpcUrl,
            instructions: (p.instructions ?? []).map((i: any) => ({
                name: i.name,
                docs: (i.docs ?? []).join(' '),
                accounts: (i.accounts ?? []).map((a: any) => ({
                    name: a.name,
                    signer: a.isSigner === true ? true : a.isSigner === 'either' ? 'either' : false,
                    writable: !!a.isWritable,
                    optional: !!a.isOptional,
                    hasDefault: !!a.defaultValue,
                })),
                arguments: [...(i.arguments ?? []), ...(i.extraArguments ?? [])]
                    .filter((a: any) => a.defaultValueStrategy !== 'omitted')
                    .map((a: any) => ({ name: a.name, type: typeLabel(a.type), hasDefault: !!a.defaultValue })),
            })),
            accounts: (p.accounts ?? []).map((a: any) => ({
                name: a.name,
                docs: (a.docs ?? []).join(' '),
                size: a.size ?? null,
                fields: (a.data?.fields ?? []).map((f: any) => ({ name: f.name, type: typeLabel(f.type) })),
            })),
            types: (p.definedTypes ?? []).map((t: any) => ({ name: t.name, type: typeLabel(t.type, 2) })),
            events: (p.events ?? []).map((e: any) => ({ name: e.name, docs: (e.docs ?? []).join(' '), type: typeLabel(e.data, 2) })),
            errors: (p.errors ?? []).map((e: any) => ({ code: e.code, name: e.name, message: e.message })),
        };
    }

    accountNode(name: string): any {
        const n = (this.program.accounts ?? []).find((a: any) => a.name === name || a.name === camel(name));
        if (!n) throw new Error(`Unknown account type "${name}". Known: ${(this.program.accounts ?? []).map((a: any) => a.name).join(', ')}`);
        return n;
    }

    instructionNode(name: string): any {
        const n = (this.program.instructions ?? []).find((a: any) => a.name === name || a.name === camel(name));
        if (!n) throw new Error(`Unknown instruction "${name}"`);
        return n;
    }

    // ---------------------------------------------------------------- accounts

    /** Does `data` match the discriminators of this account node? */
    matchesAccount(acc: any, data: Uint8Array): boolean {
        const discs = acc.discriminators ?? [];
        if (discs.length === 0) return acc.size != null ? data.length === acc.size : false;
        return this.matchesDiscriminators(discs, acc.data?.fields ?? [], data);
    }

    /** Do all `discriminators` (size, constant, or field with a default value among `fields`) match `data`? */
    matchesDiscriminators(discs: any[], fields: any[], data: Uint8Array): boolean {
        if (!discs.length) return false;
        return discs.every((d: any) => {
            if (d.kind === 'sizeDiscriminatorNode') return data.length === d.size;
            if (d.kind === 'constantDiscriminatorNode') {
                const bytes: Uint8Array = this.codecFor(d.constant.type).encode(this.valueOf(d.constant.value));
                return startsWithAt(data, bytes, d.offset ?? 0);
            }
            if (d.kind === 'fieldDiscriminatorNode') {
                const field = fields.find((f: any) => f.name === d.name);
                if (!field?.defaultValue) return false;
                const bytes: Uint8Array = this.codecFor(field.type).encode(this.valueOf(field.defaultValue));
                return startsWithAt(data, bytes, d.offset ?? 0);
            }
            return false;
        });
    }

    // ---------------------------------------------------------------- instructions and events (decoding)

    /** The instruction of this program whose discriminators match `data` (most specific match first). */
    identifyInstruction(data: Uint8Array): any | undefined {
        const candidates = (this.program.instructions ?? []).filter((ix: any) => this.matchesDiscriminators(ix.discriminators ?? [], ix.arguments ?? [], data));
        return candidates.sort((a: any, b: any) => (b.discriminators?.length ?? 0) - (a.discriminators?.length ?? 0))[0];
    }

    /**
     * Decode one compiled instruction of this program: instruction name, arguments, and accounts by IDL name.
     * Accounts past the IDL's list are returned as `remainingAccounts`.
     */
    decodeInstruction(data: Uint8Array, accountAddresses: string[]) {
        const ix = this.identifyInstruction(data);
        if (!ix) return { program: this.program.name, decoded: false as const, dataBase64: Buffer.from(data).toString('base64'), accounts: accountAddresses, warning: 'Unknown instruction discriminator for this IDL.' };
        let args: any;
        try {
            args = this.codecFor(ix).decode(data);
            for (const a of ix.arguments ?? []) if (a.defaultValueStrategy === 'omitted') delete args[a.name];
        } catch (e: any) {
            args = { decodeError: String(e?.message ?? e) };
        }
        const accounts: Record<string, string | null> = {};
        const defs = ix.accounts ?? [];
        const omitted = (ix.optionalAccountStrategy ?? 'programId') === 'omitted';
        // With the "omitted" strategy, missing optional accounts are dropped from the end of the list first.
        let skip = omitted ? Math.max(0, defs.length - accountAddresses.length) : 0;
        const skipped = new Set<string>();
        for (let j = defs.length - 1; j >= 0 && skip > 0; j--) if (defs[j].isOptional) skipped.add(defs[j].name), skip--;
        let k = 0;
        for (const a of defs) {
            if (skipped.has(a.name)) {
                accounts[a.name] = null;
                continue;
            }
            const addr = accountAddresses[k++];
            accounts[a.name] = addr === undefined || (a.isOptional && !omitted && addr === this.programAddress) ? null : addr;
        }
        const remaining = accountAddresses.slice(k);
        return { program: this.program.name, decoded: true as const, instruction: ix.name, args, accounts, ...(remaining.length ? { remainingAccounts: remaining } : {}) };
    }

    /** The event of this program whose discriminator matches `data` (Anchor `emit!` payload, without the CPI tag). */
    decodeEvent(data: Uint8Array): { event: string; data: any } | undefined {
        for (const ev of this.program.events ?? []) {
            const fields = ev.data?.kind === 'structTypeNode' ? ev.data.fields : ev.data?.type?.fields ?? [];
            if (!this.matchesDiscriminators(ev.discriminators ?? [], fields, data)) continue;
            try {
                return { event: ev.name, data: this.codecFor(ev.data).decode(data) };
            } catch (e: any) {
                return { event: ev.name, data: { decodeError: String(e?.message ?? e) } };
            }
        }
        return undefined;
    }

    /** memcmp/dataSize filters that select accounts of this type in getProgramAccounts. */
    discriminatorFilters(acc: any): any[] {
        const out: any[] = [];
        const b58 = getBase58Decoder();
        for (const d of acc.discriminators ?? []) {
            if (d.kind === 'sizeDiscriminatorNode') out.push({ dataSize: BigInt(d.size) });
            else if (d.kind === 'constantDiscriminatorNode') {
                const bytes = this.codecFor(d.constant.type).encode(this.valueOf(d.constant.value));
                out.push({ memcmp: { offset: BigInt(d.offset ?? 0), bytes: b58.decode(bytes), encoding: 'base58' } });
            } else if (d.kind === 'fieldDiscriminatorNode') {
                const field = (acc.data?.fields ?? []).find((f: any) => f.name === d.name);
                if (field?.defaultValue) {
                    const bytes = this.codecFor(field.type).encode(this.valueOf(field.defaultValue));
                    out.push({ memcmp: { offset: BigInt(d.offset ?? 0), bytes: b58.decode(bytes), encoding: 'base58' } });
                }
            }
        }
        if (out.length === 0 && acc.size != null) out.push({ dataSize: BigInt(acc.size) });
        return out;
    }

    /** Byte offset of a field in an account, if all fields before it have a fixed size. */
    fieldOffset(acc: any, fieldName: string): { offset: number; type: any } {
        let offset = 0;
        for (const f of acc.data?.fields ?? []) {
            if (f.name === fieldName) return { offset, type: f.type };
            const codec = this.codecFor(f.type);
            if (typeof codec.fixedSize !== 'number')
                throw new Error(`Cannot filter on "${fieldName}": field "${f.name}" before it has a variable size. Use a raw memcmp filter.`);
            offset += codec.fixedSize;
        }
        throw new Error(`Account "${acc.name}" has no field "${fieldName}"`);
    }

    decodeAccount(acc: any, data: Uint8Array): any {
        return this.codecFor(acc).decode(data);
    }

    identifyAccount(data: Uint8Array): any | undefined {
        const found = (this.program.accounts ?? []).find((a: any) => this.matchesAccount(a, data));
        if (found) return found;
        // SPL Token-2022 layout: accounts with extensions are longer than their base size (so size discriminators
        // miss them) and carry an AccountType byte at offset 165 (1 = mint, 2 = token account).
        if (data.length > 165 && (data[165] === 1 || data[165] === 2)) {
            const accs = this.program.accounts ?? [];
            const isBase = (a: any, size: number) => (a.discriminators ?? []).some((d: any) => d.kind === 'sizeDiscriminatorNode' && d.size === size);
            const mint = accs.find((a: any) => isBase(a, 82));
            const token = accs.find((a: any) => isBase(a, 165));
            if (mint && token) return data[165] === 1 ? mint : token;
        }
        return undefined;
    }

    async fetchAccount(addr: string, accountType?: string) {
        const res: any = await this.rpc.getAccountInfo(address(addr), { encoding: 'base64' }).send();
        return this.decodeFetched(addr, res.value, accountType);
    }

    /** Decode a getAccountInfo (base64) value with this program's IDL. */
    decodeFetched(addr: string, v: any, accountType?: string) {
        if (!v) return { address: addr, exists: false };
        const data = new Uint8Array(Buffer.from(v.data[0], 'base64'));
        const base = { address: addr, exists: true, owner: v.owner, lamports: v.lamports, executable: v.executable, dataLength: data.length };
        if (v.owner !== this.programAddress) {
            return { ...base, warning: `Account is owned by ${v.owner}, not by ${this.program.name} (${this.programAddress}); not decoded.` };
        }
        const acc = accountType ? this.accountNode(accountType) : this.identifyAccount(data);
        if (!acc) return { ...base, warning: 'Could not identify the account type from its discriminator; pass accountType.', dataBase64: v.data[0] };
        return { ...base, accountType: acc.name, data: this.decodeAccount(acc, data) };
    }

    async findAccounts(input: {
        accountType: string;
        where?: Record<string, unknown>;
        memcmp?: { offset: number; bytes: string }[];
        limit?: number;
    }) {
        const acc = this.accountNode(input.accountType);
        const filters: any[] = this.discriminatorFilters(acc);
        const b58 = getBase58Decoder();
        for (const [field, value] of Object.entries(input.where ?? {})) {
            const { offset, type } = this.fieldOffset(acc, field);
            const bytes = this.codecFor(type).encode(this.normalize(type, value));
            filters.push({ memcmp: { offset: BigInt(offset), bytes: b58.decode(bytes), encoding: 'base58' } });
        }
        for (const m of input.memcmp ?? []) filters.push({ memcmp: { offset: BigInt(m.offset), bytes: m.bytes, encoding: 'base58' } });
        const res: any = await (this.rpc as any)
            .getProgramAccounts(address(this.programAddress), { encoding: 'base64', filters })
            .send();
        const list: any[] = Array.isArray(res) ? res : res.value ?? [];
        const limit = input.limit ?? 20;
        return {
            accountType: acc.name,
            total: list.length,
            returned: Math.min(limit, list.length),
            accounts: list.slice(0, limit).map((r: any) => {
                const data = new Uint8Array(Buffer.from(r.account.data[0], 'base64'));
                let decoded: any;
                try {
                    decoded = this.decodeAccount(acc, data);
                } catch (e: any) {
                    decoded = { decodeError: String(e?.message ?? e) };
                }
                return { address: r.pubkey, lamports: r.account.lamports, data: decoded };
            }),
        };
    }

    // ---------------------------------------------------------------- instructions

    private async resolveSeedValue(seedType: any, valueNode: any, ctx: ResolveCtx): Promise<Uint8Array> {
        if (valueNode.kind === 'accountValueNode') {
            const a = await this.resolveAccount(ctx, valueNode.name);
            if (!a) throw new Error(`PDA seed needs account "${valueNode.name}"`);
            return new Uint8Array(getBase58Encoder().encode(a));
        }
        if (valueNode.kind === 'argumentValueNode') {
            const arg = this.argumentValue(ctx, valueNode.name);
            if (!arg.present) throw new Error(`PDA seed needs argument "${valueNode.name}"`);
            const type = seedType ?? arg.type;
            return this.codecFor(type).encode(arg.fromUser ? this.normalize(type, arg.value) : arg.value);
        }
        if (valueNode.kind === 'programIdValueNode') return new Uint8Array(getBase58Encoder().encode(this.programAddress));
        return this.codecFor(seedType).encode(this.valueOf(valueNode));
    }

    private async derivePda(pdaValue: any, ctx: ResolveCtx): Promise<[string, number]> {
        let pda = pdaValue.pda;
        let ownerAddress = this.programAddress;
        if (pda.kind === 'pdaLinkNode') {
            const progs = [this.program, this.root.program, ...(this.root.additionalPrograms ?? [])];
            const owner = pda.program ? progs.find((p: any) => p.name === pda.program.name) : this.program;
            if (owner && owner !== this.program) ownerAddress = owner.publicKey;
            pda = (owner?.pdas ?? []).find((p: any) => p.name === pdaValue.pda.name);
        }
        if (!pda) throw new Error(`Unknown PDA ${pdaValue.pda.name}`);
        const seeds: Uint8Array[] = [];
        for (const s of pda.seeds ?? []) {
            if (s.kind === 'constantPdaSeedNode') {
                if (s.value.kind === 'programIdValueNode') seeds.push(new Uint8Array(getBase58Encoder().encode(this.programAddress)));
                else seeds.push(this.codecFor(s.type).encode(this.valueOf(s.value)));
            } else {
                let value = (pdaValue.seeds ?? []).find((v: any) => v.name === s.name)?.value;
                // Like Codama's fillDefaultPdaSeedValuesVisitor: a seed with no value takes the instruction's
                // account, then argument, of the same name.
                if (!value && (ctx.ix.accounts ?? []).some((a: any) => a.name === s.name)) value = { kind: 'accountValueNode', name: s.name };
                if (!value && [...(ctx.ix.arguments ?? []), ...(ctx.ix.extraArguments ?? [])].some((a: any) => a.name === s.name)) value = { kind: 'argumentValueNode', name: s.name };
                if (!value) throw new Error(`PDA ${pda.name}: no value for seed "${s.name}"`);
                seeds.push(await this.resolveSeedValue(s.type, value, ctx));
            }
        }
        let programAddress = pda.programId ?? ownerAddress;
        if (pdaValue.programId) {
            const p = pdaValue.programId;
            if (p.kind === 'publicKeyValueNode') programAddress = p.publicKey;
            else if (p.kind === 'accountValueNode') programAddress = (await this.resolveAccount(ctx, p.name)) ?? programAddress;
        }
        const [pdaAddress, bump] = await getProgramDerivedAddress({ programAddress: address(programAddress), seeds });
        return [pdaAddress, bump];
    }

    /** An instruction argument (or extra argument) as seen by defaults and conditions: given, defaulted, or absent. */
    private argumentValue(ctx: ResolveCtx, name: string): { present: boolean; value?: any; type?: any; fromUser?: boolean } {
        const node = [...(ctx.ix.arguments ?? []), ...(ctx.ix.extraArguments ?? [])].find((a: any) => a.name === name);
        if (name in ctx.args && ctx.args[name] !== undefined && node?.defaultValueStrategy !== 'omitted')
            return { present: ctx.args[name] !== null, value: ctx.args[name], type: node?.type, fromUser: true };
        const dv = node?.defaultValue;
        if (dv && !CONTEXTUAL_VALUE_KINDS.has(dv.kind)) return { present: true, value: this.valueOf(dv), type: node.type, fromUser: false };
        return { present: false, type: node?.type };
    }

    /**
     * Evaluate a conditionalValueNode's condition: true/false, or undefined when it depends on a resolver
     * (custom client code that a generic server cannot run).
     */
    private async evalCondition(cv: any, ctx: ResolveCtx, depth: number): Promise<boolean | undefined> {
        const c = cv.condition;
        if (c.kind === 'accountValueNode') {
            const a = await this.resolveAccount(ctx, c.name, depth + 1);
            if (!cv.value) return !!a;
            if (cv.value.kind === 'publicKeyValueNode') return a === cv.value.publicKey;
            return false;
        }
        if (c.kind === 'argumentValueNode') {
            const arg = this.argumentValue(ctx, c.name);
            if (!cv.value) return arg.present;
            if (!arg.present || !arg.type) return false;
            const enc = (v: any) => Buffer.from(this.codecFor(arg.type).encode(v)).toString('hex');
            try {
                return enc(arg.fromUser ? this.normalize(arg.type, arg.value) : arg.value) === enc(this.valueOf(cv.value));
            } catch {
                return false;
            }
        }
        return undefined; // resolverValueNode
    }

    /** Resolve a default value node to an address (account defaults). */
    private async resolveAddressValue(dv: any, ctx: ResolveCtx, name: string, depth: number): Promise<string | undefined> {
        switch (dv?.kind) {
            case 'publicKeyValueNode':
                return dv.publicKey;
            case 'programIdValueNode':
                return this.programAddress;
            case 'identityValueNode':
            case 'payerValueNode':
                return ctx.feePayer;
            case 'accountValueNode':
                return this.resolveAccount(ctx, dv.name, depth + 1);
            case 'argumentValueNode': {
                const arg = this.argumentValue(ctx, dv.name);
                return arg.present ? String(arg.value) : undefined;
            }
            case 'pdaValueNode': {
                const [addr, bump] = await this.derivePda(dv, ctx);
                ctx.bumps[name] = bump;
                return addr;
            }
            case 'conditionalValueNode': {
                const ok = await this.evalCondition(dv, ctx, depth);
                if (ok === undefined) {
                    ctx.unresolved.push(`${name} (its default depends on the client resolver "${dv.condition.name}")`);
                    return undefined;
                }
                return this.resolveAddressValue(ok ? dv.ifTrue : dv.ifFalse, ctx, name, depth + 1);
            }
            default:
                return undefined; // resolverValueNode: the caller must pass the account
        }
    }

    /** Resolve an argument default (value nodes, other arguments, accounts, PDA bumps, conditionals). */
    private async resolveArgumentDefault(a: any, dv: any, ctx: ResolveCtx, depth = 0): Promise<any> {
        if (depth > 16) throw new Error(`Circular default for argument "${a.name}"`);
        switch (dv?.kind) {
            case undefined:
                return undefined;
            case 'argumentValueNode': {
                const arg = this.argumentValue(ctx, dv.name);
                if (!arg.present) return undefined;
                return arg.fromUser ? this.normalize(a.type, arg.value) : arg.value;
            }
            case 'accountValueNode':
                return this.resolveAccount(ctx, dv.name);
            case 'identityValueNode':
            case 'payerValueNode':
                return ctx.feePayer;
            case 'programIdValueNode':
                return this.programAddress;
            case 'accountBumpValueNode': {
                const addr = await this.resolveAccount(ctx, dv.name);
                if (dv.name in ctx.bumps) return ctx.bumps[dv.name];
                // The account was given: derive its PDA default anyway to get the bump, and check it is the same address.
                const node = (ctx.ix.accounts ?? []).find((x: any) => x.name === dv.name);
                if (node?.defaultValue?.kind === 'pdaValueNode') {
                    const [pda, bump] = await this.derivePda(node.defaultValue, ctx);
                    if (pda === addr) return bump;
                }
                return undefined;
            }
            case 'conditionalValueNode': {
                const ok = await this.evalCondition(dv, ctx, depth);
                if (ok === undefined) return undefined;
                return this.resolveArgumentDefault(a, ok ? dv.ifTrue : dv.ifFalse, ctx, depth + 1);
            }
            case 'pdaValueNode':
                return (await this.derivePda(dv, ctx))[0];
            case 'resolverValueNode':
                return undefined;
            default:
                return this.valueOf(dv);
        }
    }

    private async resolveAccount(ctx: ResolveCtx, name: string, depth = 0): Promise<string | undefined> {
        if (name in ctx.resolved) return ctx.resolved[name];
        if (depth > 16) throw new Error(`Circular default for account "${name}"`);
        const node = (ctx.ix.accounts ?? []).find((a: any) => a.name === name);
        if (!node) throw new Error(`Instruction ${ctx.ix.name} has no account "${name}"`);
        let value: string | undefined = ctx.given[name];
        const dv = node.defaultValue;
        if (!value && dv) {
            ctx.resolved[name] = undefined; // guards against self-references while resolving
            value = await this.resolveAddressValue(dv, ctx, name, depth);
            if (value) ctx.defaulted.push(name);
        }
        ctx.resolved[name] = value;
        return value;
    }

    async buildInstruction(input: BuildInstructionInput) {
        const ix = this.instructionNode(input.instruction);
        const ctx: ResolveCtx = { ix, given: input.accounts ?? {}, args: input.args ?? {}, feePayer: input.feePayer, resolved: {}, defaulted: [], bumps: {}, unresolved: [], warnings: [] };

        // Arguments: user values, defaults (incl. PDA bumps and conditionals), omitted constants (discriminators).
        const args: Record<string, unknown> = {};
        for (const a of ix.arguments ?? []) {
            if (a.defaultValueStrategy !== 'omitted' && a.name in ctx.args) args[a.name] = this.normalize(a.type, ctx.args[a.name]);
            else if (a.defaultValue) {
                const v = await this.resolveArgumentDefault(a, a.defaultValue, ctx);
                if (v === undefined) throw new Error(`Missing argument "${a.name}" (${typeLabel(a.type)}): its default could not be resolved, pass it in "args".`);
                args[a.name] = v;
            } else throw new Error(`Missing argument "${a.name}" (${typeLabel(a.type)})`);
        }
        const data: Uint8Array = this.codecFor(ix).encode(args);

        // Accounts in IDL order.
        const metas: { address: any; role: AccountRole }[] = [];
        const missing: string[] = [];
        const signers: string[] = [];
        for (const a of ix.accounts ?? []) {
            const addr = await this.resolveAccount(ctx, a.name);
            if (!addr) {
                if (a.isOptional) {
                    const why = ctx.unresolved.find(u => u.startsWith(`${a.name} (`));
                    if (why) ctx.warnings.push(`Optional account ${why} was left out: pass it in "accounts" if the instruction needs it.`);
                    if ((ix.optionalAccountStrategy ?? 'programId') === 'programId')
                        metas.push({ address: address(this.programAddress), role: AccountRole.READONLY });
                    continue;
                }
                missing.push(a.name);
                continue;
            }
            const signer = a.isSigner === true || (a.isSigner === 'either' && addr === input.feePayer);
            if (signer) signers.push(`${a.name}=${addr}`);
            const role = signer
                ? a.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER
                : a.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY;
            metas.push({ address: address(addr), role });
        }
        if (missing.length)
            throw new Error(
                `Missing accounts for ${ix.name}: ${missing.join(', ')}. Pass them in "accounts".` +
                    (ctx.unresolved.length ? ` Not derivable here: ${[...new Set(ctx.unresolved)].join('; ')}.` : ''),
            );
        for (const r of input.remainingAccounts ?? []) {
            const role = r.isSigner
                ? r.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER
                : r.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY;
            metas.push({ address: address(r.address), role });
        }
        return {
            instruction: { programAddress: address(this.programAddress), accounts: metas, data },
            resolvedAccounts: ctx.resolved,
            defaultedAccounts: ctx.defaulted,
            requiredSigners: signers,
            warnings: ctx.warnings,
        };
    }

    /** Build an UNSIGNED transaction for one instruction of this program and simulate it. */
    async buildTransaction(input: BuildInstructionInput & TxOptions) {
        return new McpRuntime(this.root, { rpc: this.rpc, rpcUrl: this.rpcUrl, programAddress: this.programAddress, programs: [this.program.name] }).buildTransaction({
            ...input,
            program: this.program.name,
        });
    }

    explainError(err: any): string | undefined {
        const custom = err?.InstructionError?.[1]?.Custom;
        if (custom === undefined) return undefined;
        const e = (this.program.errors ?? []).find((x: any) => Number(x.code) === Number(custom));
        return e ? `${e.name} (${e.code}): ${e.message}` : `Custom program error ${custom}`;
    }
}

export type BuildInstructionInput = {
    instruction: string;
    feePayer: string;
    accounts?: Record<string, string>;
    args?: Record<string, unknown>;
    remainingAccounts?: { address: string; isWritable?: boolean; isSigner?: boolean }[];
};

export type TxOptions = {
    /** simulate with sigVerify=false (default true) */
    simulate?: boolean;
    /** priority fee in micro-lamports per compute unit, or "auto" (75th percentile of recent fees on the writable accounts) */
    computeUnitPrice?: number | string;
    /** compute unit limit, or "auto" (simulate, then units consumed + 10%). Default: "auto" when a price is set. */
    computeUnitLimit?: number | string;
};

export type TxInstructionInput = Omit<BuildInstructionInput, 'feePayer'> & { program?: string };

export const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
export const MAX_COMPUTE_UNITS = 1_400_000;

/** ComputeBudget SetComputeUnitLimit (discriminator 2, u32 LE). */
export function setComputeUnitLimitInstruction(units: number) {
    const data = new Uint8Array(5);
    data[0] = 2;
    new DataView(data.buffer).setUint32(1, units, true);
    return { programAddress: address(COMPUTE_BUDGET_PROGRAM), accounts: [], data };
}

/** ComputeBudget SetComputeUnitPrice (discriminator 3, u64 LE micro-lamports). */
export function setComputeUnitPriceInstruction(microLamports: bigint) {
    const data = new Uint8Array(9);
    data[0] = 3;
    new DataView(data.buffer).setBigUint64(1, microLamports, true);
    return { programAddress: address(COMPUTE_BUDGET_PROGRAM), accounts: [], data };
}

/**
 * All the programs of an IDL (main + additionalPrograms, or a chosen subset) behind one MCP server:
 * one RPC client, account decoding by owner, and transactions mixing instructions of several programs
 * with compute-budget instructions (priority fee, CU limit from simulation).
 */
export class McpRuntime {
    readonly root: any;
    readonly rpcUrl: string;
    readonly rpc: ReturnType<typeof createSolanaRpc>;
    readonly runtimes: ProgramRuntime[];
    readonly main: ProgramRuntime;

    constructor(
        root: any,
        opts: { rpcUrl?: string; programAddress?: string; programs?: string[]; rpc?: ReturnType<typeof createSolanaRpc> } = {},
    ) {
        this.root = root;
        this.rpcUrl = opts.rpcUrl || 'https://api.devnet.solana.com';
        this.rpc = opts.rpc ?? createSolanaRpc(this.rpcUrl);
        const all = [root.program, ...(root.additionalPrograms ?? [])].map((p: any) => p.name);
        const names = opts.programs?.length ? opts.programs : all;
        this.runtimes = names.map((name, i) =>
            new ProgramRuntime(root, {
                programName: name,
                rpc: this.rpc,
                rpcUrl: this.rpcUrl,
                // PROGRAM_ADDRESS overrides the main program only
                programAddress: i === 0 ? opts.programAddress : undefined,
            }),
        );
        this.main = this.runtimes[0];
    }

    get(program?: string): ProgramRuntime {
        if (!program) return this.main;
        const rt = this.runtimes.find(r => r.program.name === program || r.program.name === camel(program) || r.programAddress === program);
        if (!rt) throw new Error(`Unknown program "${program}". Known: ${this.runtimes.map(r => r.program.name).join(', ')}`);
        return rt;
    }

    describe(program?: string) {
        const d: any = this.get(program).describe();
        if (this.runtimes.length > 1)
            d.otherPrograms = this.runtimes
                .filter(r => r.program.name !== d.program)
                .map(r => ({ name: r.program.name, address: r.programAddress, instructions: (r.program.instructions ?? []).length, accounts: (r.program.accounts ?? []).length }));
        return d;
    }

    async fetchAccount(addr: string, accountType?: string, program?: string) {
        const res: any = await this.rpc.getAccountInfo(address(addr), { encoding: 'base64' }).send();
        let rt: ProgramRuntime | undefined;
        if (program) rt = this.get(program);
        else if (res.value) rt = this.runtimes.find(r => r.programAddress === res.value.owner);
        if (!rt && accountType) rt = this.runtimes.find(r => (r.program.accounts ?? []).some((a: any) => a.name === accountType || a.name === camel(accountType)));
        return (rt ?? this.main).decodeFetched(addr, res.value, accountType);
    }

    async findAccounts(input: Parameters<ProgramRuntime['findAccounts']>[0] & { program?: string }) {
        const rt = input.program
            ? this.get(input.program)
            : this.runtimes.find(r => (r.program.accounts ?? []).some((a: any) => a.name === input.accountType || a.name === camel(input.accountType))) ?? this.main;
        return { program: rt.program.name, ...(await rt.findAccounts(input)) };
    }

    /**
     * Build an UNSIGNED v0 transaction from one instruction (`instruction`, `accounts`, `args`) or several
     * (`instructions: [{ program, instruction, accounts, args }]`, executed in order), add compute-budget
     * instructions if asked, and simulate it (sigVerify off).
     */
    async buildTransaction(input: Partial<BuildInstructionInput> & TxOptions & { feePayer: string; program?: string; instructions?: TxInstructionInput[] }) {
        if (!input.feePayer) throw new Error('feePayer is required');
        const list: TxInstructionInput[] = input.instructions?.length
            ? input.instructions
            : input.instruction
              ? [{ program: input.program, instruction: input.instruction, accounts: input.accounts, args: input.args, remainingAccounts: input.remainingAccounts }]
              : [];
        if (!list.length) throw new Error('Give "instruction" (one) or "instructions" (several).');
        const built: any[] = [];
        for (const [i, item] of list.entries()) {
            const rt = this.get(item.program ?? input.program);
            try {
                const b = await rt.buildInstruction({ ...item, feePayer: input.feePayer });
                built.push({ rt, item, ...b });
            } catch (e: any) {
                throw new Error(list.length > 1 ? `instructions[${i}] (${rt.program.name}.${item.instruction}): ${e?.message ?? e}` : (e?.message ?? String(e)));
            }
        }

        // Priority fee.
        let price: bigint | undefined;
        let priceSource: string | undefined;
        if (input.computeUnitPrice === 'auto') {
            const writable = [...new Set(built.flatMap(b => b.instruction.accounts.filter((m: any) => m.role === AccountRole.WRITABLE || m.role === AccountRole.WRITABLE_SIGNER).map((m: any) => String(m.address))))].slice(0, 128);
            const fees: any[] = await (this.rpc as any).getRecentPrioritizationFees(writable.map(a => address(a))).send();
            const values = fees.map(f => BigInt(f.prioritizationFee)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
            price = values.length ? values[Math.min(values.length - 1, Math.floor(values.length * 0.75))] : 0n;
            priceSource = `75th percentile of getRecentPrioritizationFees over ${values.length} slots for ${writable.length} writable accounts`;
        } else if (input.computeUnitPrice !== undefined && input.computeUnitPrice !== null && input.computeUnitPrice !== '') {
            price = BigInt(input.computeUnitPrice);
            priceSource = 'given';
        }
        const limitIn = input.computeUnitLimit ?? (price !== undefined ? 'auto' : undefined);
        const autoLimit = limitIn === 'auto';
        let limit: number | undefined = autoLimit ? MAX_COMPUTE_UNITS : limitIn !== undefined ? Number(limitIn) : undefined;
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > MAX_COMPUTE_UNITS))
            throw new Error(`computeUnitLimit must be an integer in 1..${MAX_COMPUTE_UNITS} or "auto"`);

        const { value: latestBlockhash } = await this.rpc.getLatestBlockhash().send();
        const compile = (cuLimit: number | undefined) => {
            const ixs: any[] = [];
            if (cuLimit !== undefined) ixs.push(setComputeUnitLimitInstruction(cuLimit));
            if (price !== undefined) ixs.push(setComputeUnitPriceInstruction(price));
            ixs.push(...built.map(b => b.instruction));
            const message = pipe(
                createTransactionMessage({ version: 0 }),
                m => setTransactionMessageFeePayer(address(input.feePayer), m),
                m => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
                m => appendTransactionMessageInstructions(ixs, m),
            );
            const tx: any = compileTransaction(message as any);
            return { tx, base64: getBase64EncodedWireTransaction(tx) };
        };
        const simulate = async (b64: string) => {
            const sim: any = await this.rpc.simulateTransaction(b64 as any, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true }).send();
            const out: any = { err: sim.value.err, logs: sim.value.logs, unitsConsumed: sim.value.unitsConsumed };
            const events = this.decodeLogs(sim.value.logs ?? []);
            if (events.length) out.events = events;
            if (sim.value.err) out.hint = this.explainError(sim.value.err, built.length + (limit !== undefined ? 1 : 0) + (price !== undefined ? 1 : 0), built);
            return out;
        };

        let compiled = compile(limit);
        let simulation: any = undefined;
        if (autoLimit) {
            const first = await simulate(compiled.base64);
            if (first.err) simulation = first; // keep the generous limit; the error is what matters
            else {
                limit = Math.min(MAX_COMPUTE_UNITS, Math.ceil(Number(first.unitsConsumed) * 1.1) + 300);
                compiled = compile(limit);
            }
        }
        if (!simulation && input.simulate !== false) simulation = await simulate(compiled.base64);

        const signatures = Object.keys(compiled.tx.signatures).length;
        const priorityFeeLamports = price !== undefined ? (price * BigInt(limit ?? 200_000 * built.length) + 999_999n) / 1_000_000n : 0n;
        const perIx = built.map(b => ({
            program: b.rt.program.name,
            instruction: b.item.instruction,
            resolvedAccounts: b.resolvedAccounts,
            defaultedAccounts: b.defaultedAccounts,
            dataBase64: Buffer.from(b.instruction.data).toString('base64'),
            ...(b.warnings?.length ? { warnings: b.warnings } : {}),
        }));
        return {
            ...(list.length === 1 ? { instruction: list[0].instruction, resolvedAccounts: perIx[0].resolvedAccounts, defaultedAccounts: perIx[0].defaultedAccounts, dataBase64: perIx[0].dataBase64, ...(perIx[0].warnings ? { warnings: perIx[0].warnings } : {}) } : {}),
            instructions: perIx,
            transactionBase64: compiled.base64,
            unsigned: true,
            requiredSigners: [...new Set([`feePayer=${input.feePayer}`, ...built.flatMap(b => b.requiredSigners)])],
            computeBudget: {
                computeUnitLimit: limit ?? null,
                limitSource: autoLimit ? (simulation?.err ? 'auto (simulation failed: kept max)' : 'auto: units consumed in simulation + 10%') : limit !== undefined ? 'given' : 'none (runtime default)',
                computeUnitPriceMicroLamports: price ?? null,
                priceSource: priceSource ?? 'none',
            },
            estimatedFeeLamports: (BigInt(signatures) * 5000n + priorityFeeLamports).toString(),
            simulation,
            note: 'Unsigned transaction. Sign it in your own wallet; this server never holds keys.',
        };
    }

    /** The runtime of an exposed program, by address. */
    byAddress(programAddress: string): ProgramRuntime | undefined {
        return this.runtimes.find(r => r.programAddress === programAddress);
    }

    /**
     * Decode the events in transaction or simulation logs: Anchor `emit!` writes "Program data: <base64>" while the
     * emitting program is on top of the invoke stack. Returns the events of the exposed programs, in order, with the
     * index of the top-level instruction that produced them.
     */
    decodeLogs(logs: string[]) {
        const events: { program: string; event: string; data: any; instructionIndex: number; source: 'log' }[] = [];
        const stack: string[] = [];
        let top = -1;
        for (const line of logs ?? []) {
            let m = /^Program (\w+) invoke \[(\d+)\]/.exec(line);
            if (m) {
                if (m[2] === '1') top++;
                stack.push(m[1]);
                continue;
            }
            m = /^Program (\w+) (success|failed)/.exec(line);
            if (m) {
                stack.pop();
                continue;
            }
            if (line.startsWith('Program data: ')) {
                const rt = this.byAddress(stack[stack.length - 1]);
                if (!rt) continue;
                for (const chunk of line.slice('Program data: '.length).trim().split(/\s+/)) {
                    const ev = rt.decodeEvent(new Uint8Array(Buffer.from(chunk, 'base64')));
                    if (ev) events.push({ program: rt.program.name, ...ev, instructionIndex: top, source: 'log' });
                }
            }
        }
        return events;
    }

    /**
     * Fetch a confirmed transaction by signature and decode it with the exposed IDLs: every top-level and inner
     * instruction of an exposed program (name, arguments, accounts by name), events (from logs and Anchor event CPIs),
     * the error mapped to the IDL, and token balance changes. Other programs are listed undecoded.
     */
    async getTransaction(sig: string, opts: { commitment?: 'confirmed' | 'finalized' } = {}) {
        const commitment = opts.commitment ?? 'confirmed';
        const fetch = (v: number) => (this.rpc as any).getTransaction(toSignature(sig), { encoding: 'json', maxSupportedTransactionVersion: v, commitment }).send();
        let tx: any;
        try {
            tx = await fetch(1);
        } catch {
            tx = await fetch(0); // nodes that only know legacy and v0 transactions
        }
        if (!tx) return { signature: sig, found: false, note: `Not found at commitment "${commitment}" (too recent, too old for this RPC, or wrong cluster: ${this.rpcUrl}).` };
        const msg = tx.transaction.message;
        const meta = tx.meta ?? {};
        const keys: string[] = [...msg.accountKeys, ...(meta.loadedAddresses?.writable ?? []), ...(meta.loadedAddresses?.readonly ?? [])].map(String);
        const b58 = getBase58Encoder();
        const undecoded = new Set<string>();
        const events: any[] = [];
        const decodeOne = (ci: any, index: number, extra: Record<string, unknown> = {}) => {
            const programAddress = keys[Number(ci.programIdIndex)];
            const accounts = (ci.accounts ?? []).map((i: any) => keys[Number(i)]);
            const data = new Uint8Array(b58.encode(String(ci.data ?? '')));
            const rt = this.byAddress(programAddress);
            if (!rt) {
                undecoded.add(programAddress);
                return { programAddress, decoded: false, ...extra };
            }
            if (startsWithAt(data, ANCHOR_EVENT_IX_TAG, 0)) {
                const ev = rt.decodeEvent(data.subarray(8));
                if (ev) {
                    events.push({ program: rt.program.name, ...ev, instructionIndex: index, source: 'cpi' });
                    return { programAddress, program: rt.program.name, decoded: true, eventCpi: ev.event, ...extra };
                }
            }
            return { programAddress, ...rt.decodeInstruction(data, accounts), ...extra };
        };
        const inner = new Map<number, any[]>();
        for (const group of meta.innerInstructions ?? []) inner.set(Number(group.index), group.instructions);
        const instructions = msg.instructions.map((ci: any, i: number) => {
            const out: any = { index: i, ...decodeOne(ci, i) };
            const list = inner.get(i);
            if (list?.length) out.inner = list.map((x: any) => decodeOne(x, i, x.stackHeight != null ? { stackHeight: Number(x.stackHeight) } : {}));
            return out;
        });
        const logEvents = this.decodeLogs(meta.logMessages ?? []);
        const allEvents = [...logEvents, ...events].sort((a, b) => a.instructionIndex - b.instructionIndex);
        let error: string | undefined;
        if (meta.err) {
            const failed = [...(meta.logMessages ?? [])].reverse().map(l => /^Program (\w+) failed/.exec(l)?.[1]).find(Boolean);
            const rt = failed ? this.byAddress(failed) : undefined;
            const ixErr = meta.err?.InstructionError;
            error = rt?.explainError(meta.err) ?? (ixErr ? `instruction ${Number(ixErr[0])} failed: ${toJson(ixErr[1], 0)}` : toJson(meta.err, 0));
            if (rt) error = `${rt.program.name}: ${error}`;
        }
        const tokenChanges: any[] = [];
        const pre = new Map<number, any>((meta.preTokenBalances ?? []).map((b: any) => [Number(b.accountIndex), b]));
        for (const post of meta.postTokenBalances ?? []) {
            const before = pre.get(Number(post.accountIndex));
            const delta = BigInt(post.uiTokenAmount.amount) - BigInt(before?.uiTokenAmount.amount ?? 0);
            if (delta !== 0n) tokenChanges.push({ account: keys[Number(post.accountIndex)], mint: post.mint, owner: post.owner ?? null, change: delta.toString(), decimals: Number(post.uiTokenAmount.decimals) });
        }
        return {
            signature: sig,
            found: true,
            slot: tx.slot,
            blockTime: tx.blockTime ?? null,
            version: tx.version ?? 'legacy',
            status: meta.err ? 'failed' : 'success',
            ...(meta.err ? { err: meta.err, error } : {}),
            feeLamports: meta.fee,
            computeUnitsConsumed: meta.computeUnitsConsumed ?? null,
            feePayer: keys[0],
            instructions,
            events: allEvents,
            tokenBalanceChanges: tokenChanges,
            undecodedPrograms: [...undecoded],
            logs: meta.logMessages ?? [],
        };
    }

    /** Map a simulation error to the IDL error of the program whose instruction failed. */
    explainError(err: any, _count: number, built: any[]): string | undefined {
        const ixErr = err?.InstructionError;
        if (!ixErr) return undefined;
        const offset = (built.length < _count ? _count - built.length : 0);
        const b = built[Number(ixErr[0]) - offset];
        if (!b) return ixErr[1]?.Custom !== undefined ? `Compute budget instruction failed (Custom ${ixErr[1].Custom})` : undefined;
        const where = `instruction ${Number(ixErr[0])} (${b.rt.program.name}.${b.item.instruction})`;
        const hint = b.rt.explainError(err);
        return hint ? `${where}: ${hint}` : `${where} failed: ${toJson(ixErr[1], 0)}`;
    }
}

/**
 * Run one MCP tool call against a runtime: the generic tools plus the per-instruction `ix_*` tools.
 * Shared by generated servers and `codama-mcp serve`.
 */
export async function callTool(runtime: McpRuntime, instructionTools: Record<string, { program: string; instruction: string }>, name: string, a: any): Promise<unknown> {
    if (name === 'describe_program') return runtime.describe(a.program);
    if (name === 'fetch_account') return runtime.fetchAccount(a.address, a.accountType, a.program);
    if (name === 'find_accounts') return runtime.findAccounts(a);
    if (name === 'build_transaction') return runtime.buildTransaction(a);
    if (name === 'get_transaction') {
        const { logs, ...tx }: any = await runtime.getTransaction(a.signature, { commitment: a.commitment });
        return a.includeLogs ? { ...tx, logs } : tx;
    }
    if (name in instructionTools) return runtime.buildTransaction({ ...a, ...instructionTools[name], instructions: undefined });
    throw new Error(`Unknown tool ${name}`);
}

type ResolveCtx = {
    ix: any;
    given: Record<string, string>;
    args: Record<string, unknown>;
    feePayer: string;
    resolved: Record<string, string | undefined>;
    defaulted: string[];
    bumps: Record<string, number>;
    unresolved: string[];
    warnings: string[];
};

const CONTEXTUAL_VALUE_KINDS = new Set([
    'accountValueNode',
    'accountBumpValueNode',
    'argumentValueNode',
    'conditionalValueNode',
    'identityValueNode',
    'payerValueNode',
    'pdaValueNode',
    'programIdValueNode',
    'resolverValueNode',
]);

/** Anchor's event-CPI instruction tag (`emit_cpi!`): sha256("anchor:event")[..8], little-endian u64 0x1d9acb512ea545e4. */
export const ANCHOR_EVENT_IX_TAG = new Uint8Array([0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d]);

function startsWithAt(data: Uint8Array, bytes: Uint8Array, offset: number): boolean {
    if (data.length < offset + bytes.length) return false;
    for (let i = 0; i < bytes.length; i++) if (data[offset + i] !== bytes[i]) return false;
    return true;
}

/** Short human-readable label of a Codama type node. */
export function typeLabel(t: any, depth = 1): string {
    if (!t) return 'unknown';
    switch (t.kind) {
        case 'numberTypeNode':
            return t.format;
        case 'amountTypeNode':
        case 'solAmountTypeNode':
        case 'dateTimeTypeNode':
            return typeLabel(t.number, depth);
        case 'publicKeyTypeNode':
            return 'publicKey';
        case 'booleanTypeNode':
            return 'bool';
        case 'stringTypeNode':
            return 'string';
        case 'bytesTypeNode':
            return 'bytes';
        case 'definedTypeLinkNode':
            return t.name;
        case 'optionTypeNode':
        case 'zeroableOptionTypeNode':
        case 'remainderOptionTypeNode':
            return `option<${typeLabel(t.item, depth)}>`;
        case 'arrayTypeNode':
            return `${typeLabel(t.item, depth)}[]`;
        case 'setTypeNode':
            return `set<${typeLabel(t.item, depth)}>`;
        case 'mapTypeNode':
            return `map<${typeLabel(t.key, depth)},${typeLabel(t.value, depth)}>`;
        case 'tupleTypeNode':
            return `(${(t.items ?? []).map((i: any) => typeLabel(i, depth)).join(', ')})`;
        case 'fixedSizeTypeNode':
        case 'sizePrefixTypeNode':
        case 'sentinelTypeNode':
        case 'hiddenPrefixTypeNode':
        case 'hiddenSuffixTypeNode':
        case 'preOffsetTypeNode':
        case 'postOffsetTypeNode':
            return typeLabel(t.type, depth);
        case 'structTypeNode':
            return depth > 0 ? `{ ${(t.fields ?? []).map((f: any) => `${f.name}: ${typeLabel(f.type, depth - 1)}`).join(', ')} }` : 'struct';
        case 'enumTypeNode':
            return `enum(${(t.variants ?? []).map((v: any) => v.name).join(' | ')})`;
        default:
            return t.kind.replace(/TypeNode$/, '');
    }
}
