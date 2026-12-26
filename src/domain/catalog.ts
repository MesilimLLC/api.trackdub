// Language_Catalog rules. Pure module: no AWS imports.

export type LanguagePair = {
  source: string;
  target: string;
  preset: string;
  readiness: 'qualified' | 'experimental';
};

export type CatalogError =
  | { kind: 'invalid_code'; field: 'source' | 'target'; value: string; index: number }
  | { kind: 'duplicate_pair'; source: string; target: string }
  | { kind: 'conflicting_preset'; source: string; target: string; presets: string[] };

// BCP-47 shape: primary language subtag plus optional alphanum subtags.
const BCP47 = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

const pairKey = (source: string, target: string): string => `${source}\u0000${target}`;

export function validateCatalog(rows: LanguagePair[]): CatalogError[] {
  const errors: CatalogError[] = [];
  const seen = new Map<string, string[]>();

  rows.forEach((row, index) => {
    if (!BCP47.test(row.source)) {
      errors.push({ kind: 'invalid_code', field: 'source', value: row.source, index });
    }
    if (!BCP47.test(row.target)) {
      errors.push({ kind: 'invalid_code', field: 'target', value: row.target, index });
    }
    const key = pairKey(row.source, row.target);
    const presets = seen.get(key);
    if (presets) presets.push(row.preset);
    else seen.set(key, [row.preset]);
  });

  for (const [key, presets] of seen) {
    if (presets.length < 2) continue;
    const [source, target] = key.split('\u0000') as [string, string];
    const distinct = [...new Set(presets)];
    if (distinct.length > 1) {
      errors.push({ kind: 'conflicting_preset', source, target, presets: distinct });
    } else {
      errors.push({ kind: 'duplicate_pair', source, target });
    }
  }
  return errors;
}

export function targetsFor(rows: LanguagePair[], source: string): string[] {
  return [...new Set(rows.filter((r) => r.source === source).map((r) => r.target))];
}

export function sourcesOf(rows: LanguagePair[]): string[] {
  return [...new Set(rows.map((r) => r.source))];
}

export function resolvePreset(
  rows: LanguagePair[],
  source: string,
  target: string,
): LanguagePair | undefined {
  return rows.find((r) => r.source === source && r.target === target);
}
