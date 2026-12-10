import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { ContextManager } from '../src/context.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pk-proc-'));
  mkdirSync(join(root, 'identity'));
  writeFileSync(join(root, 'PINKY.md'), '# Pinky');
  process.env.PINKY_ROOT = root;
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); delete process.env.PINKY_ROOT; });

const prompt = () => {
  const ctx = new ContextManager('test');
  ctx.setSystemPrompt('test-model');
  return ctx.getSystemPrompt();
};

describe('shared memory rules in the system prompt', () => {
  it('come from identity/memory-procedure.md, without its editor preamble', () => {
    writeFileSync(join(root, 'identity', 'memory-procedure.md'),
      '# How\n\nEdit it here.\n\n## Start of a session\n\nCall `pinky_taste` first.\n');
    const text = prompt();
    expect(text).toContain('#### Start of a session\n\nCall `pinky_taste` first.');
    expect(text).not.toContain('Edit it here.');
    expect(text).not.toContain('never scratch work');
  });
  it('fall back to the short form when the brain has no procedure file', () => {
    expect(prompt()).toContain('never scratch work');
  });
});
