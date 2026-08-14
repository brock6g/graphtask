// Quality gate — AST-level bans that tsc and oxlint cannot express directly.
// Materialized from the migration plan's M5 "thermo-nuclear static gates":
//   docs/plans/2026-08-13-js-to-ts-migration.md (Milestone 5, step 8).
//
// Bans across src/ (zero tolerance, no allowlist):
//   1. explicit `any`
//   2. non-null assertions (`x!`)
//   3. angle-bracket assertions (`<T>value`)
//   4. casts (`value as T`) except `as const`
//   5. `@ts-nocheck` / `@ts-ignore` / `@ts-expect-error` / `TODO(strict)`
//   6. source files over 1,000 lines
//   7. any .js file under src/  (the server must be pure TypeScript)
//   8. relative .js imports — exactly one allowed: public/search-lexical.js
//
// Exit 0 = clean. Run via `npm run quality-gate`.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const SRC = 'src';
const ALLOWED_JS_IMPORTS = new Set(['../../../public/search-lexical.js']);

const files = [];
const visitDir = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) visitDir(full);
    else if (full.endsWith('.ts')) files.push(full);
  }
};
visitDir(SRC);

const findings = [];
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const report = (node, label) => {
    const { line, character } = source.getLineAndCharacterOfPosition(
      node.getStart(source),
    );
    findings.push(`${file}:${line + 1}:${character + 1}: ${label}`);
  };
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) report(node, 'explicit any');
    if (ts.isNonNullExpression(node)) report(node, 'non-null assertion');
    if (ts.isTypeAssertionExpression(node))
      report(node, 'angle-bracket assertion');
    if (ts.isAsExpression(node) && node.type.getText(source) !== 'const')
      report(node, 'cast');
    ts.forEachChild(node, visit);
  };
  visit(source);

  for (const [i, lineText] of text.split('\n').entries()) {
    if (/@ts-(?:nocheck|ignore|expect-error)|TODO\(strict\)/.test(lineText)) {
      findings.push(`${file}:${i + 1}:1: type suppression comment`);
    }
    // Only relative runtime imports may name .js files.
    for (const m of lineText.matchAll(/from\s+['"](\.[^'"]+\.js)['"]/g)) {
      if (!ALLOWED_JS_IMPORTS.has(m[1])) {
        findings.push(`${file}:${i + 1}:1: relative .js import '${m[1]}'`);
      }
    }
  }
}

const jsFiles = [];
const visitJs = (dir) => {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) visitJs(full);
    else if (full.endsWith('.js')) jsFiles.push(full);
  }
};
visitJs(SRC);
for (const f of jsFiles)
  findings.push(`${f}: JavaScript file under src/ (server must be TypeScript)`);

const big = [];
for (const file of files) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').length;
  if (lines > 1000) big.push(`${file}: ${lines} lines (> 1000)`);
}
if (big.length) findings.push(...big.map((f) => `${f}: file over 1,000 lines`));

if (findings.length) {
  console.error(`quality gate: ${findings.length} finding(s)`);
  for (const f of findings) console.error(`  ${f}`);
  process.exit(1);
}
console.log(`quality gate: clean (${files.length} files)`);
