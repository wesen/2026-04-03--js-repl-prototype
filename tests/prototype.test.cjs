const test = require('node:test');
const assert = require('node:assert/strict');
const { ReplSession } = require('../lib/session.cjs');

test('redeclaring top-level const updates persistent session binding', async () => {
  const session = new ReplSession('test-1');

  let report = await session.evaluate('const x = 1; x');
  assert.equal(report.execution.status, 'ok');
  assert.equal(report.execution.result.preview, '1');

  report = await session.evaluate('const x = 2; x');
  assert.equal(report.execution.status, 'ok');
  assert.equal(report.execution.result.preview, '2');

  const binding = session.currentBindings().find((entry) => entry.name === 'x');
  assert.ok(binding);
  assert.equal(binding.preview, '2');
  assert.equal(binding.lastDefinedCell, 2);
});

test('function declarations close over the persistent session scope', async () => {
  const session = new ReplSession('test-2');

  await session.evaluate('const x = 1; function foo(step){ return x + step }');
  await session.evaluate('const x = 5;');
  const report = await session.evaluate('foo(3)');

  assert.equal(report.execution.status, 'ok');
  assert.equal(report.execution.result.preview, '8');
});

test('destructuring declarations and runtime global leaks are both introspected', async () => {
  const session = new ReplSession('test-3');

  let report = await session.evaluate('const {a, b: c = 3, ...rest} = {a: 1, x: 9}; [a, c, rest.x]');
  assert.equal(report.execution.status, 'ok');
  assert.equal(report.execution.result.preview, '[ 1, 3, 9 ]');

  report = await session.evaluate('leak = a + c; leak');
  assert.equal(report.execution.status, 'ok');
  assert.equal(report.execution.result.preview, '4');

  const bindings = session.currentBindings();
  assert.ok(bindings.find((entry) => entry.name === 'a'));
  assert.ok(bindings.find((entry) => entry.name === 'c'));
  const leak = bindings.find((entry) => entry.name === 'leak');
  assert.ok(leak);
  assert.equal(leak.origin, 'runtime-global');
});
