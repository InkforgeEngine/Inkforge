import { test, expect } from 'bun:test';
import { Modes, History, grants } from '../src/engine/access';
test('denies authoring by default and checks individual operations', () => {
  const a = new Modes();
  expect(a.mode).toBe('runtime');
  expect(() => a.change('editor')).toThrow();
  const b = new Modes(['editor.access']);
  b.change('editor');
  expect(() => b.edit('editor.save')).toThrow();
  expect(() => new History(b).commit({ grant: 'editor.terrain', apply() {}, revert() {} })).toThrow();
});
test('playtest must return through editor, locks all editing', () => {
  const a = new Modes(grants);
  expect(() => a.change('playtest')).toThrow();
  a.change('editor');
  a.change('playtest');
  expect(() => a.edit('editor.entities')).toThrow();
  expect(() => a.change('runtime')).toThrow();
  a.change('editor');
  a.change('runtime');
});
