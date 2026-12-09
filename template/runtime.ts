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
    appendTransactionMessageInstruction,
    compileTransaction,
    createSolanaRpc,
    createTransactionMessage,
    getBase58Decoder,
    getBase58Encoder,
    getBase64EncodedWireTransaction,
    getProgramDerivedAddress,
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

    constructor(root: any, opts: { rpcUrl?: string; programAddress?: string } = {}) {
        this.root = root;
        this.program = root.program;
        this.programAddress = opts.programAddress || this.program.publicKey;
        this.rpcUrl = opts.rpcUrl || 'https://api.devnet.solana.com';
        this.rpc = createSolanaRpc(this.rpcUrl);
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
                arguments: (i.arguments ?? [])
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
        return discs.every((d: any) => {
            if (d.kind === 'sizeDiscriminatorNode') return data.length === d.size;
            if (d.kind === 'constantDiscriminatorNode') {
                const bytes: Uint8Array = this.codecFor(d.constant.type).encode(this.valueOf(d.constant.value));
                return startsWithAt(data, bytes, d.offset ?? 0);
            }
            if (d.kind === 'fieldDiscriminatorNode') {
                const field = (acc.data?.fields ?? []).find((f: any) => f.name === d.name);
                if (!field?.defaultValue) return false;
                const bytes: Uint8Array = this.codecFor(field.type).encode(this.valueOf(field.defaultValue));
                return startsWithAt(data, bytes, d.offset ?? 0);
            }
            return false;
        });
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
        return (this.program.accounts ?? []).find((a: any) => this.matchesAccount(a, data));
    }

    async fetchAccount(addr: string, accountType?: string) {
        const res: any = await this.rpc.getAccountInfo(address(addr), { encoding: 'base64' }).send();
        if (!res.value) return { address: addr, exists: false };
        const v = res.value;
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
            if (!(valueNode.name in ctx.args)) throw new Error(`PDA seed needs argument "${valueNode.name}"`);
            const argNode = (ctx.ix.arguments ?? []).find((a: any) => a.name === valueNode.name);
            const type = seedType ?? argNode?.type;
            return this.codecFor(type).encode(this.normalize(type, ctx.args[valueNode.name]));
        }
        if (valueNode.kind === 'programIdValueNode') return new Uint8Array(getBase58Encoder().encode(this.programAddress));
        return this.codecFor(seedType).encode(this.valueOf(valueNode));
    }

    private async derivePda(pdaValue: any, ctx: ResolveCtx): Promise<string> {
        const pda =
            pdaValue.pda.kind === 'pdaLinkNode'
                ? (this.program.pdas ?? []).find((p: any) => p.name === pdaValue.pda.name)
                : pdaValue.pda;
        if (!pda) throw new Error(`Unknown PDA ${pdaValue.pda.name}`);
        const seeds: Uint8Array[] = [];
        for (const s of pda.seeds ?? []) {
            if (s.kind === 'constantPdaSeedNode') {
                if (s.value.kind === 'programIdValueNode') seeds.push(new Uint8Array(getBase58Encoder().encode(this.programAddress)));
                else seeds.push(this.codecFor(s.type).encode(this.valueOf(s.value)));
            } else {
                const given = (pdaValue.seeds ?? []).find((v: any) => v.name === s.name);
                if (!given) throw new Error(`PDA ${pda.name}: no value for seed "${s.name}"`);
                seeds.push(await this.resolveSeedValue(s.type, given.value, ctx));
            }
        }
        let programAddress = pda.programId ?? this.programAddress;
        if (pdaValue.programId) {
            const p = pdaValue.programId;
            if (p.kind === 'publicKeyValueNode') programAddress = p.publicKey;
            else if (p.kind === 'accountValueNode') programAddress = (await this.resolveAccount(ctx, p.name)) ?? programAddress;
        }
        const [pdaAddress] = await getProgramDerivedAddress({ programAddress: address(programAddress), seeds });
        return pdaAddress;
    }

    private async resolveAccount(ctx: ResolveCtx, name: string, depth = 0): Promise<string | undefined> {
        if (name in ctx.resolved) return ctx.resolved[name];
        if (depth > 16) throw new Error(`Circular default for account "${name}"`);
        const node = (ctx.ix.accounts ?? []).find((a: any) => a.name === name);
        if (!node) throw new Error(`Instruction ${ctx.ix.name} has no account "${name}"`);
        let value: string | undefined = ctx.given[name];
        const dv = node.defaultValue;
        if (!value && dv) {
            switch (dv.kind) {
                case 'publicKeyValueNode':
                    value = dv.publicKey;
                    break;
                case 'programIdValueNode':
                    value = this.programAddress;
                    break;
                case 'identityValueNode':
                case 'payerValueNode':
                    value = ctx.feePayer;
                    break;
                case 'accountValueNode':
                    value = await this.resolveAccount(ctx, dv.name, depth + 1);
                    break;
                case 'pdaValueNode':
                    value = await this.derivePda(dv, ctx);
                    break;
                default:
                    break; // conditionalValueNode, resolverValueNode: the caller must pass the account
            }
            if (value) ctx.defaulted.push(name);
        }
        ctx.resolved[name] = value;
        return value;
    }

    async buildInstruction(input: {
        instruction: string;
        feePayer: string;
        accounts?: Record<string, string>;
        args?: Record<string, unknown>;
        remainingAccounts?: { address: string; isWritable?: boolean; isSigner?: boolean }[];
    }) {
        const ix = this.instructionNode(input.instruction);
        const ctx: ResolveCtx = { ix, given: input.accounts ?? {}, args: input.args ?? {}, feePayer: input.feePayer, resolved: {}, defaulted: [] };

        // Arguments: user values, defaults, omitted constants (discriminators).
        const args: Record<string, unknown> = {};
        for (const a of ix.arguments ?? []) {
            if (a.defaultValueStrategy !== 'omitted' && a.name in ctx.args) args[a.name] = this.normalize(a.type, ctx.args[a.name]);
            else if (a.defaultValue) {
                if (a.defaultValue.kind === 'argumentValueNode') args[a.name] = this.normalize(a.type, ctx.args[a.defaultValue.name]);
                else if (a.defaultValue.kind === 'accountValueNode') args[a.name] = await this.resolveAccount(ctx, a.defaultValue.name);
                else args[a.name] = this.valueOf(a.defaultValue);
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
        if (missing.length) throw new Error(`Missing accounts for ${ix.name}: ${missing.join(', ')}. Pass them in "accounts".`);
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
        };
    }

    /** Build an UNSIGNED transaction and (optionally) simulate it without signature checks. */
    async buildTransaction(input: Parameters<ProgramRuntime['buildInstruction']>[0] & { simulate?: boolean }) {
        const built = await this.buildInstruction(input);
        const { value: latestBlockhash } = await this.rpc.getLatestBlockhash().send();
        const message = pipe(
            createTransactionMessage({ version: 0 }),
            m => setTransactionMessageFeePayer(address(input.feePayer), m),
            m => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
            m => appendTransactionMessageInstruction(built.instruction as any, m),
        );
        const tx = compileTransaction(message as any);
        const transactionBase64 = getBase64EncodedWireTransaction(tx);
        let simulation: any = undefined;
        if (input.simulate !== false) {
            const sim: any = await this.rpc
                .simulateTransaction(transactionBase64, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true })
                .send();
            simulation = { err: sim.value.err, logs: sim.value.logs, unitsConsumed: sim.value.unitsConsumed };
            if (sim.value.err) simulation.hint = this.explainError(sim.value.err);
        }
        return {
            instruction: input.instruction,
            transactionBase64,
            unsigned: true,
            requiredSigners: built.requiredSigners,
            resolvedAccounts: built.resolvedAccounts,
            defaultedAccounts: built.defaultedAccounts,
            dataBase64: Buffer.from(built.instruction.data).toString('base64'),
            simulation,
            note: 'Unsigned transaction. Sign it in your own wallet; this server never holds keys.',
        };
    }

    explainError(err: any): string | undefined {
        const custom = err?.InstructionError?.[1]?.Custom;
        if (custom === undefined) return undefined;
        const e = (this.program.errors ?? []).find((x: any) => Number(x.code) === Number(custom));
        return e ? `${e.name} (${e.code}): ${e.message}` : `Custom program error ${custom}`;
    }
}

type ResolveCtx = {
    ix: any;
    given: Record<string, string>;
    args: Record<string, unknown>;
    feePayer: string;
    resolved: Record<string, string | undefined>;
    defaulted: string[];
};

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
