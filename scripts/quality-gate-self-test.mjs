import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '..',
);
const GATE = path.join(ROOT, 'scripts', 'quality-gate.mjs');
const TSC = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const ALLOWED_IMPORT = '../../../public/search-lexical.js';

function makeSource(roots) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-gate-'));
  roots.add(root);
  const src = path.join(root, 'src');
  fs.mkdirSync(path.join(src, 'search', 'retrievers'), { recursive: true });
  return { root, src };
}

function writeLexicalImport(src, specifier, body = '') {
  fs.writeFileSync(
    path.join(src, 'search', 'retrievers', 'lexical.ts'),
    `import { lexicalSearch } from '${specifier}';\n${body}\n`,
  );
}

function writeLexical(src, body = '') {
  writeLexicalImport(src, ALLOWED_IMPORT, body);
}

function writePgFixture(src, body) {
  writeLexical(
    src,
    `import type { PoolClient } from 'pg';
declare const client: PoolClient;
${body}`,
  );
}

function runGate(src) {
  return spawnSync(process.execPath, [GATE], {
    env: { ...process.env, QUALITY_GATE_SRC: src },
    encoding: 'utf8',
  });
}

function assertRejects(src, text) {
  const result = runGate(src);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, new RegExp(text));
}

function assertPasses(src) {
  const result = runGate(src);
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

function cleanupAfter(t, roots) {
  t.after(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });
}

test('AST import checks reject every forbidden specifier shape', (t) => {
  const roots = new Set();
  cleanupAfter(t, roots);
  {
    const { src } = makeSource(roots);
    writeLexical(src, "import('../escape.js');");
    assertRejects(src, 'escape\\.js');
  }
  {
    const { src } = makeSource(roots);
    fs.writeFileSync(
      path.join(src, 'other.ts'),
      `import '${ALLOWED_IMPORT}';\n`,
    );
    assertRejects(src, 'must be exactly once');
  }
  {
    const { src } = makeSource(roots);
    fs.writeFileSync(
      path.join(src, 'other.ts'),
      'export const noImport = true;\n',
    );
    assertRejects(src, 'requires exactly one occurrence');
  }
  {
    const { src } = makeSource(roots);
    writeLexical(src, "export * from './escape.js';");
    assertRejects(src, 'escape\\.js');
  }
  {
    const { src } = makeSource(roots);
    writeLexical(src, "import('./escape.js', { with: { type: 'json' } });");
    assertRejects(src, 'escape\\.js');
  }
  {
    const { src } = makeSource(roots);
    writeLexical(src, 'import(`./escape.js`);');
    assertRejects(src, 'escape\\.js');
  }
  {
    const { src } = makeSource(roots);
    writeLexical(src, "import './escape.js?raw';");
    assertRejects(src, 'escape\\.js');
  }
  {
    const { src } = makeSource(roots);
    writeLexical(src, "import('./escape.js#fragment');");
    assertRejects(src, 'escape\\.js');
  }
  for (const specifier of ['./escape%2Ejs', './escape.%6As', './escape.j%73']) {
    const { src } = makeSource(roots);
    writeLexical(src, `import '${specifier}';`);
    assertRejects(src, 'relative \\.js import');
  }
  {
    const { src } = makeSource(roots);
    writeLexical(src, "import './escape%ZZ';");
    assertRejects(src, 'malformed static import specifier');
  }
  {
    const { src } = makeSource(roots);
    writeLexicalImport(src, `${ALLOWED_IMPORT}?raw`);
    assertRejects(src, 'relative \\.js import');
  }
  {
    const { src } = makeSource(roots);
    writeLexicalImport(src, `${ALLOWED_IMPORT}#fragment`);
    assertRejects(src, 'relative \\.js import');
  }
  {
    const { src } = makeSource(roots);
    writeLexicalImport(src, '../../../public/search-lexical%2Ejs');
    assertRejects(src, 'relative \\.js import');
  }
  {
    const { src } = makeSource(roots);
    writeLexical(src, "import './escape.JS';");
    assertRejects(src, 'escape\\.JS');
  }
  {
    const { src } = makeSource(roots);
    writeLexical(src, "import './escape%2Ets';");
    assertPasses(src);
  }
  {
    const { src } = makeSource(roots);
    writeLexical(src, "import('./escape.' + 'js');");
    assertPasses(src);
  }
  {
    const { src } = makeSource(roots);
    fs.writeFileSync(
      path.join(src, 'server.JS'),
      'export const server = true;\n',
    );
    writeLexical(src);
    assertRejects(src, 'JavaScript file under src');
  }
});

