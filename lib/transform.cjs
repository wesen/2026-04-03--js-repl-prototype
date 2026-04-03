const ts = require('typescript');
const { collectBoundNames } = require('./ts-analyzer.cjs');

function createSourceFile(source, fileName = 'cell.js') {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
}

function printer() {
  return ts.createPrinter({
    removeComments: false,
    newLine: ts.NewLineKind.LineFeed,
  });
}

function printNode(node, sourceFile, p = printer()) {
  return p.printNode(ts.EmitHint.Unspecified, node, sourceFile);
}

function variableKindFromList(list) {
  if ((list.flags & ts.NodeFlags.Const) !== 0) {
    return 'const';
  }
  if ((list.flags & ts.NodeFlags.Let) !== 0) {
    return 'let';
  }
  return 'var';
}

function literal(value) {
  return JSON.stringify(value);
}

function declInfo(cellId, stmtIndex, declIndex, name, stmt, sourceFile) {
  const start = sourceFile.getLineAndCharacterOfPosition(stmt.getStart(sourceFile));
  const end = sourceFile.getLineAndCharacterOfPosition(stmt.getEnd());
  return {
    cellId,
    stmtIndex,
    declIndex,
    name,
    line: start.line + 1,
    col: start.character + 1,
    endLine: end.line + 1,
    endCol: end.character + 1,
    sourceSnippet: stmt.getText(sourceFile).replace(/\s+/g, ' ').trim().slice(0, 240),
    how: 'top-level declaration rewrite',
  };
}

function rewriteVariableStatement(stmt, sourceFile, p, cellId, stmtIndex, state) {
  const kind = variableKindFromList(stmt.declarationList);
  const pieces = [];
  const rewrites = [];

  stmt.declarationList.declarations.forEach((decl, declIndex) => {
    const boundNames = collectBoundNames(decl.name, []);
    const patternText = printNode(decl.name, sourceFile, p);
    const initializerText = decl.initializer ? printNode(decl.initializer, sourceFile, p) : undefined;
    const tempName = `__replTemp_${cellId}_${state.tempCounter++}`;

    const innerDeclaration = `${kind} ${patternText}${initializerText ? ` = ${initializerText}` : ''};`;
    const returnExpr = ts.isIdentifier(decl.name)
      ? decl.name.text
      : `{ ${boundNames.map((name) => `${JSON.stringify(name)}: ${name}`).join(', ')} }`;

    pieces.push(`const ${tempName} = await (async () => { ${innerDeclaration} return ${returnExpr}; })();`);

    for (const name of boundNames) {
      const info = declInfo(cellId, stmtIndex, declIndex, name, stmt, sourceFile);
      const valueExpr = ts.isIdentifier(decl.name)
        ? tempName
        : `${tempName}[${JSON.stringify(name)}]`;
      pieces.push(`__replHelpers.declareValue(${literal(name)}, ${literal(kind)}, ${cellId}, ${literal(info)}, ${valueExpr});`);
      rewrites.push({
        kind: 'variable',
        originalKind: kind,
        name,
        strategy: 'rewritten to helper-backed session assignment',
        obtainedBy: ['typescript top-level statement walk'],
        sourceSnippet: info.sourceSnippet,
      });
    }
  });

  return { pieces, rewrites };
}

function rewriteFunctionDeclaration(stmt, sourceFile, p, cellId, stmtIndex) {
  if (!stmt.name) {
    return { pieces: [printNode(stmt, sourceFile, p)], rewrites: [] };
  }
  const printed = printNode(stmt, sourceFile, p);
  const info = declInfo(cellId, stmtIndex, 0, stmt.name.text, stmt, sourceFile);
  return {
    pieces: [
      `__replHelpers.declareValue(${literal(stmt.name.text)}, ${literal('function')}, ${cellId}, ${literal(info)}, (${printed}));`,
    ],
    rewrites: [{
      kind: 'function',
      originalKind: 'function',
      name: stmt.name.text,
      strategy: 'rewritten to helper-backed function value registration',
      obtainedBy: ['typescript top-level statement walk'],
      sourceSnippet: info.sourceSnippet,
    }],
  };
}

