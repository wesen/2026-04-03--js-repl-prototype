const vm = require('node:vm');
const { analyzeSource, isValidIdentifier } = require('./ts-analyzer.cjs');
const { buildExecutableSource } = require('./transform.cjs');
const { previewValue, valueType, inspectValueDetailed } = require('./runtime-inspect.cjs');

const INTERNAL_GLOBALS = new Set([
  '__replScope',
  '__replBindingMeta',
  '__replHelpers',
  '__replCurrentCell',
  '__replConsoleBuffer',
  '__replSessionId',
]);

function nowISO() {
  return new Date().toISOString();
}

function clonePlain(value) {
  return JSON.parse(JSON.stringify(value));
}

function sanitizeError(error) {
  if (!error) {
    return null;
  }
  return {
    name: error.name || 'Error',
    message: error.message || String(error),
    stack: typeof error.stack === 'string' ? error.stack : String(error),
  };
}

function createConsoleWrapper(session) {
  const levels = ['log', 'info', 'warn', 'error', 'debug'];
  const consoleLike = {};
  for (const level of levels) {
    consoleLike[level] = (...args) => {
      session.consoleBuffer.push({
        level,
        text: args.map((arg) => previewValue(arg, 120)).join(' '),
        args: args.map((arg) => ({
          type: valueType(arg),
          preview: previewValue(arg, 120),
        })),
      });
    };
  }
  consoleLike.dir = (value) => {
    session.consoleBuffer.push({
      level: 'dir',
      text: previewValue(value, 160),
      args: [{ type: valueType(value), preview: previewValue(value, 160) }],
    });
  };
  return consoleLike;
}

class ReplSession {
  constructor(id) {
    this.id = id;
    this.createdAt = nowISO();
    this.updatedAt = this.createdAt;
    this.cellCounter = 0;
    this.history = [];
    this.scope = Object.create(null);
    this.bindingMeta = Object.create(null);
    this.runtimeGlobalMeta = Object.create(null);
    this.consoleBuffer = [];

    this.context = vm.createContext({});
    this.context.__replSessionId = this.id;
    this.context.__replScope = this.scope;
    this.context.__replBindingMeta = this.bindingMeta;
    this.context.__replCurrentCell = 0;
    this.context.console = createConsoleWrapper(this);

    const session = this;
    const scopeProxy = new Proxy(this.scope, {
      has(target, prop) {
        if (typeof prop !== 'string') {
          return Reflect.has(target, prop);
        }
        return Object.prototype.hasOwnProperty.call(target, prop);
      },
      get(target, prop, receiver) {
        if (prop === Symbol.unscopables) {
          return undefined;
        }
        return Reflect.get(target, prop, receiver);
      },
      set(target, prop, value, receiver) {
        const result = Reflect.set(target, prop, value, receiver);
        if (typeof prop === 'string' && isValidIdentifier(prop)) {
          session.recordAssignment(prop, value, 'assignment-via-with');
        }
        return result;
      },
      deleteProperty(target, prop) {
        const result = Reflect.deleteProperty(target, prop);
        if (typeof prop === 'string' && session.bindingMeta[prop]) {
          session.bindingMeta[prop].deletedAtCell = session.cellCounter;
        }
        return result;
      },
    });

    this.context.__replHelpers = {
      scopeProxy,
      declareValue: (name, kind, cellId, info, value) => {
        session.recordDeclaration(name, kind, cellId, info, value);
        return value;
      },
    };

    this.baselineGlobals = new Set(Object.getOwnPropertyNames(this.context));
  }

  recordDeclaration(name, kind, cellId, info, value) {
    this.scope[name] = value;
    const existing = this.bindingMeta[name];
    const definition = {
      cellId,
      at: nowISO(),
      kind,
      info,
      preview: previewValue(value, 160),
      type: valueType(value),
      source: 'rewrite-helper',
    };
    if (!existing) {
      this.bindingMeta[name] = {
        name,
        origin: 'session-scope',
        firstDefinedCell: cellId,
        firstDefinedAt: nowISO(),
        kind,
        lastDefinedCell: cellId,
        lastDefinedAt: nowISO(),
        writeCount: 0,
        declarations: [definition],
      };
      return;
    }
    existing.kind = kind || existing.kind;
    existing.lastDefinedCell = cellId;
    existing.lastDefinedAt = nowISO();
    existing.declarations.push(definition);
  }

  recordAssignment(name, value, source) {
    const meta = this.bindingMeta[name] || (this.bindingMeta[name] = {
      name,
      origin: 'session-scope',
      firstDefinedCell: this.cellCounter,
      firstDefinedAt: nowISO(),
      kind: 'assignment',
      lastDefinedCell: this.cellCounter,
      lastDefinedAt: nowISO(),
      writeCount: 0,
      declarations: [],
    });
    meta.writeCount += 1;
    meta.lastDefinedCell = this.cellCounter;
    meta.lastDefinedAt = nowISO();
    meta.lastWrite = {
      at: nowISO(),
      source,
      preview: previewValue(value, 160),
      type: valueType(value),
    };
  }

