const state = {
  sessionId: null,
  snapshot: null,
  selectedCellId: null,
  currentReport: null,
  selectedBinding: null,
  bindingDetail: null,
};

const $ = (selector) => document.querySelector(selector);

const els = {
  sessionId: $('#session-id'),
  sourceInput: $('#source-input'),
  runBtn: $('#run-btn'),
  resetBtn: $('#reset-btn'),
  refreshBtn: $('#refresh-btn'),
  executionStatus: $('#execution-status'),
  latestResult: $('#latest-result'),
  historyCount: $('#history-count'),
  historyList: $('#history-list'),
  sessionSummary: $('#session-summary'),
  bindingsTable: $('#bindings-table'),
  cellSummary: $('#cell-summary'),
  diagnosticsBlock: $('#diagnostics-block'),
  declarationsBlock: $('#declarations-block'),
  referencesBlock: $('#references-block'),
  runtimeDiffBlock: $('#runtime-diff-block'),
  provenanceBlock: $('#provenance-block'),
  astView: $('#ast-view'),
  scopeView: $('#scope-view'),
  transformSummary: $('#transform-summary'),
  transformView: $('#transform-view'),
  bindingName: $('#binding-name'),
  bindingDetail: $('#binding-detail'),
  tabs: [...document.querySelectorAll('.tab')],
  tabPanels: [...document.querySelectorAll('.tab-panel')],
};

const DEFAULT_SOURCE = `const counter = 1;
function inc(step = 1) {
  return counter + step;
}

class Greeter {
  constructor(name) {
    this.name = name;
  }
  greet() {
    return \`hello \${this.name}\`;
  }
}

({ next: inc(2), message: new Greeter("prototype").greet() })`;

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    ...options,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || `HTTP ${response.status}`);
  }
  return payload;
}

function metricGrid(items) {
  return `<div class="summary-grid">${items
    .map((item) => `<div class="metric"><div class="label">${escapeHtml(item.label)}</div><div class="value">${escapeHtml(item.value)}</div></div>`)
    .join('')}</div>`;
}

function statusClass(status) {
  if (status === 'ok') return 'ok';
  if (status === 'error') return 'error';
  if (status === 'blocked') return 'blocked';
  return 'neutral';
}

