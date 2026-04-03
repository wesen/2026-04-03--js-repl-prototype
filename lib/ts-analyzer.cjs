const ts = require('typescript');

const COMPILER_OPTIONS = {
  allowJs: true,
  checkJs: false,
  noResolve: true,
  noLib: true,
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.None,
  moduleResolution: ts.ModuleResolutionKind.Classic,
  allowNonTsExtensions: true,
};

function isValidIdentifier(name) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);
}

function createPrelude(existingNames) {
  const safe = [...new Set((existingNames || []).filter(isValidIdentifier))].sort();
  if (!safe.length) {
    return { text: '', lineCount: 0, statementCount: 0 };
  }
  const lines = safe.map((name) => `var ${name};`);
  const text = `${lines.join('\n')}\n`;
  return {
    text,
    lineCount: lines.length,
    statementCount: lines.length,
  };
}

function createProgram(fileName, sourceText) {
  const host = ts.createCompilerHost(COMPILER_OPTIONS);
  host.getSourceFile = (name, languageVersion) => {
    if (name !== fileName) {
      return undefined;
    }
    return ts.createSourceFile(name, sourceText, languageVersion, true, ts.ScriptKind.JS);
  };
  host.readFile = (name) => (name === fileName ? sourceText : undefined);
  host.fileExists = (name) => name === fileName;
  host.writeFile = () => {};

  const program = ts.createProgram([fileName], COMPILER_OPTIONS, host);
  const sourceFile = program.getSourceFile(fileName);
  const checker = program.getTypeChecker();
  // Force binder/checker state so locals/symbols are populated.
  checker.getSymbolsInScope(sourceFile, ts.SymbolFlags.Value | ts.SymbolFlags.Type | ts.SymbolFlags.Namespace);

  return { program, sourceFile, checker };
}

function offsetInfo(sourceFile, pos, preludeLineCount = 0) {
  const lc = sourceFile.getLineAndCharacterOfPosition(pos);
  return {
    offset: pos,
    line: Math.max(1, lc.line + 1 - preludeLineCount),
    col: lc.character + 1,
  };
}

function spanInfo(sourceFile, node, preludeLineCount = 0) {
  const start = node.getStart(sourceFile);
  const end = node.getEnd();
  return {
    start: offsetInfo(sourceFile, start, preludeLineCount),
    end: offsetInfo(sourceFile, end, preludeLineCount),
  };
}

function nodeText(sourceFile, node, maxLen = 160) {
  let text = node.getText(sourceFile);
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > maxLen) {
    return `${text.slice(0, maxLen - 1)}…`;
  }
  return text;
}

function collectBoundNames(node, out = []) {
  if (!node) {
    return out;
  }

  if (ts.isIdentifier(node)) {
    out.push(node.text);
    return out;
  }

  if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) {
    for (const element of node.elements) {
      if (!element || ts.isOmittedExpression(element)) {
        continue;
      }
      if (ts.isBindingElement(element)) {
        collectBoundNames(element.name, out);
      }
    }
    return out;
  }

  if (ts.isBindingElement(node)) {
    collectBoundNames(node.name, out);
  }

  return out;
}

function declarationKindFromDeclaration(declaration, fallbackVariableKind = null) {
  if (!declaration) {
    return 'unknown';
  }
  if (ts.isFunctionDeclaration(declaration) || ts.isFunctionExpression(declaration)) {
    return 'function';
  }
  if (ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration)) {
    return 'class';
  }
  if (ts.isParameter(declaration)) {
    return 'param';
  }
  if (ts.isCatchClause(declaration)) {
    return 'catch';
  }
  if (ts.isBindingElement(declaration)) {
    return declarationKindFromDeclaration(declaration.parent?.parent, fallbackVariableKind);
  }
  if (ts.isVariableDeclaration(declaration)) {
    return variableKindFromDeclaration(declaration) || fallbackVariableKind || 'var';
  }
  if (ts.isImportClause(declaration) || ts.isImportSpecifier(declaration) || ts.isNamespaceImport(declaration)) {
    return 'import';
  }
  return fallbackVariableKind || 'unknown';
}

function variableKindFromDeclaration(declaration) {
  const list = declaration?.parent;
  if (!list || !ts.isVariableDeclarationList(list)) {
    return null;
  }
  if ((list.flags & ts.NodeFlags.Const) !== 0) {
    return 'const';
  }
  if ((list.flags & ts.NodeFlags.Let) !== 0) {
    return 'let';
  }
  return 'var';
}

