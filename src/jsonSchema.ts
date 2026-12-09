/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Codama TypeNode → JSON Schema, in the input format the generated runtime accepts
 * (see ProgramRuntime.normalize in template/runtime.ts).
 */
export type JsonSchema = Record<string, any>;

const pascal = (s: string) => s.replace(/(^|[_\-\s]+)([a-zA-Z0-9])/g, (_m, _p, c: string) => c.toUpperCase());

export function typeToJsonSchema(type: any, program: any, depth = 0, seen: string[] = []): JsonSchema {
    if (!type) return {};
    if (depth > 12) return { description: 'nested value (see describe_program)' };
    const next = (t: any) => typeToJsonSchema(t, program, depth + 1, seen);
    switch (type.kind) {
        case 'numberTypeNode': {
            if (/^[iu](64|128)$/.test(type.format))
                return { type: ['string', 'integer'], description: `${type.format} (pass a decimal string for large values)` };
            if (/^f(32|64)$/.test(type.format)) return { type: 'number', description: type.format };
            return { type: 'integer', description: type.format };
        }
        case 'amountTypeNode':
            return { ...next(type.number), description: `amount${type.unit ? ` in ${type.unit}` : ''} with ${type.decimals} decimals, raw integer` };
        case 'solAmountTypeNode':
            return { ...next(type.number), description: 'lamports' };
        case 'dateTimeTypeNode':
            return { ...next(type.number), description: 'unix timestamp' };
        case 'booleanTypeNode':
            return { type: 'boolean' };
        case 'publicKeyTypeNode':
            return { type: 'string', description: 'base58 address' };
        case 'stringTypeNode':
            return { type: 'string' };
        case 'bytesTypeNode':
            return { type: 'string', description: 'base64 bytes' };
        case 'fixedSizeTypeNode': {
            const inner = next(type.type);
            if (type.type?.kind === 'bytesTypeNode') return { ...inner, description: `base64 bytes, exactly ${type.size} bytes` };
            return inner;
        }
        case 'sizePrefixTypeNode':
        case 'sentinelTypeNode':
        case 'hiddenPrefixTypeNode':
        case 'hiddenSuffixTypeNode':
        case 'preOffsetTypeNode':
        case 'postOffsetTypeNode':
            return next(type.type);
        case 'optionTypeNode':
        case 'zeroableOptionTypeNode':
        case 'remainderOptionTypeNode':
            return { anyOf: [{ type: 'null' }, next(type.item)], description: 'optional: null for None' };
        case 'arrayTypeNode':
        case 'setTypeNode': {
            const s: JsonSchema = { type: 'array', items: next(type.item) };
            if (type.count?.kind === 'fixedCountNode') {
                s.minItems = type.count.value;
                s.maxItems = type.count.value;
            }
            return s;
        }
        case 'tupleTypeNode':
            return { type: 'array', prefixItems: (type.items ?? []).map(next), minItems: type.items?.length ?? 0, maxItems: type.items?.length ?? 0 };
        case 'mapTypeNode':
            return { type: 'object', additionalProperties: next(type.value) };
        case 'structTypeNode':
            return structSchema(type.fields ?? [], program, depth, seen);
        case 'enumTypeNode': {
            const variants = type.variants ?? [];
            if (variants.every((v: any) => v.kind === 'enumEmptyVariantTypeNode'))
                return { type: 'string', enum: variants.map((v: any) => pascal(v.name)) };
            return {
                oneOf: variants.map((v: any) => {
                    const kind = { const: pascal(v.name) };
                    if (v.kind === 'enumStructVariantTypeNode') {
                        const st = structSchema(v.struct.fields ?? [], program, depth + 1, seen);
                        return { ...st, properties: { __kind: kind, ...st.properties }, required: ['__kind', ...(st.required ?? [])] };
                    }
                    if (v.kind === 'enumTupleVariantTypeNode')
                        return { type: 'object', properties: { __kind: kind, fields: next(v.tuple) }, required: ['__kind', 'fields'] };
                    return { type: 'object', properties: { __kind: kind }, required: ['__kind'] };
                }),
                description: 'enum: { "__kind": "VariantName", ...fields }',
            };
        }
        case 'definedTypeLinkNode': {
            const def = (program.definedTypes ?? []).find((d: any) => d.name === type.name);
            if (!def || seen.includes(type.name)) return { description: `${type.name} (see describe_program)` };
            const s = typeToJsonSchema(def.type, program, depth + 1, [...seen, type.name]);
            return { ...s, title: type.name };
        }
        default:
            return { description: type.kind };
    }
}

function structSchema(fields: any[], program: any, depth: number, seen: string[]): JsonSchema {
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const f of fields) {
        const s = typeToJsonSchema(f.type, program, depth + 1, seen);
        if (f.docs?.length) s.description = [s.description, f.docs.join(' ')].filter(Boolean).join(' — ');
        properties[f.name] = s;
        if (!f.defaultValue) required.push(f.name);
    }
    return { type: 'object', properties, ...(required.length ? { required } : {}) };
}