function renderTable(columns, rows, { rowClick = null } = {}) {
  if (!rows || !rows.length) {
    return '<div class="note">No rows.</div>';
  }
  const head = `<tr>${columns.map((col) => `<th>${escapeHtml(col.label)}</th>`).join('')}</tr>`;
  const body = rows.map((row, index) => {
    const cells = columns.map((col) => {
      const raw = typeof col.value === 'function' ? col.value(row) : row[col.value];
      const text = raw == null ? '—' : raw;
      if (col.kind === 'button') {
        return `<td><button class="row-link" data-action="${escapeHtml(col.action)}" data-index="${index}">${escapeHtml(text)}</button></td>`;
      }
      return `<td>${escapeHtml(text)}</td>`;
    }).join('');
    return `<tr>${cells}</tr>`;
  }).join('');
  const html = `<div class="table-wrap"><table class="table"><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
  if (!rowClick) {
    return html;
  }
  return { html, rows };
}

function setLatestResult(report) {
  if (!report) {
    els.executionStatus.className = 'status neutral';
    els.executionStatus.textContent = 'idle';
    els.latestResult.textContent = 'No cell executed yet.';
    return;
  }
  els.executionStatus.className = `status ${statusClass(report.execution.status)}`;
  els.executionStatus.textContent = report.execution.status;
  const parts = [];
  if (report.execution.result) {
    parts.push(`result: ${report.execution.result.preview}`);
  }
  if (report.execution.error?.message) {
    parts.push(`error: ${report.execution.error.message}`);
  }
  if (report.execution.console?.length) {
    parts.push(`console: ${report.execution.console.map((entry) => `[${entry.level}] ${entry.text}`).join('\n')}`);
  }
  parts.push(`duration: ${report.execution.durationMs.toFixed(2)} ms`);
  els.latestResult.textContent = parts.join('\n\n');
}

function renderHistory() {
  const history = state.snapshot?.history || [];
  els.historyCount.textContent = `${history.length} cell${history.length === 1 ? '' : 's'}`;
  els.historyList.innerHTML = history.slice().reverse().map((entry) => `
    <div class="history-item ${entry.cellId === state.selectedCellId ? 'active' : ''}" data-cell-id="${entry.cellId}">
      <div class="history-meta">
        <strong>#${entry.cellId}</strong>
        <span class="badge">${escapeHtml(entry.success ? 'ok' : 'error')}</span>
      </div>
      <div class="mono">${escapeHtml(entry.sourcePreview)}</div>
      <div class="muted">${escapeHtml(entry.resultPreview || entry.error || 'no result')}</div>
    </div>
  `).join('');

  els.historyList.querySelectorAll('.history-item').forEach((node) => {
    node.addEventListener('click', async () => {
      const cellId = Number(node.dataset.cellId);
      await loadCell(cellId);
      selectTab('cell');
    });
  });
}

function renderSessionSummary() {
  const summary = state.snapshot?.summary;
  if (!summary) {
    els.sessionSummary.innerHTML = '<div class="note">No session.</div>';
    return;
  }
  els.sessionSummary.innerHTML = metricGrid([
    { label: 'cells', value: summary.cellCount },
    { label: 'bindings', value: summary.bindingCount },
    { label: 'scope bindings', value: summary.scopeBindingCount },
    { label: 'runtime globals', value: summary.runtimeGlobalCount },
  ]);
}

async function loadBinding(name) {
  if (!state.sessionId) return;
  state.selectedBinding = name;
  els.bindingName.textContent = name;
  state.bindingDetail = await api(`/api/sessions/${state.sessionId}/bindings/${encodeURIComponent(name)}`);
  renderBindingDetail();
  selectTab('binding');
}

function renderBindingsTable() {
  const bindings = state.snapshot?.bindings || [];
  const result = renderTable([
    { label: 'name', value: (row) => row.name, kind: 'button', action: 'binding' },
    { label: 'origin', value: 'origin' },
    { label: 'kind', value: 'declaredKind' },
    { label: 'type', value: 'currentType' },
    { label: 'preview', value: 'preview' },
    { label: 'last cell', value: (row) => row.lastDefinedCell ?? '—' },
  ], bindings);
  if (typeof result === 'string') {
    els.bindingsTable.innerHTML = result;
    return;
  }
  els.bindingsTable.innerHTML = result.html;
  els.bindingsTable.querySelectorAll('button.row-link').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const row = bindings[Number(btn.dataset.index)];
      await loadBinding(row.name);
    });
  });
}

function renderDiagnostics(report) {
  const diagnostics = report?.static?.diagnostics || [];
  if (!diagnostics.length) {
    els.diagnosticsBlock.innerHTML = '<div class="note">No parse diagnostics.</div>';
    return;
  }
  els.diagnosticsBlock.innerHTML = `<div class="section-header compact top-gap"><h3>Diagnostics</h3><span class="muted">from sourceFile.parseDiagnostics</span></div>${diagnostics.map((diag) => `
    <div class="diagnostic error">
      <div><strong>${escapeHtml(diag.category)}</strong> ${escapeHtml(diag.message)}</div>
      <div class="muted">line ${diag.span.start.line}, col ${diag.span.start.col}</div>
    </div>
  `).join('')}`;
}

function renderDeclarations(report) {
  const declarations = report?.static?.declarations || [];
  const functions = report?.static?.functions || [];
  const classes = report?.static?.classes || [];

  const declTable = renderTable([
    { label: 'name', value: 'name' },
    { label: 'kind', value: 'kind' },
    { label: 'pattern', value: 'patternText' },
    { label: 'initializer', value: 'initializerText' },
    { label: 'line', value: (row) => row.span.start.line },
  ], declarations);

  const functionTable = renderTable([
    { label: 'function', value: 'name' },
    { label: 'async', value: (row) => row.async ? 'yes' : 'no' },
    { label: 'generator', value: (row) => row.generator ? 'yes' : 'no' },
    { label: 'params', value: (row) => row.params.join(', ') || '—' },
    { label: 'locals', value: (row) => row.locals.map((local) => `${local.name}:${local.declarationKind}`).join(', ') || '—' },
  ], functions);

  const classTable = renderTable([
    { label: 'class', value: 'name' },
    { label: 'extends', value: (row) => row.extendsText || '—' },
    { label: 'methods', value: (row) => row.methods.map((m) => m.name).join(', ') || '—' },
  ], classes);

  els.declarationsBlock.innerHTML = `
    <div class="section-header compact top-gap"><h3>Declarations</h3><span class="muted">AST walk + collectBoundNames</span></div>
    ${typeof declTable === 'string' ? declTable : declTable.html}
    <div class="section-header compact top-gap"><h3>Functions</h3><span class="muted">FunctionDeclaration + node.locals</span></div>
    ${typeof functionTable === 'string' ? functionTable : functionTable.html}
    <div class="section-header compact top-gap"><h3>Classes</h3><span class="muted">ClassDeclaration member extraction</span></div>
    ${typeof classTable === 'string' ? classTable : classTable.html}
  `;
}

function renderReferences(report) {
  const grouped = report?.static?.groupedReferences || [];
  const table = renderTable([
    { label: 'symbol', value: (row) => row.symbol.name },
    { label: 'origin', value: (row) => row.symbol.origin },
    { label: 'decl kind', value: (row) => row.symbol.declarationKind },
    { label: 'uses', value: 'useCount' },
    { label: 'accesses', value: (row) => row.uses.map((use) => use.access).join(', ') },
  ], grouped);
  els.referencesBlock.innerHTML = `
    <div class="section-header compact top-gap"><h3>References</h3><span class="muted">checker.getSymbolAtLocation</span></div>
    ${typeof table === 'string' ? table : table.html}
  `;
}

function renderRuntimeDiff(report) {
  const diff = report?.runtimeDiff;
  if (!diff) {
    els.runtimeDiffBlock.innerHTML = '<div class="note">No runtime diff.</div>';
    return;
  }
  const changedRows = diff.changedBindings.map((entry) => ({
    name: entry.after.name,
    before: entry.before.preview,
    after: entry.after.preview,
    type: `${entry.before.currentType} → ${entry.after.currentType}`,
  }));
  const addedRows = diff.addedBindings.map((entry) => ({
    name: entry.name,
    origin: entry.origin,
    type: entry.currentType,
    preview: entry.preview,
  }));
  const changedTable = renderTable([
    { label: 'name', value: 'name' },
    { label: 'before', value: 'before' },
    { label: 'after', value: 'after' },
    { label: 'type', value: 'type' },
  ], changedRows);
  const addedTable = renderTable([
    { label: 'name', value: 'name' },
    { label: 'origin', value: 'origin' },
    { label: 'type', value: 'type' },
    { label: 'preview', value: 'preview' },
  ], addedRows);
  const globals = diff.runtimeGlobals;

  els.runtimeDiffBlock.innerHTML = `
    <div class="section-header compact top-gap"><h3>Runtime diff</h3><span class="muted">binding snapshot before/after execution</span></div>
    <div class="note">runtime globals added: ${escapeHtml(globals.added.join(', ') || 'none')}<br>runtime globals removed: ${escapeHtml(globals.removed.join(', ') || 'none')}</div>
    <div class="section-header compact top-gap"><h3>New bindings</h3><span class="muted">after execution</span></div>
    ${typeof addedTable === 'string' ? addedTable : addedTable.html}
    <div class="section-header compact top-gap"><h3>Changed bindings</h3><span class="muted">before → after</span></div>
    ${typeof changedTable === 'string' ? changedTable : changedTable.html}
  `;
}

function renderProvenance(report) {
  const items = report?.provenance || [];
  els.provenanceBlock.innerHTML = `
    <div class="section-header compact top-gap"><h3>Provenance</h3><span class="muted">how the prototype obtained each view</span></div>
    <div class="provenance-list">
      ${items.map((item) => `
        <div class="provenance-item">
          <div><span class="badge">${escapeHtml(item.category)}</span> <strong>${escapeHtml(item.method)}</strong></div>
          <div class="muted">${escapeHtml(item.detail)}</div>
        </div>
      `).join('')}
    </div>
  `;
}

function renderCellSummary(report) {
  if (!report) {
    els.cellSummary.innerHTML = '<div class="note">Run a cell or select one from history.</div>';
    return;
  }
  els.cellSummary.innerHTML = metricGrid([
    { label: 'cell', value: report.cellId },
    { label: 'status', value: report.execution.status },
    { label: 'duration (ms)', value: report.execution.durationMs.toFixed(2) },
    { label: 'declarations', value: report.static.summary.declarationCount },
    { label: 'references', value: report.static.summary.referenceCount },
    { label: 'scopes', value: report.static.summary.scopeCount },
    { label: 'diagnostics', value: report.static.summary.diagnosticCount },
    { label: 'unsupported', value: report.static.summary.unsupportedCount },
  ]);

  if (report.execution.console?.length) {
    els.cellSummary.innerHTML += `<div class="note top-gap"><strong>console output</strong><pre class="mono">${escapeHtml(report.execution.console.map((entry) => `[${entry.level}] ${entry.text}`).join('\n'))}</pre></div>`;
  }
  if (report.execution.error?.message) {
    els.cellSummary.innerHTML += `<div class="diagnostic error top-gap"><strong>${escapeHtml(report.execution.error.name)}</strong> ${escapeHtml(report.execution.error.message)}</div>`;
  }
}

function formatAstTree(node, prefix = '', isLast = true, lines = []) {
  if (!node) return lines;
  const connector = prefix ? (isLast ? '└─ ' : '├─ ') : '';
  lines.push(`${prefix}${connector}${node.kind} [${node.span.start.line}:${node.span.start.col}-${node.span.end.line}:${node.span.end.col}] ${node.text}`);
  const nextPrefix = prefix + (prefix ? (isLast ? '   ' : '│  ') : '');
  node.children.forEach((child, index) => {
    formatAstTree(child, nextPrefix, index === node.children.length - 1, lines);
  });
  return lines;
}

function renderAst(report) {
  if (!report?.static?.astTree) {
    els.astView.textContent = 'No AST available.';
    return;
  }
  els.astView.textContent = formatAstTree(report.static.astTree).join('\n');
}

function renderScopes(report) {
  const scopes = report?.static?.scopes || [];
  if (!scopes.length) {
    els.scopeView.innerHTML = '<div class="note">No scope data.</div>';
    return;
  }
  els.scopeView.innerHTML = `<div class="scope-list">${scopes.map((scope) => `
    <div class="scope-card">
      <div><strong>${escapeHtml(scope.kind)}</strong> <span class="badge">${escapeHtml(scope.nodeKind)}</span></div>
      <div class="muted">lines ${scope.span.start.line}–${scope.span.end.line}</div>
      <div class="top-gap">${scope.locals.length ? `
        <div class="table-wrap"><table class="table"><thead><tr><th>name</th><th>decl kind</th><th>origin</th><th>declared at</th></tr></thead><tbody>
          ${scope.locals.map((local) => `<tr><td>${escapeHtml(local.name)}</td><td>${escapeHtml(local.declarationKind)}</td><td>${escapeHtml(local.origin)}</td><td>${local.declaredAt ? `${local.declaredAt.start.line}:${local.declaredAt.start.col}` : '—'}</td></tr>`).join('')}
        </tbody></table></div>
      ` : '<div class="muted">No locals recorded.</div>'}</div>
    </div>
  `).join('')}</div>`;
}

function renderTransform(report) {
  if (!report) {
    els.transformSummary.innerHTML = '<div class="note">No transform available.</div>';
    els.transformView.textContent = '';
    return;
  }
  const rewrites = report.transform.rewrites || [];
  const rewriteTable = renderTable([
    { label: 'name', value: 'name' },
    { label: 'kind', value: 'originalKind' },
    { label: 'strategy', value: 'strategy' },
    { label: 'source', value: 'sourceSnippet' },
  ], rewrites);
  els.transformSummary.innerHTML = `
    ${metricGrid([
      { label: 'rewrites', value: rewrites.length },
      { label: 'transform diagnostics', value: report.transform.parseDiagnostics.length },
      { label: 'unsupported', value: report.transform.unsupported.length },
    ])}
    <div class="section-header compact top-gap"><h3>Rewrite log</h3><span class="muted">top-level declaration transformer</span></div>
    ${typeof rewriteTable === 'string' ? rewriteTable : rewriteTable.html}
  `;
  els.transformView.textContent = report.transform.executableSource || '';
}

function renderBindingDetail() {
  const detail = state.bindingDetail;
  if (!detail) {
    els.bindingDetail.innerHTML = '<div class="note">Select a binding from the Session tab.</div>';
    return;
  }
  const descriptors = detail.value.ownDescriptors || [];
  const protoChain = detail.value.prototypeChain || [];
  const descriptorTable = renderTable([
    { label: 'name', value: 'name' },
    { label: 'kind', value: (row) => row.valueType || (row.hasGetter || row.hasSetter ? 'accessor' : '—') },
    { label: 'preview', value: (row) => row.valuePreview || '—' },
    { label: 'flags', value: (row) => [row.enumerable ? 'enum' : null, row.configurable ? 'conf' : null, row.writable ? 'write' : null, row.hasGetter ? 'get' : null, row.hasSetter ? 'set' : null].filter(Boolean).join(', ') || '—' },
  ], descriptors);
  els.bindingDetail.innerHTML = `
    <div class="binding-card">
      <div class="key-value">
        <div>origin</div><div>${escapeHtml(detail.origin)}</div>
        <div>kind</div><div>${escapeHtml(detail.meta?.kind || '—')}</div>
        <div>current type</div><div>${escapeHtml(detail.value.type)}</div>
        <div>constructor</div><div>${escapeHtml(detail.value.constructorName || '—')}</div>
        <div>preview</div><div class="mono">${escapeHtml(detail.value.preview)}</div>
      </div>
    </div>
    <div class="section-header compact top-gap"><h3>Own descriptors</h3><span class="muted">Object.getOwnPropertyDescriptors</span></div>
    ${typeof descriptorTable === 'string' ? descriptorTable : descriptorTable.html}
    <div class="section-header compact top-gap"><h3>Prototype chain</h3><span class="muted">Object.getPrototypeOf loop</span></div>
    <div class="provenance-list">
      ${protoChain.map((level) => `<div class="provenance-item"><strong>${escapeHtml(level.constructorName || '<anonymous>')}</strong><div class="muted">${escapeHtml(level.ownNames.join(', ') || 'no own names')}</div></div>`).join('') || '<div class="note">No prototype chain.</div>'}
    </div>
    <div class="section-header compact top-gap"><h3>Provenance</h3><span class="muted">runtime lookup path</span></div>
    <div class="provenance-list">
      ${detail.provenance.map((item) => `<div class="provenance-item"><div><span class="badge">${escapeHtml(item.category)}</span> <strong>${escapeHtml(item.method)}</strong></div><div class="muted">${escapeHtml(item.detail)}</div></div>`).join('')}
    </div>
  `;
}

function renderCurrentReport() {
  const report = state.currentReport;
  renderCellSummary(report);
  renderDiagnostics(report);
  renderDeclarations(report);
  renderReferences(report);
  renderRuntimeDiff(report);
  renderProvenance(report);
  renderAst(report);
  renderScopes(report);
  renderTransform(report);
  setLatestResult(report);
}

function selectTab(name) {
  els.tabs.forEach((tab) => tab.classList.toggle('active', tab.dataset.tab === name));
  els.tabPanels.forEach((panel) => panel.classList.toggle('active', panel.id === `tab-${name}`));
}

async function loadSnapshot() {
  if (!state.sessionId) return;
  state.snapshot = await api(`/api/sessions/${state.sessionId}`);
  els.sessionId.textContent = state.snapshot.summary.sessionId;
  renderSessionSummary();
  renderBindingsTable();
  renderHistory();
  if (state.snapshot.latestCellId && !state.currentReport) {
    await loadCell(state.snapshot.latestCellId);
  }
}

async function loadCell(cellId) {
  if (!state.sessionId) return;
  state.currentReport = await api(`/api/sessions/${state.sessionId}/cells/${cellId}`);
  state.selectedCellId = cellId;
  renderHistory();
  renderCurrentReport();
}

async function runCell() {
  const source = els.sourceInput.value;
  if (!source.trim()) return;
  const report = await api(`/api/sessions/${state.sessionId}/eval`, {
    method: 'POST',
    body: JSON.stringify({ source }),
  });
  state.currentReport = report;
  state.selectedCellId = report.cellId;
  state.snapshot = await api(`/api/sessions/${state.sessionId}`);
  renderSessionSummary();
  renderBindingsTable();
  renderHistory();
  renderCurrentReport();
  if ((report.runtimeDiff.addedBindings || []).length) {
    const first = report.runtimeDiff.addedBindings[0];
    await loadBinding(first.name);
  }
}

async function createSession() {
  state.snapshot = await api('/api/sessions', { method: 'POST' });
  state.sessionId = state.snapshot.summary.sessionId;
  els.sessionId.textContent = state.sessionId;
  renderSessionSummary();
  renderBindingsTable();
  renderHistory();
}

async function resetSession() {
  if (!state.sessionId) return;
  state.snapshot = await api(`/api/sessions/${state.sessionId}/reset`, { method: 'POST' });
  state.currentReport = null;
  state.selectedCellId = null;
  state.bindingDetail = null;
  state.selectedBinding = null;
  renderSessionSummary();
  renderBindingsTable();
  renderHistory();
  renderCurrentReport();
  renderBindingDetail();
}

function wireEvents() {
  els.runBtn.addEventListener('click', () => runCell().catch(showError));
  els.refreshBtn.addEventListener('click', () => loadSnapshot().catch(showError));
  els.resetBtn.addEventListener('click', () => resetSession().catch(showError));
  els.tabs.forEach((tab) => tab.addEventListener('click', () => selectTab(tab.dataset.tab)));
  els.sourceInput.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      runCell().catch(showError);
    }
  });
}

function showError(error) {
  console.error(error);
  els.executionStatus.className = 'status error';
  els.executionStatus.textContent = 'error';
  els.latestResult.textContent = error.message || String(error);
}

async function init() {
  els.sourceInput.value = DEFAULT_SOURCE;
  wireEvents();
  renderCurrentReport();
  renderBindingDetail();
  await createSession();
}

init().catch(showError);