function symbolOrigin(symbol, snippetStartPos) {
  if (!symbol || !symbol.declarations || !symbol.declarations.length) {
    return 'external';
  }
  const before = symbol.declarations.every((decl) => decl.getStart() < snippetStartPos);
  const after = symbol.declarations.some((decl) => decl.getStart() >= snippetStartPos);
  if (before && !after) {
    return 'session-prelude';
  }
  if (after) {
    return 'current-cell';
  }
  return 'external';
}

function symbolKey(symbol, checker, snippetStartPos) {
  if (!symbol) {
    return null;
  }
  const declaration = symbol.valueDeclaration || symbol.declarations?.[0];
  const start = declaration ? declaration.getStart() : -1;
  const origin = symbolOrigin(symbol, snippetStartPos);
  return `${origin}:${checker.symbolToString(symbol)}@${start}`;
}

const KIND_NAME_OVERRIDES = new Map([
  [ts.SyntaxKind.SourceFile, 'SourceFile'],
  [ts.SyntaxKind.Block, 'Block'],
  [ts.SyntaxKind.VariableStatement, 'VariableStatement'],
  [ts.SyntaxKind.VariableDeclaration, 'VariableDeclaration'],
  [ts.SyntaxKind.FunctionDeclaration, 'FunctionDeclaration'],
  [ts.SyntaxKind.FunctionExpression, 'FunctionExpression'],
  [ts.SyntaxKind.ArrowFunction, 'ArrowFunction'],
  [ts.SyntaxKind.ClassDeclaration, 'ClassDeclaration'],
  [ts.SyntaxKind.ClassExpression, 'ClassExpression'],
  [ts.SyntaxKind.MethodDeclaration, 'MethodDeclaration'],
  [ts.SyntaxKind.Constructor, 'Constructor'],
  [ts.SyntaxKind.GetAccessor, 'GetAccessor'],
  [ts.SyntaxKind.SetAccessor, 'SetAccessor'],
  [ts.SyntaxKind.Parameter, 'Parameter'],
  [ts.SyntaxKind.ExpressionStatement, 'ExpressionStatement'],
  [ts.SyntaxKind.CallExpression, 'CallExpression'],
  [ts.SyntaxKind.BinaryExpression, 'BinaryExpression'],
  [ts.SyntaxKind.Identifier, 'Identifier'],
  [ts.SyntaxKind.ReturnStatement, 'ReturnStatement'],
  [ts.SyntaxKind.IfStatement, 'IfStatement'],
  [ts.SyntaxKind.ForStatement, 'ForStatement'],
  [ts.SyntaxKind.ForInStatement, 'ForInStatement'],
  [ts.SyntaxKind.ForOfStatement, 'ForOfStatement'],
  [ts.SyntaxKind.CatchClause, 'CatchClause'],
  [ts.SyntaxKind.ImportDeclaration, 'ImportDeclaration'],
  [ts.SyntaxKind.ExportDeclaration, 'ExportDeclaration'],
  [ts.SyntaxKind.ExportAssignment, 'ExportAssignment'],
]);

function syntaxKindName(kind) {
  return KIND_NAME_OVERRIDES.get(kind) || ts.SyntaxKind[kind] || `Kind${kind}`;
}

function isPropertyNamePosition(node, parent) {
  if (!parent) {
    return false;
  }

  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return true;
  }
  if (ts.isPropertyDeclaration(parent) && parent.name === node) {
    return true;
  }
  if (ts.isMethodDeclaration(parent) && parent.name === node) {
    return true;
  }
  if (ts.isGetAccessorDeclaration(parent) && parent.name === node) {
    return true;
  }
  if (ts.isSetAccessorDeclaration(parent) && parent.name === node) {
    return true;
  }
  if (ts.isPropertyAssignment(parent) && parent.name === node && !parent.initializerIsShortHand) {
    return true;
  }
  if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) {
    return false;
  }
  if (ts.isBindingElement(parent) && parent.propertyName === node) {
    return true;
  }
  if (ts.isImportSpecifier(parent) && (parent.propertyName === node || parent.name === node)) {
    return true;
  }
  if (ts.isExportSpecifier(parent) && (parent.propertyName === node || parent.name === node)) {
    return true;
  }
  if (ts.isLabeledStatement(parent) && parent.label === node) {
    return true;
  }
  if ((ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) && parent.label === node) {
    return true;
  }
  if (ts.isQualifiedName(parent) && parent.right === node) {
    return true;
  }

  return false;
}

