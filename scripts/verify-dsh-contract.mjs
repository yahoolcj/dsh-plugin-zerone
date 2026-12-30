/**
 * @by oh-my-zerone
 * @date 2026-09-30
 *
 * Cross-check this bundle against its target DSH runtime line, so a runtime
 * upgrade cannot silently break the install gate again.
 *
 * Checks:
 *   1. Every `@deepseek-ai/dsh*` peer is an EXACT version equal to the expected
 *      runtime version. DSH compares each declared range against the single
 *      version from `getDshRuntimeVersion()`; a caret range such as
 *      `^0.1.0-rc.8` never matches a `0.2.x` runtime, and the install is refused.
 *   2. Every package the preset references exists — in an installed runtime tree
 *      (`--runtime <dir>` whose `@deepseek-ai/*` packages are reachable) or in a
 *      published plugin catalog (`--catalog <packages.md>`).
 *   3. Every preset `config` key is declared by the target package's published
 *      `Config` type (catches `text` -> `prefix` style drift). Needs `--runtime`.
 *   4. Every `dsh.bundle.patch` file exists and parses to a loader entry list.
 *   5. Every `{{variable}}` in a preset persona template is a prompt variable the
 *      target runtime registers. `dsh-system-prompt` THROWS on an unknown name
 *      (failing every turn), so this must be caught before release — 0.1.6
 *      shipped a stale `{{cwd}}` reference after DSH 0.2.1-rc.1 removed it.
 *
 * Run:
 *   node scripts/verify-dsh-contract.mjs --catalog <packages.md>
 *   node scripts/verify-dsh-contract.mjs --runtime <dir containing node_modules|@deepseek-ai>
 *   node scripts/verify-dsh-contract.mjs --catalog <packages.md> --runtime <dir>
 *
 * `--expect <version>` overrides the expected runtime version (default: the
 * exact version declared by every DSH peer).
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)));

// DSH composition files use the `!!js` loader dialect (JS expressions in YAML).
const jsType = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  resolve: () => true,
  construct: (v) => v
});
const loadYaml = (text) => yaml.load(text, { schema: yaml.JSON_SCHEMA.extend([jsType]) });

const argv = process.argv.slice(2);
const argValue = (flag, fallback) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const pkgJson = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8').replace(/^\uFEFF/, ''));
const dshPeers = Object.entries(pkgJson.peerDependencies ?? {})
  .filter(([n]) => n === '@deepseek-ai/dsh' || n.startsWith('@deepseek-ai/dsh-'));
let expected = argValue('--expect', undefined);
const catalogPath = argValue('--catalog', undefined);
const runtimeArg = argValue('--runtime', undefined);

let ok = 0;
let fail = 0;
let skip = 0;
const check = (label, cond, detail = '') => {
  if (cond) { ok += 1; console.log(`  OK   ${label}`); }
  else { fail += 1; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};
const note = (label) => { skip += 1; console.log(`  SKIP ${label}`); };

/**
 * Locate a package's manifest inside a runtime tree. Accepts a directory that
 * contains `@deepseek-ai/*` directly, or an installed profile/package root whose
 * `node_modules/@deepseek-ai/*` holds them (pnpm layouts link them there).
 */
const runtimeRoots = (() => {
  if (!runtimeArg) return [];
  const base = resolve(runtimeArg);
  const candidates = [base, join(base, 'node_modules')];
  return candidates.filter((dir) => existsSync(join(dir, '@deepseek-ai')));
})();
const packageDir = (name) => {
  const parts = name.split('/');
  for (const root of runtimeRoots) {
    const dir = join(root, ...parts);
    if (existsSync(join(dir, 'package.json'))) return dir;
  }
  return undefined;
};
// Resolve the target runtime version: explicit --expect wins, then the CLI package
// found in the --runtime tree, then the lower bound written in engines.dsh, then
// the first DSH peer.
if (!expected) {
  const runtimeCliDir = packageDir('@deepseek-ai/dsh');
  if (runtimeCliDir) {
    try {
      expected = JSON.parse(readFileSync(join(runtimeCliDir, 'package.json'), 'utf8')).version;
    } catch {
      // fall through
    }
  }
}
if (!expected) {
  const lowerBound = /^\s*(?:\^|>=|~)?\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(pkgJson.engines?.dsh ?? '');
  if (lowerBound) expected = lowerBound[1];
}
if (!expected) expected = dshPeers[0]?.[1];
const declareTextOf = (name) => {
  const dir = packageDir(name);
  if (!dir) return '';
  const base = join(dir, 'lib');
  if (!existsSync(base)) return '';
  let text = '';
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.d.ts')) text += readFileSync(path, 'utf8');
    }
  };
  walk(base);
  return text;
};

/**
 * Prompt variables a target runtime line registers, keyed by `major.minor`.
 * Used only when the `--runtime` tree ships no JS sources to scan (packed
 * desktop bundles ship `lib/index.js` without the `.d.ts`/sources a scan needs).
 * Check `dsh-agent-loop`: `systemPrompt.variable("provider" | "model")`;
 * `cwd` existed in 0.2.0-rc.2 but was removed in 0.2.1-rc.1.
 */