test('allowed lexical import and type syntax remain valid', (t) => {
  const roots = new Set();
  cleanupAfter(t, roots);
  const { src } = makeSource(roots);
  writeLexical(
    src,
    `const value = { enabled: true } as const;
type Factory = () => unknown;
const registry = { one: () => undefined } satisfies Record<'one', Factory>;
const result = pool.query<{ id: number }>('SELECT 1');
void value;
void registry;
void result;`,
  );
  assertPasses(src);
});

test('query calls require a type argument on typed pg clients', (t) => {
  const roots = new Set();
  cleanupAfter(t, roots);
  const { src } = makeSource(roots);
  const target = path.join(src, 'auth', 'pending_members.ts');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    `${'\n'.repeat(80)}import type { PoolClient } from 'pg';\ndeclare const client: PoolClient;\nawait client.query('BEGIN');\n`,
  );
  const result = runGate(src);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(
    result.stderr,
    /auth[\\/]pending_members\.ts:.*query call must specify/,
  );
});

test('query checker covers computed and optional pg calls without false positives', (t) => {
  const roots = new Set();
  cleanupAfter(t, roots);
  {
    const { src } = makeSource(roots);
    writePgFixture(src, "client['query']('SELECT 1');");
    assertRejects(src, 'query call must specify');
  }
  {
    const { src } = makeSource(roots);
    writePgFixture(
      src,
      `const queryKey: 'query' = 'query';
client[queryKey]('SELECT 1');`,
    );
    assertRejects(src, 'query call must specify');
  }
  {
    const { src } = makeSource(roots);
    writePgFixture(src, "(client.query)('SELECT 1');");
    assertRejects(src, 'query call must specify');
  }
  {
    const { src } = makeSource(roots);
    writePgFixture(src, "client.query.bind(client)('SELECT 1');");
    assertRejects(src, 'query call must specify');
  }
  {
    const { src } = makeSource(roots);
    writePgFixture(
      src,
      `const { query } = client;
const rebound = query;
rebound('SELECT 1');`,
    );
    assertRejects(src, 'query call must specify');
  }
  {
    const { src } = makeSource(roots);
    writePgFixture(
      src,
      `import type { QueryResultRow } from 'pg';
client.query<QueryResultRow>('SELECT 1');`,
    );
    assertPasses(src);
  }
  {
    const { src } = makeSource(roots);
    writeLexical(
      src,
      `import type { QueryResult, QueryResultRow } from 'pg';
declare const pgLike: {
  query<R extends QueryResultRow = QueryResultRow>(
    sql: string,
  ): Promise<QueryResult<R>>;
};
pgLike.query('SELECT 1');`,
    );
    assertRejects(src, 'query call must specify');
  }
  {
    const { src } = makeSource(roots);
    writePgFixture(
      src,
      `declare const searchIndex: { query(term: string): string };
searchIndex.query('term');`,
    );
    assertPasses(src);
  }
});