function isDeclarationName(node, parent) {
  if (!parent) {
    return false;
  }

  if (ts.isVariableDeclaration(parent) && parent.name === node) {
    return true;
  }
  if (ts.isBindingElement(parent) && parent.name === node) {
    return true;
  }
  if (ts.isParameter(parent) && parent.name === node) {
    return true;
  }
  if (ts.isFunctionDeclaration(parent) && parent.name === node) {
    return true;
  }
  if (ts.isFunctionExpression(parent) && parent.name === node) {
    return true;
  }
  if (ts.isClassDeclaration(parent) && parent.name === node) {
    return true;
  }
  if (ts.isClassExpression(parent) && parent.name === node) {
    return true;
  }
  if (ts.isImportClause(parent) && parent.name === node) {
    return true;
  }
  if (ts.isNamespaceImport(parent) && parent.name === node) {
    return true;
  }
  if (ts.isImportSpecifier(parent) && parent.name === node) {
    return true;
  }
  if (ts.isCatchClause(parent) && parent.variableDeclaration && parent.variableDeclaration.name === node) {
    return true;
  }
  return false;
}

function classifyIdentifierAccess(node, parent) {
  if (!parent) {
    return 'read';
  }
  if (ts.isBinaryExpression(parent) && parent.left === node) {
    const operator = parent.operatorToken.kind;
    if (operator === ts.SyntaxKind.EqualsToken ||
        operator === ts.SyntaxKind.PlusEqualsToken ||
        operator === ts.SyntaxKind.MinusEqualsToken ||
        operator === ts.SyntaxKind.AsteriskEqualsToken ||
        operator === ts.SyntaxKind.SlashEqualsToken ||
        operator === ts.SyntaxKind.PercentEqualsToken ||
        operator === ts.SyntaxKind.AsteriskAsteriskEqualsToken ||
        operator === ts.SyntaxKind.LessThanLessThanEqualsToken ||
        operator === ts.SyntaxKind.GreaterThanGreaterThanEqualsToken ||
        operator === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken ||
        operator === ts.SyntaxKind.AmpersandEqualsToken ||
        operator === ts.SyntaxKind.BarEqualsToken ||
        operator === ts.SyntaxKind.CaretEqualsToken ||
        operator === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
        operator === ts.SyntaxKind.BarBarEqualsToken ||
        operator === ts.SyntaxKind.QuestionQuestionEqualsToken) {
      return 'write';
    }
  }
  if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
    if (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken) {
      return 'read-write';
    }
  }
  if (ts.isDeleteExpression(parent)) {
    return 'write';
  }
  return 'read';
}

function summarizeSymbol(symbol, checker, sourceFile, preludeLineCount, snippetStartPos) {
  if (!symbol) {
    return null;
  }
  const declaration = symbol.valueDeclaration || symbol.declarations?.[0] || null;
  return {
    key: symbolKey(symbol, checker, snippetStartPos),
    name: checker.symbolToString(symbol),
    flags: symbol.flags,
    flagsText: symbolFlagsText(symbol.flags),
    origin: symbolOrigin(symbol, snippetStartPos),
    declarationKind: declaration ? declarationKindFromDeclaration(declaration) : 'unknown',
    declaredAt: declaration ? spanInfo(sourceFile, declaration, preludeLineCount) : null,
  };
}

function symbolFlagsText(flags) {
  const names = [];
  for (const [name, value] of Object.entries(ts.SymbolFlags)) {
    if (typeof value !== 'number') {
      continue;
    }
    if (value !== 0 && (flags & value) === value) {
      names.push(name);
    }
  }
  return [...new Set(names)].slice(0, 6).join('|');
}