const DECLARED_PROMPT_VARIABLES = {
  '0.2.1': ['provider', 'model'],
  '0.3.0': ['provider', 'model']
};

/** Discover `systemPrompt.variable("name")` registrations in the runtime tree. */
const discoverPromptVariables = () => {
  const found = new Set();
  for (const root of runtimeRoots) {
    const scope = join(root, '@deepseek-ai');
    let entries;
    try {
      entries = readdirSync(scope, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const base = join(scope, entry.name, 'lib');
      if (!existsSync(base)) continue;
      const walk = (d) => {
        for (const child of readdirSync(d, { withFileTypes: true })) {
          const path = join(d, child.name);
          if (child.isDirectory()) walk(path);
          else if (child.name.endsWith('.js')) {
            const text = readFileSync(path, 'utf8');
            for (const m of text.matchAll(/systemPrompt\.variable\(\s*["']([a-z][a-z0-9_]*)["']/g)) found.add(m[1]);
          }
        }
      };
      walk(base);
    }
  }
  return found;
};

/**
 * Registered prompt variable set for the target runtime: real scan when the
 * runtime tree exposes sources, declared fallback otherwise.
 */
const promptVariableSet = () => {
  const discovered = discoverPromptVariables();
  if (discovered.size > 0) return { variables: discovered, source: 'runtime scan' };
  const version = parseVer(expected);
  const line = version ? `${version.core[0]}.${version.core[1]}.${version.core[2]}` : undefined;
  const declared = line === undefined ? undefined : DECLARED_PROMPT_VARIABLES[line];
  return declared ? { variables: new Set(declared), source: `declared for ${line}` } : { variables: undefined, source: 'unknown' };
};

console.log(`== target runtime version: ${expected ?? '(none declared)'}`);
if (runtimeArg) {
  console.log(`== runtime tree: ${resolve(runtimeArg)} -> ${runtimeRoots.length} root(s) with @deepseek-ai/`);
  check('the --runtime tree exposes @deepseek-ai packages', runtimeRoots.length > 0, resolve(runtimeArg));
} else {
  note('runtime tree checks (pass --runtime <dir> to enable)');
}
if (catalogPath) console.log(`== catalog: ${catalogPath}`);

console.log('== 1. declarations pass the DSH compatibility gate ==');
// DSH gate semantics: when `engines.dsh` is declared, that range alone decides and
// peerDependencies are ignored; otherwise every `@deepseek-ai/dsh*` peer range must
// match the single runtime version. `engines.dsh` accepts real semver ranges, while
// peer ranges are compared literally — so a peer must be pinned to the exact runtime.
const enginesDsh = typeof pkgJson.engines?.dsh === 'string' ? pkgJson.engines.dsh : undefined;
const parseVer = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v ?? ''));
  return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] } : null;
};
const cmpVer = (a, b) => {
  for (let i = 0; i < 3; i += 1) if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  if (a.pre.length === 0 || b.pre.length === 0) return a.pre.length === b.pre.length ? 0 : (a.pre.length === 0 ? 1 : -1);
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    const x = a.pre[i], y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) { if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1; continue; }
    if (nx !== ny) return nx ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
};
/** Evaluate a simple `a b` conjunction of comparators (>=, >, <=, <, =) against a version. */
const satisfiesRange = (range, version) => {
  const v = parseVer(version);
  if (!v) return false;
  const rawParts = String(range).trim().split(/\s+/).filter(Boolean);
  if (rawParts.length === 0) return false;
  const parts = rawParts.flatMap((part) => {
    const tilde = /^([\^~])(.+)$/.exec(part);
    if (!tilde) return [part];
    const b = parseVer(tilde[2]);
    if (!b) return [part];
    const upper = tilde[1] === '^'
      ? (b.core[0] > 0 ? `${b.core[0] + 1}.0.0` : `${b.core[0]}.${b.core[1] + 1}.0`)
      : `${b.core[0]}.${b.core[1]}.${b.core[2] + 1}`;
    return [`>=${tilde[2]}`, `<${upper}`];
  });
  return parts.every((part) => {
    const m = /^(>=|<=|>|<|=)?(.+)$/.exec(part);
    if (!m) return false;
    const bound = parseVer(m[2]);
    if (!bound) return false;
    const c = cmpVer(v, bound);
    switch (m[1] ?? '=') {
      case '>=': return c >= 0;
      case '>': return c > 0;
      case '<=': return c <= 0;
      case '<': return c < 0;
      default: return c === 0;
    }
  });
};

if (enginesDsh !== undefined) {
  check('engines.dsh is a recognized range', !/^\s*workspace:/.test(enginesDsh) && enginesDsh.trim().length > 0, `"${enginesDsh}"`);
  check(`engines.dsh range accepts ${expected}`, satisfiesRange(enginesDsh, expected), `"${enginesDsh}" does not include ${expected}`);
  check('peerDependencies do not need to be exact (engines.dsh decides)', true);
} else {
  check('declares at least one @deepseek-ai/dsh-* peer', dshPeers.length > 0);
  check('every DSH peer declares the same version', new Set(dshPeers.map(([, r]) => r)).size <= 1);
  for (const [name, range] of dshPeers) {
    check(`${name} is pinned to an exact version`, !/[~^*x]|\s-\s|\|\|/.test(range), `range "${range}" is ranged; the gate compares peer ranges literally`);
    check(`${name} pins ${expected}`, range === expected, `declared "${range}"`);
  }
}

