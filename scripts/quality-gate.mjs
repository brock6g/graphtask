// Quality gate — AST-level bans that tsc and oxlint cannot express directly.
// Materialized from the migration plan's M5 "thermo-nuclear static gates":
//   docs/plans/2026-08-13-js-to-ts-migration.md (Milestone 5, step 8).
//
// Bans across src/ (zero tolerance):
//   1. explicit `any`
//   2. non-null assertions (`x!`)
//   3. angle-bracket assertions (`<T>value`)
//   4. casts (`value as T`) except `as const`
//   5. `@ts-nocheck` / `@ts-ignore` / `@ts-expect-error` / `TODO(strict)`
//   6. source files over 1,000 lines
//   7. any .js file under src/  (the server must be pure TypeScript)
//   8. statically known relative .js imports — exactly one allowed:
//      public/search-lexical.js (all other static specifiers are checked;
//      runtime-computed specifiers are outside static analysis)
//   9. direct pg/pg-compatible query calls without an explicit row type
//
// Exit 0 = clean. Run via `npm run quality-gate`.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const SRC = process.env.QUALITY_GATE_SRC || 'src';
const ALLOWED_JS_IMPORT = '../../../public/search-lexical.js';
const ALLOWED_JS_IMPORT_FILE = path.join(SRC, 'search/retrievers/lexical.ts');

const files = [];
const visitDir = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) visitDir(full);
    else if (full.endsWith('.ts')) files.push(full);
  }
};
visitDir(SRC);

const projectConfigPath = ts.findConfigFile(
  process.cwd(),
  ts.sys.fileExists,
  'tsconfig.json',
);
if (!projectConfigPath) throw new Error('quality gate requires tsconfig.json');
const projectConfig = ts.readConfigFile(projectConfigPath, ts.sys.readFile);
if (projectConfig.error) throw new Error('unable to read tsconfig.json');
const parsedConfig = ts.parseJsonConfigFileContent(
  projectConfig.config,
  ts.sys,
  path.dirname(projectConfigPath),
);
if (parsedConfig.errors.length)
  throw new Error('unable to parse tsconfig.json');
const projectRoot = path.dirname(projectConfigPath);
const compilerOptions = {
  ...parsedConfig.options,
  baseUrl: projectRoot,
  paths: {
    ...parsedConfig.options.paths,
    pg: [path.resolve(projectRoot, 'node_modules/@types/pg/index.d.ts')],
  },
};
const program = ts.createProgram({
  rootNames: files,
  options: compilerOptions,
});
const checker = program.getTypeChecker();

const pgExports = new Map();
for (const sourceFile of program.getSourceFiles()) {
  let moduleSymbol;
  const findPgImport = (node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === 'pg'
    ) {
      moduleSymbol = checker.getSymbolAtLocation(node.moduleSpecifier);
      return;
    }
    ts.forEachChild(node, findPgImport);
  };
  findPgImport(sourceFile);
  if (moduleSymbol) {
    for (const symbol of checker.getExportsOfModule(moduleSymbol))
      pgExports.set(String(symbol.escapedName), symbol);
    break;
  }
}

const getPgType = (name) => {
  const symbol = pgExports.get(name);
  return symbol ? checker.getDeclaredTypeOfSymbol(symbol) : undefined;
};
const queryResultRowType = getPgType('QueryResultRow');
const queryResultType = getPgType('QueryResult');
const sameQueryResultRowType = (type) => {
  if (!type || !queryResultRowType || type.flags & ts.TypeFlags.Any)
    return false;
  if (type === queryResultRowType || type.symbol === queryResultRowType.symbol)
    return true;
  return (
    checker.isTypeAssignableTo(type, queryResultRowType) &&
    checker.isTypeAssignableTo(queryResultRowType, type)
  );
};
const isQueryResultReturnType = (type) => {
  const awaitedType = checker.getAwaitedType(type);
  const seen = new Set();
  const visit = (candidate) => {
    if (!candidate || seen.has(candidate)) return false;
    seen.add(candidate);
    if (queryResultType && candidate.target === queryResultType) return true;
    if (
      candidate.flags & ts.TypeFlags.Intersection &&
      candidate.types.some(visit)
    )
      return true;
    if (candidate.getBaseTypes?.()?.some(visit)) return true;
    return candidate.target?.getBaseTypes?.()?.some(visit) ?? false;
  };
  return visit(awaitedType);
};
const isPgQueryMethodType = (type) =>
  [checker.getNonNullableType(type)]
    .flatMap((candidate) =>
      candidate.flags & ts.TypeFlags.Union ? candidate.types : [candidate],
    )
    .some((candidate) =>
      candidate.getCallSignatures().some((signature) => {
        if (
          !signature.typeParameters?.some((typeParameter) =>
            sameQueryResultRowType(
              checker.getBaseConstraintOfType(typeParameter),
            ),
          )
        )
          return false;
        return isQueryResultReturnType(signature.getReturnType());
      }),
    );

