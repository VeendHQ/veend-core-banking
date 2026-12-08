/**
 * Local ESLint plugin for N1: "Money is never a JS number" (engineering hand-off §3, ADR-002).
 *
 * Both rules need type information (typed linting via parserOptions.projectService or project).
 *
 * money/no-coercion
 *   Flags JS operators applied to Money or Decimal values: arithmetic, relational, loose equality,
 *   unary +/-, ++/--, compound assignment, and Number()/parseFloat()/parseInt() on them. JS would call
 *   valueOf and compute with a float. Use plus/minus/times/compareTo instead.
 *
 * money/no-number-money
 *   Flags money-named bindings (amount, principal, *Balance, *Fee, ...) whose type is `number`, and
 *   arithmetic on such values. This is what makes `amount * 1` fail lint when `amount` is a number.
 */

const MONEY_TYPES = new Set(['Money', 'Decimal']);

const MONEY_NAME =
  /^(amount|balance|principal|interest|fee|fees|penalty|penalties|outstanding|overpaid|charge|charges)$|(Amount|Balance|Principal|Interest|Fee|Fees|Penalty|Penalties|Outstanding|Overpaid)$/;

const ARITHMETIC = new Set(['+', '-', '*', '/', '%', '**']);
const RELATIONAL = new Set(['<', '>', '<=', '>=', '==', '!=']);
const COMPOUND = new Set(['+=', '-=', '*=', '/=', '%=', '**=']);
const NUMBER_FNS = new Set(['Number', 'parseFloat', 'parseInt']);

// ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral
const NUMBER_FLAGS = 8 | 256;

function services(context) {
  const s = context.sourceCode?.parserServices ?? context.parserServices;
  if (!s?.program || !s.esTreeNodeToTSNodeMap) {
    throw new Error(`Rule ${context.id} needs typed linting (parserOptions.projectService or project)`);
  }
  return s;
}

function typeOf(s, node) {
  return s.getTypeAtLocation
    ? s.getTypeAtLocation(node)
    : s.program.getTypeChecker().getTypeAtLocation(s.esTreeNodeToTSNodeMap.get(node));
}

function isMoneyType(type) {
  if (type.isUnion && type.isUnion()) return type.types.some(isMoneyType);
  const symbol = type.getSymbol?.() ?? type.aliasSymbol;
  return Boolean(symbol && MONEY_TYPES.has(symbol.getName()));
}

function isNumberType(type) {
  if (type.isUnion && type.isUnion()) return type.types.every((t) => isNumberType(t) || (t.flags & (32768 | 65536)) !== 0);
  return (type.flags & NUMBER_FLAGS) !== 0;
}

function nameOf(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') return node.property.name;
  if ((node.type === 'PropertyDefinition' || node.type === 'TSPropertySignature') && node.key?.type === 'Identifier') {
    return node.key.name;
  }
  return null;
}

const noCoercion = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow JS number operators on Money and Decimal values (N1)' },
    schema: [],
    messages: {
      operator: "Operator '{{op}}' on a {{type}} coerces it to a float (N1). Use plus/minus/times/dividedBy/compareTo.",
      convert: '{{fn}}() on a {{type}} turns money into a float (N1).'
    }
  },
  create(context) {
    const s = services(context);
    const moneyTypeName = (node) => {
      const t = typeOf(s, node);
      if (!isMoneyType(t)) return null;
      const symbol = t.getSymbol?.() ?? t.aliasSymbol;
      return symbol ? symbol.getName() : 'Money';
    };
    const check = (node, op, operands) => {
      for (const operand of operands) {
        const type = moneyTypeName(operand);
        if (type) {
          context.report({ node, messageId: 'operator', data: { op, type } });
          return;
        }
      }
    };
    return {
      BinaryExpression(node) {
        if (ARITHMETIC.has(node.operator) || RELATIONAL.has(node.operator)) check(node, node.operator, [node.left, node.right]);
      },
      AssignmentExpression(node) {
        if (COMPOUND.has(node.operator)) check(node, node.operator, [node.left, node.right]);
      },
      UnaryExpression(node) {
        if (node.operator === '+' || node.operator === '-') check(node, node.operator, [node.argument]);
      },
      UpdateExpression(node) {
        check(node, node.operator, [node.argument]);
      },
      CallExpression(node) {
        if (node.callee.type === 'Identifier' && NUMBER_FNS.has(node.callee.name) && node.arguments[0]) {
          const type = moneyTypeName(node.arguments[0]);
          if (type) context.report({ node, messageId: 'convert', data: { fn: node.callee.name, type } });
        }
      }
    };
  }
};

const noNumberMoney = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow money-named values typed as number (N1)' },
    schema: [],
    messages: {
      declared: "'{{name}}' looks like money but is a number (N1). Use Money (src/platform/money).",
      arithmetic: "Arithmetic on '{{name}}', a number that looks like money (N1). Use Money (src/platform/money)."
    }
  },
  create(context) {
    const s = services(context);
    const isNumberMoney = (node) => {
      const name = nameOf(node);
      return name !== null && MONEY_NAME.test(name) && isNumberType(typeOf(s, node));
    };
    const declared = (node, target = node) => {
      if (isNumberMoney(target)) context.report({ node, messageId: 'declared', data: { name: nameOf(target) } });
    };
    return {
      VariableDeclarator(node) {
        if (node.id.type === 'Identifier') declared(node.id);
      },
      'FunctionDeclaration, FunctionExpression, ArrowFunctionExpression'(node) {
        for (const p of node.params) {
          const id = p.type === 'AssignmentPattern' ? p.left : p.type === 'TSParameterProperty' ? p.parameter : p;
          if (id.type === 'Identifier') declared(id);
        }
      },
      PropertyDefinition(node) {
        if (node.key.type === 'Identifier') declared(node, node.key);
      },
      TSPropertySignature(node) {
        if (node.key.type === 'Identifier') declared(node, node.key);
      },
      BinaryExpression(node) {
        if (!ARITHMETIC.has(node.operator)) return;
        for (const operand of [node.left, node.right]) {
          if (isNumberMoney(operand)) {
            context.report({ node, messageId: 'arithmetic', data: { name: nameOf(operand) } });
            return;
          }
        }
      }
    };
  }
};

export default {
  meta: { name: 'fineract-mod-money' },
  rules: {
    'no-coercion': noCoercion,
    'no-number-money': noNumberMoney
  }
};
