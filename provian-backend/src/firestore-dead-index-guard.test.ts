/**
 * The two dead `pe_history` composite indexes on the retired `minted` field
 * are DELETED from the declared index file, and nothing in
 * the tree may grow a query shape that would need them back.
 *
 * Negative-control doctrine: the detector is driven with a planted
 * `.where('minted', …).orderBy(…)` and must name it; the real-tree assertion
 * checks the evaluated population is the whole tree, and no query on the
 * retired field remains anywhere in it, so a pass over zero files is not a
 * pass. The same sweep, fed the real tree plus a planted query, must report it.
 */

import fs from 'fs';
import path from 'path';
import {
  findLegacyMintStatusPeHistoryIndexes,
  findMintedPeHistoryIndexes,
  findMintedQueries,
  type DeclaredIndex,
} from './firestore-dead-index-guard';

const BACKEND_ROOT = path.resolve(__dirname, '..');
const INDEX_FILE = path.join(BACKEND_ROOT, 'firestore.indexes.json');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|js|mjs)$/.test(entry.name) && !entry.name.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

interface Source { readonly file: string; readonly text: string }

/** Every non-test source under src/ and scripts/, keyed by its backend-relative path. */
function realTreeSources(): Source[] {
  return [...walk(path.join(BACKEND_ROOT, 'src')), ...walk(path.join(BACKEND_ROOT, 'scripts'))]
    .map((file) => ({ file: path.relative(BACKEND_ROOT, file), text: fs.readFileSync(file, 'utf8') }));
}

/** The one sweep both the real-tree assertion and its RED control run. */
function mintedQueriesIn(sources: readonly Source[]) {
  return sources.flatMap((s) => findMintedQueries(s.file, s.text));
}

describe('dead pe_history indexes on `minted` ', () => {
  it('the declared index file carries NO pe_history composite index on `minted`', () => {
    const declared = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')).indexes as DeclaredIndex[];
    expect(declared.length).toBeGreaterThan(20); // non-empty population
    expect(findMintedPeHistoryIndexes(declared)).toEqual([]);
  });

  it('the declared index file carries NONE of the three legacy mint_status-led timestamp-ordered shapes (deleted live after the H5 cutover)', () => {
    const declared = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')).indexes as DeclaredIndex[];
    // Non-empty population: the sharded twins and the KEPT (mint_status, peId)
    // inlet index must still be declared, or this assertion is over nothing.
    const peHistory = declared.filter((i) => i.collectionGroup === 'pe_history');
    expect(peHistory.filter((i) => i.fields?.[0]?.fieldPath === 'index_shard')).toHaveLength(3);
    expect(peHistory.some((i) => i.fields?.map((f) => f.fieldPath).join(',') === 'mint_status,peId')).toBe(true);
    expect(findLegacyMintStatusPeHistoryIndexes(declared)).toEqual([]);
  });

  it('CONTROL: the legacy-shape detector names each of the three re-grown shapes and spares the kept inlet index', () => {
    const planted: DeclaredIndex[] = [
      { collectionGroup: 'pe_history', fields: [{ fieldPath: 'mint_status' }, { fieldPath: 'timestamp' }] },
      { collectionGroup: 'pe_history', fields: [{ fieldPath: 'mint_status' }, { fieldPath: 'jurisdiction_context' }, { fieldPath: 'timestamp' }] },
      { collectionGroup: 'pe_history', fields: [{ fieldPath: 'mint_status' }, { fieldPath: 'timestamp' }, { fieldPath: 'peId' }] },
      { collectionGroup: 'pe_history', fields: [{ fieldPath: 'mint_status' }, { fieldPath: 'peId' }] },
      { collectionGroup: 'pe_history', fields: [{ fieldPath: 'index_shard' }, { fieldPath: 'mint_status' }, { fieldPath: 'timestamp' }] },
      { collectionGroup: 'other', fields: [{ fieldPath: 'mint_status' }, { fieldPath: 'timestamp' }] },
    ];
    expect(findLegacyMintStatusPeHistoryIndexes(planted)).toEqual(planted.slice(0, 3));
  });

  it('CONTROL: the index detector names a re-grown `minted` index', () => {
    const planted: DeclaredIndex[] = [
      { collectionGroup: 'pe_history', fields: [{ fieldPath: 'minted' }, { fieldPath: 'timestamp' }] },
      { collectionGroup: 'other', fields: [{ fieldPath: 'minted' }] },
      { collectionGroup: 'pe_history', fields: [{ fieldPath: 'userId' }, { fieldPath: 'timestamp' }] },
    ];
    expect(findMintedPeHistoryIndexes(planted)).toEqual([planted[0]]);
  });

  it('nothing in src/ or scripts/ queries the retired `minted` field', () => {
    const sources = realTreeSources();
    // Empty-population guard: the sweep really read the tree, so "no findings"
    // is a statement about the code and not about an empty walk.
    expect(sources.length).toBeGreaterThan(500);
    expect(sources.some((s) => s.file.startsWith('scripts/'))).toBe(true);
    expect(mintedQueriesIn(sources)).toEqual([]);
  });

  it('RED CONTROL: the real-tree sweep reports a planted `minted` query, ordered or not', () => {
    const planted = [
      { file: 'scripts/__planted_equality.ts', text: "db.collection('pe_history').where('minted', '==', false).get();" },
      { file: 'src/__planted_ordered.ts', text: "db.collection('pe_history').where(\"minted\", '==', false).orderBy('timestamp').get();" },
    ];
    const findings = mintedQueriesIn([...realTreeSources(), ...planted]);
    expect(findings.map((f) => [f.file, f.ordered])).toEqual([
      ['scripts/__planted_equality.ts', false],
      ['src/__planted_ordered.ts', true],
    ]);
  });

  it('CONTROL: the query detector names a planted `minted` query with an orderBy', () => {
    const planted = [
      "const q = db.collection('pe_history')",
      "  .where('minted', '==', false)",
      "  .orderBy('timestamp', 'asc')",
      '  .limit(10);',
      'const fine = db.collection(\'pe_history\').where("minted", "==", true).get();',
    ].join('\n');
    const findings = findMintedQueries('planted.ts', planted);
    expect(findings).toHaveLength(2);
    expect(findings[0]).toMatchObject({ line: 2, ordered: true });
    expect(findings[1]).toMatchObject({ line: 5, ordered: false });
  });
});