test('query checker covers result wrappers and nullable optional receivers', (t) => {
  const roots = new Set();
  cleanupAfter(t, roots);
  const declarations = `import type {
  PoolClient,
  QueryResult,
  QueryResultRow,
} from 'pg';
interface ExtensionUntyped extends QueryResult {
  trace: string;
}
interface ExtensionTyped<R extends QueryResultRow> extends QueryResult<R> {
  trace: string;
}
type IntersectionUntyped = QueryResult & { trace: string };
type IntersectionTyped<R extends QueryResultRow> = QueryResult<R> & {
  trace: string;
};
declare const extensionUntyped: {
  query<R extends QueryResultRow = QueryResultRow>(
    sql: string,
  ): Promise<ExtensionUntyped>;
};
declare const extensionTyped: {
  query<R extends QueryResultRow = QueryResultRow>(
    sql: string,
  ): Promise<ExtensionTyped<R>>;
};
declare const intersectionUntyped: {
  query<R extends QueryResultRow = QueryResultRow>(
    sql: string,
  ): Promise<IntersectionUntyped>;
};
declare const intersectionTyped: {
  query<R extends QueryResultRow = QueryResultRow>(
    sql: string,
  ): Promise<IntersectionTyped<R>>;
};
declare const nullableClient: PoolClient | undefined;
`;
  {
    const { src } = makeSource(roots);
    writeLexical(
      src,
      `${declarations}
extensionUntyped.query('SELECT 1');
extensionTyped.query('SELECT 1');
intersectionUntyped.query('SELECT 1');
intersectionTyped.query('SELECT 1');
nullableClient?.query('SELECT 1');
nullableClient?.['query']('SELECT 1');`,
    );
    const result = runGate(src);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.equal(
      result.stderr.match(/query call must specify/g)?.length,
      6,
      result.stdout + result.stderr,
    );
  }
  {
    const { src } = makeSource(roots);
    writeLexical(
      src,
      `${declarations}
extensionUntyped.query<{ id: number }>('SELECT 1');
extensionTyped.query<{ id: number }>('SELECT 1');
intersectionUntyped.query<{ id: number }>('SELECT 1');
intersectionTyped.query<{ id: number }>('SELECT 1');
nullableClient?.query<{ id: number }>('SELECT 1');
nullableClient?.['query']<{ id: number }>('SELECT 1');`,
    );
    assertPasses(src);
  }
});

test('NoRows rejects consuming rows from pg.QueryResult<never>', (t) => {
  const roots = new Set();
  cleanupAfter(t, roots);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-gate-rows-'));
  roots.add(root);
  const fixture = path.join(root, 'no-rows.ts');
  const rowsPath = path
    .relative(path.dirname(fixture), path.join(ROOT, 'src', 'db', 'rows.ts'))
    .split(path.sep)
    .join('/');
  fs.writeFileSync(
    fixture,
    `import type { QueryResult } from 'pg';
import type { NoRows } from '${rowsPath}';

declare const result: QueryResult<NoRows>;
const id: string = result.rows[0].id;
void id;
`,
  );
  const configPath = path.join(root, 'tsconfig.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      compilerOptions: {
        baseUrl: ROOT,
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        noEmit: true,
        paths: {
          pg: [path.join(ROOT, 'node_modules', '@types', 'pg', 'index.d.ts')],
        },
        skipLibCheck: true,
        strict: true,
        target: 'ES2023',
      },
      files: [fixture, path.join(ROOT, 'src', 'http', 'express.d.ts')],
    }),
  );
  const result = spawnSync(process.execPath, [TSC, '--project', configPath], {
    encoding: 'utf8',
  });
  const output = result.stdout + result.stderr;
  assert.notEqual(result.status, 0, output);
  assert.match(output, /TS2339/);
});

test('suppression checks scan comments, not string literals', (t) => {
  const roots = new Set();
  cleanupAfter(t, roots);
  {
    const { src } = makeSource(roots);
    writeLexical(src, "const text = '@ts-ignore';");
    assertPasses(src);
  }
  {
    const { src } = makeSource(roots);
    writeLexical(src, '// @ts-ignore');
    assertRejects(src, 'type suppression comment');
  }
});

function lineFixture(count, trailingNewline) {
  return (
    Array.from(
      { length: count },
      (_, index) => `export const line${index} = ${index};`,
    ).join('\n') + (trailingNewline ? '\n' : '')
  );
}

test('line counting treats a final newline as formatting, not an extra line', (t) => {
  const roots = new Set();
  cleanupAfter(t, roots);
  {
    const { src } = makeSource(roots);
    writeLexical(src);
    fs.writeFileSync(path.join(src, 'boundary.ts'), lineFixture(999, false));
    assertPasses(src);
  }
  {
    const { src } = makeSource(roots);
    writeLexical(src);
    fs.writeFileSync(path.join(src, 'boundary.ts'), lineFixture(1000, true));
    assertPasses(src);
  }
  {
    const { src } = makeSource(roots);
    writeLexical(src);
    fs.writeFileSync(path.join(src, 'boundary.ts'), lineFixture(1001, true));
    assertRejects(src, 'file over 1,000 lines');
  }
});