console.log('== 2. every referenced package exists on this runtime line ==');
const patchPaths = (Array.isArray(pkgJson.dsh?.bundle?.patch) ? pkgJson.dsh.bundle.patch : [pkgJson.dsh?.bundle?.patch]).filter(Boolean);
const parsedPatches = patchPaths
  .map((p) => ({ path: p, full: join(pkgRoot, p) }))
  .filter(({ full }) => existsSync(full))
  .map(({ path, full }) => ({ path, doc: loadYaml(readFileSync(full, 'utf8')) }));
const flattenRows = (list) => (list || []).flatMap((row) => [row, ...(Array.isArray(row?.config) ? flattenRows(row.config) : [])]);
const presetRows = parsedPatches.flatMap(({ doc }) => (doc || []).flatMap((e) => e.insert || [])).filter((r) => r.name === '@deepseek-ai/dsh-agent-preset');
const presetPlugins = presetRows.flatMap((r) => flattenRows(r.config?.plugins));
const referenced = [...new Set([...dshPeers.map(([n]) => n), ...presetPlugins.map((r) => r.name)])].filter((n) => n.startsWith('@deepseek-ai/'));

if (catalogPath) {
  const catalog = readFileSync(catalogPath, 'utf8');
  const known = new Set([...catalog.matchAll(/^\| `(@deepseek-ai\/[^`]+)`/gm)].map((m) => m[1]));
  const absent = referenced.filter((n) => {
    const parent = n.split('/').slice(0, 2).join('/');
    return !known.has(n) && !known.has(parent);
  });
  check(`all ${referenced.length} referenced packages are in the catalog`, absent.length === 0, absent.join(', '));
} else {
  note('catalog name checks (pass --catalog <packages.md> to enable)');
}
if (runtimeRoots.length > 0) {
  const absent = referenced.filter((n) => !packageDir(n.split('/').slice(0, 2).join('/')));
  check(`all ${referenced.length} referenced packages are installed`, absent.length === 0, absent.join(', '));
} else {
  note('installed package checks (pass --runtime <dir> to enable)');
}

console.log('== 3. preset config keys are declared by the target packages ==');
if (runtimeRoots.length > 0) {
  let keysChecked = 0;
  const unknown = [];
  for (const row of presetPlugins) {
    const config = row.config && !Array.isArray(row.config) ? row.config : undefined;
    if (!config) continue;
    const keys = Object.keys(config).filter((k) => k !== 'isolate');
    const declares = declareTextOf(row.name);
    if (keys.length === 0 || !declares) continue;
    for (const key of keys) {
      keysChecked += 1;
      if (!new RegExp(`\\b${key}\\s*[?:]`).test(declares)) unknown.push(`${row.id}.${key}`);
    }
  }
  check(`all ${keysChecked} preset config keys are declared`, unknown.length === 0, unknown.join(', '));
} else {
  note('config key checks (pass --runtime <dir> to enable)');
}

console.log('== 4. bundle patches exist and parse ==');
check('dsh.bundle.patch is declared', patchPaths.length > 0);
check('every declared patch exists', patchPaths.every((p) => existsSync(join(pkgRoot, p))), patchPaths.join(', '));
check('every declared patch parses to a loader entry list', parsedPatches.length === patchPaths.length && parsedPatches.every(({ doc }) => Array.isArray(doc)));
check('exactly one agent-preset declaration row', presetRows.length === 1, `${presetRows.length} row(s)`);

console.log('== 5. persona template only references registered prompt variables ==');
const personaRows = presetPlugins.filter((row) => row.name === '@deepseek-ai/dsh-persona');
const personaTemplate = personaRows
  .flatMap((row) => [row.config?.prefix, row.config?.suffix])
  .filter((text) => typeof text === 'string')
  .join('\n');
const templateVars = [...new Set([...personaTemplate.matchAll(/\{\{([a-z][a-z0-9_]*)\}\}/g)].map((m) => m[1]))];
const promptVariables = promptVariableSet();
if (promptVariables.variables === undefined) {
  note('registered prompt variable set (pass --runtime with sources, or --expect a declared runtime line, to enable)');
} else {
  console.log(`  variables source: ${promptVariables.source} -> ${[...promptVariables.variables].join(', ')}`);
  const unknownVars = templateVars.filter((name) => !promptVariables.variables.has(name));
  check(`all ${templateVars.length} persona template variables are registered`, unknownVars.length === 0, `unregistered: ${unknownVars.join(', ')}`);
}

console.log(`\n${ok} passed, ${fail} failed, ${skip} skipped`);
process.exit(fail === 0 ? 0 : 1);