const findings = [];
let allowedJsImportCount = 0;
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  const source = program.getSourceFile(file);
  if (!source) throw new Error(`quality gate could not load ${file}`);
  const report = (node, label) => {
    const { line, character } = source.getLineAndCharacterOfPosition(
      node.getStart(source),
    );
    findings.push(`${file}:${line + 1}:${character + 1}: ${label}`);
  };
  const reportAt = (position, label) => {
    const { line, character } = source.getLineAndCharacterOfPosition(position);
    findings.push(`${file}:${line + 1}:${character + 1}: ${label}`);
  };
  const reportJsSpecifier = (node, specifier) => {
    if (specifier === ALLOWED_JS_IMPORT) {
      allowedJsImportCount += 1;
      if (file !== ALLOWED_JS_IMPORT_FILE) {
        report(
          node,
          `allowed relative .js import must be exactly once in ${ALLOWED_JS_IMPORT_FILE}`,
        );
      }
      return;
    }
    const pathSpecifier = specifier.split(/[?#]/, 1)[0];
    let decodedSpecifier;
    try {
      decodedSpecifier = decodeURIComponent(pathSpecifier);
    } catch {
      report(node, `malformed static import specifier '${specifier}'`);
      return;
    }
    if (!decodedSpecifier.startsWith('.') || !/\.js$/i.test(decodedSpecifier))
      return;
    report(node, `relative .js import '${specifier}'`);
  };
  const reportQuery = (node) => {
    if (
      isPgQueryMethodType(checker.getTypeAtLocation(node.expression)) &&
      !node.typeArguments?.length
    ) {
      report(node, 'query call must specify a row type with query<Row>()');
    }
  };
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) report(node, 'explicit any');
    if (ts.isNonNullExpression(node)) report(node, 'non-null assertion');
    if (ts.isTypeAssertionExpression(node))
      report(node, 'angle-bracket assertion');
    if (ts.isAsExpression(node) && node.type.getText(source) !== 'const')
      report(node, 'cast');
    if (ts.isCallExpression(node)) reportQuery(node);
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      reportJsSpecifier(node.moduleSpecifier, node.moduleSpecifier.text);
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      reportJsSpecifier(node.moduleSpecifier, node.moduleSpecifier.text);
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      (ts.isStringLiteral(node.arguments[0]) ||
        ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))
    ) {
      reportJsSpecifier(node.arguments[0], node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    text,
  );
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const comment = scanner.getTokenText();
      if (/@ts-(?:nocheck|ignore|expect-error)|TODO\(strict\)/.test(comment)) {
        reportAt(scanner.getTokenPos(), 'type suppression comment');
      }
    }
    token = scanner.scan();
  }
}

if (allowedJsImportCount !== 1) {
  findings.push(
    `relative .js import requires exactly one occurrence of '${ALLOWED_JS_IMPORT}' (found ${allowedJsImportCount})`,
  );
}

const jsFiles = [];
const visitJs = (dir) => {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) visitJs(full);
    else if (full.toLowerCase().endsWith('.js')) jsFiles.push(full);
  }
};
visitJs(SRC);
for (const f of jsFiles)
  findings.push(`${f}: JavaScript file under src/ (server must be TypeScript)`);

const big = [];
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  if (lines > 1000) big.push(`${file}: ${lines} lines (> 1000)`);
}
if (big.length) findings.push(...big.map((f) => `${f}: file over 1,000 lines`));

if (findings.length) {
  console.error(`quality gate: ${findings.length} finding(s)`);
  for (const f of findings) console.error(`  ${f}`);
  process.exit(1);
}
console.log(`quality gate: clean (${files.length} files)`);