  visibleBindingNames() {
    return [...new Set([...Object.keys(this.scope), ...this.runtimeGlobalNames()])].sort();
  }

  runtimeGlobalNames() {
    return Object.getOwnPropertyNames(this.context)
      .filter((name) => !this.baselineGlobals.has(name))
      .filter((name) => !INTERNAL_GLOBALS.has(name))
      .filter((name) => isValidIdentifier(name))
      .sort();
  }

  getBindingValue(name) {
    if (Object.prototype.hasOwnProperty.call(this.scope, name)) {
      return this.scope[name];
    }
    if (name in this.context) {
      return this.context[name];
    }
    return undefined;
  }

  currentBindings() {
    const names = this.visibleBindingNames();
    return names.map((name) => {
      const fromScope = Object.prototype.hasOwnProperty.call(this.scope, name);
      const meta = fromScope ? this.bindingMeta[name] : this.runtimeGlobalMeta[name];
      const value = this.getBindingValue(name);
      return {
        name,
        origin: fromScope ? 'session-scope' : 'runtime-global',
        declaredKind: meta?.kind || (fromScope ? 'unknown' : 'runtime-global'),
        currentType: valueType(value),
        preview: previewValue(value, 120),
        constructorName: value?.constructor?.name || null,
        firstDefinedCell: meta?.firstDefinedCell ?? null,
        lastDefinedCell: meta?.lastDefinedCell ?? null,
        writeCount: meta?.writeCount ?? 0,
        obtainedBy: fromScope ? ['rewrite-helper', 'runtime snapshot'] : ['runtime global diff'],
      };
    });
  }

  bindingDetails(name) {
    const fromScope = Object.prototype.hasOwnProperty.call(this.scope, name);
    const fromRuntime = name in this.context && !fromScope;
    if (!fromScope && !fromRuntime) {
      return null;
    }
    const meta = fromScope ? this.bindingMeta[name] : this.runtimeGlobalMeta[name];
    const value = this.getBindingValue(name);
    return {
      name,
      origin: fromScope ? 'session-scope' : 'runtime-global',
      meta: meta ? clonePlain(meta) : null,
      value: inspectValueDetailed(value),
      provenance: [
        {
          category: 'runtime',
          method: fromScope ? 'session scope lookup' : 'context global lookup',
          detail: fromScope
            ? 'Read the current value from the persistent session scope object.'
            : 'Read the current value from the vm context global object.',
        },
        {
          category: 'runtime',
          method: 'Object.getOwnPropertyDescriptors',
          detail: 'Collected own property descriptor metadata without invoking getters.',
        },
        {
          category: 'runtime',
          method: 'Object.getPrototypeOf loop',
          detail: 'Walked the prototype chain to expose inherited surface area.',
        },
      ],
    };
  }

  syncRuntimeGlobalMeta(beforeNames = new Set()) {
    const currentNames = new Set(this.runtimeGlobalNames());
    const added = [];
    const removed = [];

    for (const name of currentNames) {
      if (!beforeNames.has(name)) {
        added.push(name);
      }
      const value = this.context[name];
      const existing = this.runtimeGlobalMeta[name];
      if (!existing) {
        this.runtimeGlobalMeta[name] = {
          name,
          origin: 'runtime-global',
          firstDefinedCell: this.cellCounter,
          firstDefinedAt: nowISO(),
          lastDefinedCell: this.cellCounter,
          lastDefinedAt: nowISO(),
          kind: 'runtime-global',
          writeCount: 0,
        };
      } else {
        existing.lastDefinedCell = this.cellCounter;
        existing.lastDefinedAt = nowISO();
      }
      this.runtimeGlobalMeta[name].lastPreview = previewValue(value, 120);
      this.runtimeGlobalMeta[name].lastType = valueType(value);
    }

    for (const name of beforeNames) {
      if (!currentNames.has(name)) {
        removed.push(name);
      }
    }

    return { added, removed, current: [...currentNames].sort() };
  }

  snapshotSummary() {
    return {
      sessionId: this.id,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      cellCount: this.history.length,
      bindingCount: this.currentBindings().length,
      scopeBindingCount: Object.keys(this.scope).length,
      runtimeGlobalCount: this.runtimeGlobalNames().length,
    };
  }

