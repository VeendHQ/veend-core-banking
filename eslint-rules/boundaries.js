/**
 * Local ESLint plugin for N8: "Capabilities do not import each other" (engineering hand-off §3,
 * ADR-011, modular strategy §3.6). S11.
 *
 * boundaries/contracts-only
 *   Code outside a kernel area (src/kernel/<area>/) or a capability (src/capabilities/<name>/) may import
 *   only its published surface: `contract.ts` (or `contract/index.ts`). Everything else in it is
 *   internal. This holds for every importer, including another kernel area or capability, the API layer,
 *   adapters and jobs; type-only imports and re-exports included.
 *
 * boundaries/downward-only
 *   Layers depend downwards only: platform (L1) ← kernel (L2) ← capabilities (L3) ← api, adapters,
 *   jobs (L4). Platform imports no kernel, capability or channel code; the kernel imports no capability
 *   or channel code; a capability imports no channel code. Code outside these folders (config, services,
 *   the framework) is not layered by this rule.
 *
 * boundaries/capability-switch
 *   Only platform and kernel code may name `withCapability` (src/platform/tx/tx.ts), which switches the
 *   transaction to another capability's database role. A capability runs under its own role because the
 *   command bus puts it there; code that switched by itself would step around the S11 boundary on purpose.
 *   Imports, re-exports and member access (`tx.withCapability`) are all reported, so an alias or a
 *   namespace import does not hide it (G0 security review, 2026-12-09).
 *
 * The import rules resolve relative specifiers and the `@/` alias (tsconfig paths); package imports are not
 * checked. The database enforces the same boundary at run time with one role per capability
 * (src/platform/tenancy/capabilities.ts).
 */

import path from 'node:path';

const LAYERS = { platform: 1, kernel: 2, capabilities: 3, api: 4, adapters: 4, jobs: 4 };
const LAYER_NAMES = { 1: 'platform (L1)', 2: 'kernel (L2)', 3: 'capabilities (L3)', 4: 'channels (L4)' };
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;

/** Position of a file under src/: its layer and, in the kernel and capabilities, its unit. */
function classify(srcRelative) {
  const parts = srcRelative.split('/');
  const top = parts[0];
  const layer = LAYERS[top];
  if (!layer) return { layer: 0, unit: null, inner: null };
  if ((top === 'kernel' || top === 'capabilities') && parts.length > 2) {
    return { layer, unit: `${top}/${parts[1]}`, inner: parts.slice(2).join('/').replace(SOURCE, '') };
  }
  return { layer, unit: null, inner: null };
}

/** The path below src/ of an absolute file, or null when it is not under the project's src/. */
function underSrc(cwd, absolute) {
  const rel = path.relative(cwd, absolute).split(path.sep).join('/');
  return rel.startsWith('src/') ? rel.slice('src/'.length) : null;
}

function resolveTarget(cwd, filename, specifier) {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    return underSrc(cwd, path.resolve(path.dirname(filename), specifier));
  }
  if (specifier.startsWith('@/')) return specifier.slice(2);
  if (specifier.startsWith('src/')) return specifier.slice(4);
  return null;
}

function isContract(inner) {
  return inner === 'contract' || inner === 'contract/index';
}

function sources(check) {
  const fromNode = (node) => {
    if (node.source && node.source.type === 'Literal' && typeof node.source.value === 'string') check(node.source, node.source.value);
  };
  return {
    ImportDeclaration: fromNode,
    ExportNamedDeclaration: fromNode,
    ExportAllDeclaration: fromNode,
    ImportExpression: fromNode,
    TSImportEqualsDeclaration(node) {
      const ref = node.moduleReference;
      if (ref.type === 'TSExternalModuleReference' && ref.expression.type === 'Literal') check(ref.expression, ref.expression.value);
    }
  };
}

function setup(context) {
  const cwd = context.cwd ?? process.cwd();
  const filename = path.resolve(cwd, context.filename ?? context.getFilename());
  const from = underSrc(cwd, filename);
  if (from === null) return null;
  return { cwd, filename, from, self: classify(from) };
}

const contractsOnly = {
  meta: {
    type: 'problem',
    docs: { description: 'Import a kernel area or capability only through its contract.ts (N8, ADR-011)' },
    schema: [],
    messages: {
      internal:
        "'{{specifier}}' is internal to {{unit}}. Import {{unit}}/contract.ts instead (N8, ADR-011): other code may use only a published contract."
    }
  },
  create(context) {
    const s = setup(context);
    if (!s) return {};
    return sources((node, specifier) => {
      const target = resolveTarget(s.cwd, s.filename, specifier);
      if (target === null) return;
      const t = classify(target);
      if (!t.unit || t.unit === s.self.unit || isContract(t.inner)) return;
      context.report({ node, messageId: 'internal', data: { specifier, unit: `src/${t.unit}` } });
    });
  }
};