function rewriteClassDeclaration(stmt, sourceFile, p, cellId, stmtIndex) {
  if (!stmt.name) {
    return { pieces: [printNode(stmt, sourceFile, p)], rewrites: [] };
  }
  const printed = printNode(stmt, sourceFile, p);
  const info = declInfo(cellId, stmtIndex, 0, stmt.name.text, stmt, sourceFile);
  return {
    pieces: [
      `__replHelpers.declareValue(${literal(stmt.name.text)}, ${literal('class')}, ${cellId}, ${literal(info)}, (${printed}));`,
    ],
    rewrites: [{
      kind: 'class',
      originalKind: 'class',
      name: stmt.name.text,
      strategy: 'rewritten to helper-backed class value registration',
      obtainedBy: ['typescript top-level statement walk'],
      sourceSnippet: info.sourceSnippet,
    }],
  };
}

function buildExecutableSource(source, cellId = 0) {
  const sourceFile = createSourceFile(source, `cell-${cellId}.js`);
  const p = printer();
  const state = { tempCounter: 1 };
  const rewrites = [];
  const pieces = [];

  const parseDiagnostics = (sourceFile.parseDiagnostics || []).map((diag) => ({
    code: diag.code,
    message: ts.flattenDiagnosticMessageText(diag.messageText, '\n'),
  }));

  const unsupported = [];

  const lastStatement = sourceFile.statements.length ? sourceFile.statements[sourceFile.statements.length - 1] : null;

  sourceFile.statements.forEach((stmt, stmtIndex) => {
    if (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt) || ts.isExportAssignment(stmt) || ts.isImportEqualsDeclaration(stmt)) {
      unsupported.push({
        kind: ts.SyntaxKind[stmt.kind] || `Kind${stmt.kind}`,
        text: stmt.getText(sourceFile),
        reason: 'Module syntax is not executed by this script-mode prototype.',
      });
      pieces.push(`throw new SyntaxError(${literal('Module syntax is not supported by this REPL prototype. Use script-mode declarations or dynamic import.')});`);
      return;
    }

    if (ts.isVariableStatement(stmt)) {
      const result = rewriteVariableStatement(stmt, sourceFile, p, cellId, stmtIndex, state);
      pieces.push(...result.pieces);
      rewrites.push(...result.rewrites);
      return;
    }

    if (ts.isFunctionDeclaration(stmt)) {
      const result = rewriteFunctionDeclaration(stmt, sourceFile, p, cellId, stmtIndex);
      pieces.push(...result.pieces);
      rewrites.push(...result.rewrites);
      return;
    }

    if (ts.isClassDeclaration(stmt)) {
      const result = rewriteClassDeclaration(stmt, sourceFile, p, cellId, stmtIndex);
      pieces.push(...result.pieces);
      rewrites.push(...result.rewrites);
      return;
    }

    if (stmt === lastStatement && ts.isExpressionStatement(stmt)) {
      pieces.push(`return (${printNode(stmt.expression, sourceFile, p)});`);
      return;
    }

    pieces.push(printNode(stmt, sourceFile, p));
  });

  if (!pieces.length || !/^\s*return\b/.test(pieces[pieces.length - 1])) {
    pieces.push('return undefined;');
  }

  const indentedBody = pieces.map((piece) => `    ${piece}`).join('\n');
  const executableSource = `\n(async (__replScope, __replHelpers) => {\n  with (__replHelpers.scopeProxy) {\n${indentedBody}\n  }\n})(globalThis.__replScope, globalThis.__replHelpers)\n`;

  const provenance = [
    {
      category: 'rewrite',
      method: 'Top-level declaration transformer',
      detail: 'Rewrote top-level var/let/const/function/class declarations into helper-backed session assignments to avoid redeclaration collisions between cells.',
    },
    {
      category: 'rewrite',
      method: 'Async wrapper',
      detail: 'Wrapped each cell in an async IIFE plus a with(scopeProxy) block so top-level await works and previous session bindings remain readable by bare identifier.',
    },
  ];

  return {
    executableSource,
    rewrites,
    parseDiagnostics,
    unsupported,
    provenance,
  };
}

module.exports = {
  buildExecutableSource,
};
