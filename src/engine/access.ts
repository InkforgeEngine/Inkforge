export const grants = [
  'editor.access',
  'editor.terrain',
  'editor.entities',
  'editor.scripts',
  'editor.save',
  'developer.console',
  'developer.debug',
  'developer.ai.inspect',
  'developer.inspect',
  'developer.execute',
] as const;
export type Grant = (typeof grants)[number];
export type Mode = 'runtime' | 'editor' | 'playtest';

export class Modes {
  private current: Mode = 'runtime';
  private override?: readonly Grant[];
  get mode() {
    return this.current;
  }
  constructor(private readonly allowed: readonly Grant[] = []) {}
  setOverride(next?: readonly Grant[]) {
    this.override = next;
  }
  can(grant: Grant) {
    return (this.override ?? this.allowed).includes(grant);
  }
  require(grant: Grant) {
    if (!this.can(grant)) throw Error('Requires ' + grant);
  }
  edit(grant: Grant) {
    this.require('editor.access');
    this.require(grant);
    if (this.mode !== 'editor') throw Error('Open the editor first');
  }
  change(next: Mode) {
    this.require('editor.access');
    if (next === this.current || (next !== 'editor' && this.current !== 'editor'))
      throw Error('Invalid mode transition');
    this.current = next;
  }
}

export interface Command {
  grant: Grant;
  apply(): void;
  revert(): void;
}
export class History {
  past: Command[] = [];
  future: Command[] = [];
  revision = 0;
  constructor(
    private access: Modes,
    private limit: () => number = () => 100,
  ) {}
  commit(command: Command, applied = false) {
    this.access.edit(command.grant);
    if (!applied) command.apply();
    this.past.push(command);
    const max = Math.max(1, this.limit());
    if (this.past.length > max) this.past.splice(0, this.past.length - max);
    this.future = [];
    this.revision++;
  }
  step(redo = false) {
    const [source, target] = redo ? [this.future, this.past] : [this.past, this.future];
    const cmd = source.at(-1);
    if (!cmd) return;
    this.access.edit(cmd.grant);
    if (redo) cmd.apply();
    else cmd.revert();
    target.push(source.pop()!);
    this.revision++;
  }
}