function analyzeTopLevelDeclarations(sourceFile, checker, preludeStatementCount, preludeLineCount, snippetStartPos) {
  const declarations = [];
  const functionDetails = [];
  const classDetails = [];
  const statements = sourceFile.statements.slice(preludeStatementCount);

  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      const kind = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
        ? 'const'
        : (stmt.declarationList.flags & ts.NodeFlags.Let) !== 0
          ? 'let'
          : 'var';
      for (const decl of stmt.declarationList.declarations) {
        const boundNames = collectBoundNames(decl.name, []);
        const initializerText = decl.initializer ? nodeText(sourceFile, decl.initializer, 120) : 'undefined';
        for (const name of boundNames) {
          declarations.push({
            name,
            kind,
            sourceKind: syntaxKindName(decl.name.kind),
            patternText: nodeText(sourceFile, decl.name, 120),
            initializerText,
            span: spanInfo(sourceFile, decl, preludeLineCount),
            obtainedBy: ['typescript.SourceFile.statements', 'collectBoundNames'],
          });
        }
      }
      continue;
    }

    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const symbol = checker.getSymbolAtLocation(stmt.name);
      const params = stmt.parameters.flatMap((param) => collectBoundNames(param.name, []));
      declarations.push({
        name: stmt.name.text,
        kind: 'function',
        sourceKind: 'FunctionDeclaration',
        patternText: stmt.name.text,
        initializerText: null,
        span: spanInfo(sourceFile, stmt, preludeLineCount),
        obtainedBy: ['typescript.SourceFile.statements', 'checker.getSymbolAtLocation'],
      });
      functionDetails.push({
        name: stmt.name.text,
        async: !!stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword),
        generator: !!stmt.asteriskToken,
        params,
        locals: scopeLocals(stmt, checker, sourceFile, preludeLineCount, snippetStartPos),
        span: spanInfo(sourceFile, stmt, preludeLineCount),
        symbol: summarizeSymbol(symbol, checker, sourceFile, preludeLineCount, snippetStartPos),
        obtainedBy: ['typescript.FunctionDeclaration', 'node.locals'],
      });
      continue;
    }

    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const symbol = checker.getSymbolAtLocation(stmt.name);
      const methods = [];
      for (const member of stmt.members) {
        if (ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member) || ts.isConstructorDeclaration(member)) {
          const memberName = member.name ? member.name.getText(sourceFile) : 'constructor';
          const params = member.parameters ? member.parameters.flatMap((param) => collectBoundNames(param.name, [])) : [];
          methods.push({
            name: memberName,
            kind: syntaxKindName(member.kind),
            async: !!member.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword),
            static: !!member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword),
            params,
            span: spanInfo(sourceFile, member, preludeLineCount),
          });
        }
      }
      declarations.push({
        name: stmt.name.text,
        kind: 'class',
        sourceKind: 'ClassDeclaration',
        patternText: stmt.name.text,
        initializerText: stmt.heritageClauses?.length ? stmt.heritageClauses[0].getText(sourceFile) : null,
        span: spanInfo(sourceFile, stmt, preludeLineCount),
        obtainedBy: ['typescript.SourceFile.statements'],
      });
      classDetails.push({
        name: stmt.name.text,
        extendsText: stmt.heritageClauses?.map((clause) => clause.getText(sourceFile)).join(', ') || null,
        methods,
        span: spanInfo(sourceFile, stmt, preludeLineCount),
        symbol: summarizeSymbol(symbol, checker, sourceFile, preludeLineCount, snippetStartPos),
        obtainedBy: ['typescript.ClassDeclaration'],
      });
      continue;
    }
  }

  return { declarations, functionDetails, classDetails };
}

function scopeLocals(node, checker, sourceFile, preludeLineCount, snippetStartPos) {
  if (!node?.locals) {
    return [];
  }
  const locals = [];
  for (const symbol of node.locals.values()) {
    locals.push(summarizeSymbol(symbol, checker, sourceFile, preludeLineCount, snippetStartPos));
  }
  locals.sort((a, b) => a.name.localeCompare(b.name));
  return locals;
}