  snapshot() {
    return {
      summary: this.snapshotSummary(),
      bindings: this.currentBindings(),
      history: this.history.map((entry) => ({
        cellId: entry.cellId,
        createdAt: entry.createdAt,
        success: entry.execution.status === 'ok',
        sourcePreview: entry.source.replace(/\s+/g, ' ').trim().slice(0, 120),
        resultPreview: entry.execution.result?.preview || null,
        error: entry.execution.error?.message || null,
        declarationCount: entry.static.summary.declarationCount,
        referenceCount: entry.static.summary.referenceCount,
      })),
      latestCellId: this.history.length ? this.history[this.history.length - 1].cellId : null,
    };
  }

  cellReport(cellId) {
    return this.history.find((entry) => entry.cellId === Number(cellId)) || null;
  }

  reset() {
    const fresh = new ReplSession(this.id);
    this.createdAt = fresh.createdAt;
    this.updatedAt = fresh.updatedAt;
    this.cellCounter = fresh.cellCounter;
    this.history = fresh.history;
    this.scope = fresh.scope;
    this.bindingMeta = fresh.bindingMeta;
    this.runtimeGlobalMeta = fresh.runtimeGlobalMeta;
    this.consoleBuffer = fresh.consoleBuffer;
    this.context = fresh.context;
    this.baselineGlobals = fresh.baselineGlobals;
  }

  async evaluate(source) {
    this.updatedAt = nowISO();
    this.cellCounter += 1;
    const cellId = this.cellCounter;
    this.context.__replCurrentCell = cellId;
    this.consoleBuffer.length = 0;

    const beforeBindingMap = new Map(this.currentBindings().map((binding) => [binding.name, binding]));
    const beforeRuntimeGlobals = new Set(this.runtimeGlobalNames());

    const staticReport = analyzeSource(source, this.visibleBindingNames(), cellId);
    const transformReport = buildExecutableSource(source, cellId);

    const execution = {
      status: 'skipped',
      durationMs: 0,
      console: [],
      result: null,
      error: null,
    };

    const started = process.hrtime.bigint();
    if (!staticReport.diagnostics.length && !staticReport.unsupported.length && !transformReport.parseDiagnostics.length && !transformReport.unsupported.length) {
      try {
        const outcome = vm.runInContext(transformReport.executableSource, this.context, {
          filename: `cell-${cellId}.vm.js`,
          displayErrors: true,
        });
        const value = await outcome;
        execution.status = 'ok';
        execution.result = {
          type: valueType(value),
          preview: previewValue(value, 200),
        };
      } catch (error) {
        execution.status = 'error';
        execution.error = sanitizeError(error);
      }
    } else {
      execution.status = 'blocked';
      execution.error = {
        name: 'StaticAnalysisError',
        message: 'Execution blocked because the snippet has parse diagnostics or unsupported module syntax.',
        stack: '',
      };
    }
    execution.durationMs = Number(process.hrtime.bigint() - started) / 1e6;
    execution.console = this.consoleBuffer.splice(0, this.consoleBuffer.length);

    const runtimeGlobals = this.syncRuntimeGlobalMeta(beforeRuntimeGlobals);
    const afterBindings = this.currentBindings();
    const afterBindingMap = new Map(afterBindings.map((binding) => [binding.name, binding]));

    const addedBindings = [];
    const changedBindings = [];
    for (const [name, binding] of afterBindingMap.entries()) {
      if (!beforeBindingMap.has(name)) {
        addedBindings.push(binding);
        continue;
      }
      const before = beforeBindingMap.get(name);
      if (before.preview !== binding.preview || before.currentType !== binding.currentType || before.lastDefinedCell !== binding.lastDefinedCell) {
        changedBindings.push({ before, after: binding });
      }
    }

    const report = {
      cellId,
      createdAt: nowISO(),
      source,
      static: staticReport,
      transform: transformReport,
      execution,
      runtimeDiff: {
        addedBindings,
        changedBindings,
        runtimeGlobals,
      },
      sessionAfter: null,
      provenance: [
        ...staticReport.provenance,
        ...transformReport.provenance,
        {
          category: 'runtime',
          method: 'vm.runInContext',
          detail: 'Executed the transformed cell inside a persistent vm context.',
        },
        {
          category: 'runtime',
          method: 'binding snapshot diff',
          detail: 'Compared binding summaries before and after execution to surface new and changed session state.',
        },
      ],
    };

    this.history.push(report);
    this.updatedAt = nowISO();
    report.sessionAfter = this.snapshotSummary();
    return report;
  }
}

class SessionManager {
  constructor() {
    this.sessions = new Map();
    this.nextID = 1;
  }

  createSession() {
    const id = `session-${this.nextID++}`;
    const session = new ReplSession(id);
    this.sessions.set(id, session);
    return session;
  }

  getSession(id) {
    return this.sessions.get(id) || null;
  }

  resetSession(id) {
    const session = this.getSession(id);
    if (!session) {
      return null;
    }
    session.reset();
    return session;
  }
}

module.exports = {
  ReplSession,
  SessionManager,
};
