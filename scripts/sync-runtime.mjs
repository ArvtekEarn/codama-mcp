// Build step: src/runtime.ts is a copy of template/runtime.ts (the file every generated server gets), so that
// `codama-mcp serve` runs exactly the same runtime. Edit template/runtime.ts, never src/runtime.ts.
import { readFileSync, writeFileSync } from 'node:fs';
const src = new URL('../template/runtime.ts', import.meta.url);
const dst = new URL('../src/runtime.ts', import.meta.url);
writeFileSync(dst, '// GENERATED from template/runtime.ts by scripts/sync-runtime.mjs: do not edit.\n' + readFileSync(src, 'utf8'));