const downwardOnly = {
  meta: {
    type: 'problem',
    docs: { description: 'Layers import downwards only: platform ← kernel ← capabilities ← channels (ADR-011)' },
    schema: [],
    messages: {
      upward:
        "{{from}} must not import '{{specifier}}' from {{to}}: layers depend downwards only (platform ← kernel ← capabilities ← api/adapters/jobs; ADR-011)."
    }
  },
  create(context) {
    const s = setup(context);
    if (!s || !s.self.layer) return {};
    return sources((node, specifier) => {
      const target = resolveTarget(s.cwd, s.filename, specifier);
      if (target === null) return;
      const t = classify(target);
      if (!t.layer || t.layer <= s.self.layer) return;
      context.report({
        node,
        messageId: 'upward',
        data: { specifier, from: LAYER_NAMES[s.self.layer], to: LAYER_NAMES[t.layer] }
      });
    });
  }
};

const SWITCH = 'withCapability';
const READER = 'capabilityReader';
const SWITCH_ALLOWED = new Set(['platform', 'kernel']);

function nameOf(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  return null;
}

const capabilitySwitch = {
  meta: {
    type: 'problem',
    docs: { description: 'Only platform and kernel code may switch capability roles with withCapability (S11, G0 review)' },
    schema: [],
    messages: {
      switch:
        'withCapability is reserved for src/platform and src/kernel: capability code runs under the role the command bus gives it (S11, ADR-011).',
      reader:
        "capabilityReader may be called only as capabilityReader('{{own}}') in src/capabilities/{{own}}/, and not at all in channel code: read another capability through its contract.ts (S11, ADR-011)."
    }
  },
  create(context) {
    const s = setup(context);
    if (!s || SWITCH_ALLOWED.has(s.from.split('/')[0])) return {};
    const report = (node) => context.report({ node, messageId: 'switch' });
    const parts = s.from.split('/');
    const own = parts[0] === 'capabilities' && parts.length > 2 ? parts[1] : null;
    const reportReader = (node) => context.report({ node, messageId: 'reader', data: { own: own ?? '<name>' } });
    return {
      Identifier(node) {
        if (node.name !== READER) return;
        const parent = node.parent;
        if (parent && (parent.type === 'ImportSpecifier' || parent.type === 'ExportSpecifier')) {
          // One report per specifier: `imported` and `local` are separate nodes even without an alias.
          if (node !== (parent.type === 'ImportSpecifier' ? parent.imported : parent.local)) return;
          // Capability code imports it under its own name only, so every call is checked below.
          const renamed = nameOf(parent.local) !== nameOf(parent.imported ?? parent.exported);
          if (!own || renamed || parent.type === 'ExportSpecifier') reportReader(node);
          return;
        }
        if (parent && parent.type === 'MemberExpression' && parent.property === node) return; // reported below
        const call = parent && parent.type === 'CallExpression' && parent.callee === node ? parent : null;
        const arg = call && call.arguments[0];
        if (own && arg && arg.type === 'Literal' && arg.value === own) return;
        reportReader(node);
      },
      ImportSpecifier(node) {
        if (nameOf(node.imported) === SWITCH) report(node);
      },
      ExportSpecifier(node) {
        if (nameOf(node.local) === SWITCH || nameOf(node.exported) === SWITCH) report(node);
      },
      MemberExpression(node) {
        const name = node.computed ? (node.property.type === 'Literal' ? nameOf(node.property) : null) : nameOf(node.property);
        if (name === SWITCH) report(node.property);
        if (name === READER) reportReader(node.property);
      },
      Property(node) {
        // const { withCapability } = await import('…/tx.js')
        if (node.parent && node.parent.type === 'ObjectPattern' && nameOf(node.key) === SWITCH) report(node);
      }
    };
  }
};

export const boundaryRules = {
  'boundaries/contracts-only': 'error',
  'boundaries/downward-only': 'error',
  'boundaries/capability-switch': 'error'
};

export default {
  meta: { name: 'fineract-mod-boundaries' },
  rules: {
    'contracts-only': contractsOnly,
    'downward-only': downwardOnly,
    'capability-switch': capabilitySwitch
  }
};