function collectReferences(sourceFile, checker, preludeStatementCount, preludeLineCount, snippetStartPos) {
  const references = [];
  const refGroups = new Map();

  function visit(node, parent) {
    if (ts.isIdentifier(node)) {
      if (!isDeclarationName(node, parent) && !isPropertyNamePosition(node, parent)) {
        const symbol = checker.getSymbolAtLocation(node);
        const ref = {
          name: node.text,
          span: spanInfo(sourceFile, node, preludeLineCount),
          parentKind: parent ? syntaxKindName(parent.kind) : 'None',
          access: classifyIdentifierAccess(node, parent),
          obtainedBy: ['checker.getSymbolAtLocation'],
          resolved: summarizeSymbol(symbol, checker, sourceFile, preludeLineCount, snippetStartPos),
        };
        references.push(ref);
        if (ref.resolved?.key) {
          const group = refGroups.get(ref.resolved.key) || {
            symbol: ref.resolved,
            uses: [],
          };
          group.uses.push({
            name: ref.name,
            span: ref.span,
            access: ref.access,
          });
          refGroups.set(ref.resolved.key, group);
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, node));
  }

  for (const stmt of sourceFile.statements.slice(preludeStatementCount)) {
    visit(stmt, sourceFile);
  }

  const groupedReferences = [...refGroups.values()]
    .map((group) => ({
      ...group,
      useCount: group.uses.length,
    }))
    .sort((a, b) => a.symbol.name.localeCompare(b.symbol.name));

  return { references, groupedReferences };
}

function collectScopes(sourceFile, checker, preludeStatementCount, preludeLineCount, snippetStartPos) {
  const scopes = [];
  let nextID = 1;

  function scopeKind(node) {
    if (ts.isSourceFile(node)) return 'global';
    if (ts.isFunctionLike(node)) return 'function';
    if (ts.isCatchClause(node)) return 'catch';
    if (ts.isBlock(node)) return 'block';
    if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) return 'loop';
    return 'scope';
  }

  function ownsScope(node) {
    return ts.isSourceFile(node) || ts.isFunctionLike(node) || ts.isCatchClause(node) || (ts.isBlock(node) && !!node.locals) || ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node);
  }

  function visit(node, parentScopeID) {
    let currentScopeID = parentScopeID;
    if (ownsScope(node)) {
      const start = ts.isSourceFile(node)
        ? sourceFile.statements[preludeStatementCount]?.getStart(sourceFile) ?? node.getStart(sourceFile)
        : node.getStart(sourceFile);
      const end = node.getEnd();
      const scope = {
        id: nextID++,
        parentId: parentScopeID,
        kind: scopeKind(node),
        nodeKind: syntaxKindName(node.kind),
        span: {
          start: offsetInfo(sourceFile, start, preludeLineCount),
          end: offsetInfo(sourceFile, end, preludeLineCount),
        },
        locals: scopeLocals(node, checker, sourceFile, preludeLineCount, snippetStartPos),
        obtainedBy: ['typescript binder node.locals'],
      };
      scopes.push(scope);
      currentScopeID = scope.id;
    }
    ts.forEachChild(node, (child) => {
      if (ts.isSourceFile(node) && sourceFile.statements.indexOf(child) < preludeStatementCount) {
        return;
      }
      visit(child, currentScopeID);
    });
  }

  visit(sourceFile, null);
  return scopes;
}

function buildAstTree(sourceFile, preludeStatementCount, preludeLineCount, maxNodes = 400) {
  let seen = 0;

  function build(node) {
    if (!node || seen >= maxNodes) {
      return null;
    }
    seen += 1;
    const children = [];
    ts.forEachChild(node, (child) => {
      if (ts.isSourceFile(node) && sourceFile.statements.indexOf(child) < preludeStatementCount) {
        return;
      }
      const built = build(child);
      if (built) {
        children.push(built);
      }
    });
    return {
      kind: syntaxKindName(node.kind),
      span: spanInfo(sourceFile, node, preludeLineCount),
      text: nodeText(sourceFile, node, 120),
      childCount: children.length,
      children,
    };
  }

  const pseudoRoot = {
    kind: 'SourceFile',
    span: {
      start: { line: 1, col: 1, offset: 0 },
      end: offsetInfo(sourceFile, sourceFile.getEnd(), preludeLineCount),
    },
    text: '<snippet>',
    childCount: 0,
    children: [],
  };

  for (const stmt of sourceFile.statements.slice(preludeStatementCount)) {
    const built = build(stmt);
    if (built) {
      pseudoRoot.children.push(built);
    }
  }
  pseudoRoot.childCount = pseudoRoot.children.length;
  return pseudoRoot;
}

