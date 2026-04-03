const util = require('util');

function previewValue(value, maxLen = 120) {
  try {
    let text = util.inspect(value, {
      depth: 1,
      breakLength: 60,
      maxArrayLength: 10,
      maxStringLength: 120,
      compact: true,
    });
    text = text.replace(/\s+/g, ' ').trim();
    if (text.length > maxLen) {
      text = `${text.slice(0, maxLen - 1)}…`;
    }
    return text;
  } catch (error) {
    return `[inspect failed: ${error.message}]`;
  }
}

function valueType(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Map) return 'map';
  if (value instanceof Set) return 'set';
  if (value instanceof Date) return 'date';
  if (value instanceof RegExp) return 'regexp';
  if (typeof value === 'function') return 'function';
  return typeof value;
}

function constructorName(value) {
  if (value == null) {
    return null;
  }
  try {
    return value.constructor?.name || null;
  } catch {
    return null;
  }
}

function describeFunction(value) {
  const ctor = constructorName(value);
  return {
    name: value.name || null,
    length: value.length,
    async: ctor === 'AsyncFunction' || ctor === 'AsyncGeneratorFunction',
    generator: ctor === 'GeneratorFunction' || ctor === 'AsyncGeneratorFunction',
    constructorName: ctor,
  };
}

function describeDescriptor(name, descriptor) {
  const base = {
    name,
    enumerable: !!descriptor.enumerable,
    configurable: !!descriptor.configurable,
    writable: Object.prototype.hasOwnProperty.call(descriptor, 'writable') ? !!descriptor.writable : null,
    hasGetter: typeof descriptor.get === 'function',
    hasSetter: typeof descriptor.set === 'function',
  };

  if (Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
    return {
      ...base,
      valueType: valueType(descriptor.value),
      valuePreview: previewValue(descriptor.value, 80),
    };
  }

  return base;
}

function prototypeChain(value, maxDepth = 8) {
  const chain = [];
  let current;
  try {
    current = Object.getPrototypeOf(value);
  } catch {
    return chain;
  }
  let depth = 0;
  while (current && depth < maxDepth) {
    const ctorName = current.constructor?.name || null;
    const ownNames = Object.getOwnPropertyNames(current).slice(0, 12);
    chain.push({
      constructorName: ctorName,
      ownNames,
      preview: previewValue(current, 100),
    });
    current = Object.getPrototypeOf(current);
    depth += 1;
  }
  return chain;
}

function safeArrayFromIterator(iterator, limit = 8) {
  const out = [];
  try {
    for (const item of iterator) {
      out.push(item);
      if (out.length >= limit) break;
    }
  } catch {
    return out;
  }
  return out;
}

function inspectValueDetailed(value) {
  const type = valueType(value);
  const detail = {
    type,
    constructorName: constructorName(value),
    preview: previewValue(value, 240),
    primitive: type !== 'object' && type !== 'array' && type !== 'function' && type !== 'map' && type !== 'set' ? value : undefined,
    functionInfo: typeof value === 'function' ? describeFunction(value) : null,
    arrayInfo: Array.isArray(value)
      ? { length: value.length, sample: value.slice(0, 8).map((entry) => ({ type: valueType(entry), preview: previewValue(entry, 80) })) }
      : null,
    mapInfo: value instanceof Map
      ? { size: value.size, entries: safeArrayFromIterator(value.entries(), 8).map(([k, v]) => ({ keyPreview: previewValue(k, 40), valuePreview: previewValue(v, 60) })) }
      : null,
    setInfo: value instanceof Set
      ? { size: value.size, entries: safeArrayFromIterator(value.values(), 8).map((entry) => ({ preview: previewValue(entry, 60) })) }
      : null,
    ownPropertyNames: [],
    ownPropertySymbols: [],
    ownDescriptors: [],
    prototypeChain: [],
  };

  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    try {
      detail.ownPropertyNames = Object.getOwnPropertyNames(value);
    } catch {}
    try {
      detail.ownPropertySymbols = Object.getOwnPropertySymbols(value).map((sym) => sym.toString());
    } catch {}
    try {
      const descriptors = Object.getOwnPropertyDescriptors(value);
      detail.ownDescriptors = Object.entries(descriptors)
        .slice(0, 20)
        .map(([name, descriptor]) => describeDescriptor(name, descriptor));
    } catch {}
    detail.prototypeChain = prototypeChain(value);
  }

  return detail;
}

module.exports = {
  previewValue,
  valueType,
  inspectValueDetailed,
};
