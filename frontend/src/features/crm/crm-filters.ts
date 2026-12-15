export interface CrmFilterRuleNode {
  type?: 'rule';
  id?: string;
  path: string[];
  operator?: string;
  value?: unknown;
  negated?: boolean;
}

export interface CrmFilterGroupNode {
  type: 'group';
  combinator?: 'and' | 'or';
  rules: CrmFilterNode[];
  negated?: boolean;
}

export type CrmFilterNode = CrmFilterGroupNode | CrmFilterRuleNode;

// Compile the official Filters query tree; incomplete rules must not hide data.
export function matchesCRMQuery(
  row: Record<string, unknown>,
  node: CrmFilterNode,
): boolean | null {
  if (node.type === 'group') {
    const active = node.rules
      .map((rule) => matchesCRMQuery(row, rule))
      .filter((value): value is boolean => value !== null);
    if (!active.length) return null;
    return node.combinator === 'or' ? active.some(Boolean) : active.every(Boolean);
  }
  const op = node.operator;
  if (!op) return null;
  const values = (Array.isArray(node.value) ? node.value : [node.value]).filter(
    (value) => value != null && String(value).trim() !== '',
  );
  if (!['empty', 'not_empty'].includes(op) && !values.length) return null;
  const raw = row[node.path[0]];
  const text = String(raw ?? '').toLocaleLowerCase();
  const tokens = values.map((value) => String(value).toLocaleLowerCase());
  let result: boolean;
  switch (op) {
    case 'empty':
      result = raw == null || raw === '';
      break;
    case 'not_empty':
      result = raw != null && raw !== '';
      break;
    case 'contains':
      result = tokens.some((value) => text.includes(value));
      break;
    case 'not_contains':
      result = !tokens.some((value) => text.includes(value));
      break;
    case 'starts_with':
      result = tokens.some((value) => text.startsWith(value));
      break;
    case 'ends_with':
      result = tokens.some((value) => text.endsWith(value));
      break;
    case 'is':
    case 'is_any_of':
    case 'eq':
      result = tokens.includes(text);
      break;
    case 'is_not':
    case 'is_none_of':
    case 'neq':
      result = !tokens.includes(text);
      break;
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
    case 'between':
    case 'not_between': {
      if (raw == null || raw === '') {
        result = false;
        break;
      }
      const number = Number(raw),
        start = Number(values[0]),
        end = Number(values[1]);
      if (!Number.isFinite(number)) {
        result = false;
        break;
      }
      if (!Number.isFinite(start)) return null;
      if (['between', 'not_between'].includes(op) && (!Number.isFinite(end) || values.length < 2))
        return null;
      result =
        op === 'gt'
          ? number > start
          : op === 'gte'
            ? number >= start
            : op === 'lt'
              ? number < start
              : op === 'lte'
                ? number <= start
                : op === 'between'
                  ? number >= start && number <= end
                  : number < start || number > end;
      break;
    }
    default:
      return null;
  }
  return node.negated ? !result : result;
}