function collectUnsupported(sourceFile, preludeStatementCount, preludeLineCount) {
  const unsupported = [];
  for (const stmt of sourceFile.statements.slice(preludeStatementCount)) {
    if (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt) || ts.isExportAssignment(stmt) || ts.isImportEqualsDeclaration(stmt)) {
      unsupported.push({
        kind: syntaxKindName(stmt.kind),
        text: nodeText(sourceFile, stmt, 120),
        span: spanInfo(sourceFile, stmt, preludeLineCount),
        reason: 'Module syntax is not executed by this script-mode REPL prototype.',
      });
    }
  }
  return unsupported;
}

function topLevelStatementsSummary(sourceFile, preludeStatementCount, preludeLineCount) {
  return sourceFile.statements.slice(preludeStatementCount).map((stmt) => ({
    kind: syntaxKindName(stmt.kind),
    text: nodeText(sourceFile, stmt, 140),
    span: spanInfo(sourceFile, stmt, preludeLineCount),
    obtainedBy: ['typescript.SourceFile.statements'],
  }));
}

function diagnosticsForSourceFile(sourceFile, preludeLineCount) {
  return (sourceFile.parseDiagnostics || []).map((diag) => {
    const start = diag.start ?? 0;
    const length = diag.length ?? 0;
    return {
      code: diag.code,
      category: ts.DiagnosticCategory[diag.category] || 'Unknown',
      message: ts.flattenDiagnosticMessageText(diag.messageText, '\n'),
      span: {
        start: offsetInfo(sourceFile, start, preludeLineCount),
        end: offsetInfo(sourceFile, start + length, preludeLineCount),
      },
      obtainedBy: ['sourceFile.parseDiagnostics'],
    };
  });
}

function analyzeSource(source, existingNames = [], cellId = 0) {
  const prelude = createPrelude(existingNames);
  const combinedSource = `${prelude.text}${source}`;
  const fileName = `cell-${cellId || 0}.js`;
  const { sourceFile, checker } = createProgram(fileName, combinedSource);
  const snippetStartPos = prelude.text.length;
  const preludeStatementCount = prelude.statementCount;
  const preludeLineCount = prelude.lineCount;

  const diagnostics = diagnosticsForSourceFile(sourceFile, preludeLineCount)
    .filter((diag) => diag.span.end.line >= 1);
  const topLevelStatements = topLevelStatementsSummary(sourceFile, preludeStatementCount, preludeLineCount);
  const { declarations, functionDetails, classDetails } = analyzeTopLevelDeclarations(
    sourceFile,
    checker,
    preludeStatementCount,
    preludeLineCount,
    snippetStartPos,
  );
  const { references, groupedReferences } = collectReferences(
    sourceFile,
    checker,
    preludeStatementCount,
    preludeLineCount,
    snippetStartPos,
  );
  const scopes = collectScopes(sourceFile, checker, preludeStatementCount, preludeLineCount, snippetStartPos);
  const astTree = buildAstTree(sourceFile, preludeStatementCount, preludeLineCount);
  const unsupported = collectUnsupported(sourceFile, preludeStatementCount, preludeLineCount);

  const summary = {
    topLevelStatementCount: topLevelStatements.length,
    declarationCount: declarations.length,
    functionCount: functionDetails.length,
    classCount: classDetails.length,
    referenceCount: references.length,
    scopeCount: scopes.length,
    diagnosticCount: diagnostics.length,
    unsupportedCount: unsupported.length,
  };

  const provenance = [
    {
      category: 'static-analysis',
      method: 'TypeScript parser',
      detail: 'Created a SourceFile for the submitted snippet and collected parse diagnostics.',
    },
    {
      category: 'static-analysis',
      method: 'TypeScript checker',
      detail: 'Resolved identifier references with checker.getSymbolAtLocation against a synthetic prelude containing current session bindings.',
    },
    {
      category: 'static-analysis',
      method: 'Binder locals',
      detail: 'Collected visible scope bindings from node.locals on SourceFile/function/block-like nodes.',
    },
  ];

  return {
    summary,
    diagnostics,
    topLevelStatements,
    declarations,
    functions: functionDetails,
    classes: classDetails,
    references,
    groupedReferences,
    scopes,
    astTree,
    unsupported,
    prelude: {
      lineCount: prelude.lineCount,
      statementCount: prelude.statementCount,
      text: prelude.text,
    },
    provenance,
  };
}

module.exports = {
  analyzeSource,
  collectBoundNames,
  syntaxKindName,
  isValidIdentifier,
  createPrelude,
};
