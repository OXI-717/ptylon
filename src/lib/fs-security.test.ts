import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let base: string;
let root: string;
let outside: string;

async function load(env: Record<string, string> = {}) {
  vi.stubEnv('FILE_ACCESS_ROOT', root);
  vi.stubEnv('ALLOW_FULL_FILESYSTEM', 'false');
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.resetModules();
  return import('./fs-security');
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'fs-security-')));
  root = path.join(base, 'root');
  outside = path.join(base, 'outside');
  mkdirSync(path.join(root, 'sub'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(path.join(root, 'sub', 'file.txt'), 'inside');
  writeFileSync(path.join(outside, 'secret.txt'), 'outside');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

describe('resolveSafePath', () => {
  it('accepts the root, existing paths and not-yet-existing nested paths', async () => {
    const { resolveSafePath } = await load();
    expect(resolveSafePath(root)).toBe(root);
    expect(resolveSafePath(`${root}/sub/file.txt`)).toBe(`${root}/sub/file.txt`);
    expect(resolveSafePath(`${root}/new/deep/file.txt`)).toBe(`${root}/new/deep/file.txt`);
    expect(resolveSafePath(`${root}/..name`)).toBe(`${root}/..name`);
  });

  it('rejects empty, NUL, traversal and sibling-prefix paths', async () => {
    const { resolveSafePath } = await load();
    mkdirSync(`${root}-sibling`);
    expect(() => resolveSafePath('')).toThrow('Path is required');
    expect(() => resolveSafePath(`${root}/a\0b`)).toThrow('Invalid path');
    expect(() => resolveSafePath(`${root}/../outside/secret.txt`)).toThrow('Access denied');
    expect(() => resolveSafePath(`${root}-sibling`)).toThrow('Access denied');
  });

  it('rejects symlinks to an outside file or directory', async () => {
    const { resolveSafePath } = await load();
    symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'file-link'));
    symlinkSync(outside, path.join(root, 'dir-link'));
    symlinkSync('../../outside', path.join(root, 'sub', 'relative-link'));
    for (const candidate of [
      'file-link',
      'dir-link',
      'dir-link/secret.txt',
      'sub/relative-link/secret.txt',
    ]) {
      expect(() => resolveSafePath(path.join(root, candidate)), candidate).toThrow('Access denied');
    }
  });

  it('rejects a new path whose nearest existing ancestor leaves the root', async () => {
    const { resolveSafePath } = await load();
    symlinkSync(outside, path.join(root, 'dir-link'));
    expect(() => resolveSafePath(`${root}/dir-link/new.txt`)).toThrow('Access denied');
    expect(() => resolveSafePath(`${root}/dir-link/new/deep/file.txt`)).toThrow('Access denied');
  });

  it('rejects dangling and looping symlinks, which a write would follow', async () => {
    const { resolveSafePath } = await load();
    symlinkSync(path.join(outside, 'not-created-yet'), path.join(root, 'dangling'));
    symlinkSync(path.join(root, 'loop'), path.join(root, 'loop'));
    expect(() => resolveSafePath(`${root}/dangling`)).toThrow('Access denied');
    expect(() => resolveSafePath(`${root}/dangling/child`)).toThrow('Access denied');
    expect(() => resolveSafePath(`${root}/loop`)).toThrow('Access denied');
  });

  it('resolves symlinks that stay inside the root', async () => {
    const { resolveSafePath } = await load();
    symlinkSync(path.join(root, 'sub'), path.join(root, 'inner'));
    expect(resolveSafePath(`${root}/inner/file.txt`)).toBe(`${root}/sub/file.txt`);
    expect(resolveSafePath(`${root}/inner/new.txt`)).toBe(`${root}/sub/new.txt`);
  });

  it('works when the configured root is itself a symlink', async () => {
    const alias = path.join(base, 'alias');
    symlinkSync(root, alias);
    const { resolveSafePath } = await load({ FILE_ACCESS_ROOT: alias });
    expect(resolveSafePath(alias)).toBe(root);
    expect(resolveSafePath(`${alias}/sub/file.txt`)).toBe(`${root}/sub/file.txt`);
    expect(resolveSafePath(`${root}/sub/file.txt`)).toBe(`${root}/sub/file.txt`);
    expect(() => resolveSafePath(outside)).toThrow('Access denied');
  });

  it('keeps protected system paths denied through a symlink in full-filesystem mode', async () => {
    const { resolveSafePath } = await load({ ALLOW_FULL_FILESYSTEM: 'true' });
    symlinkSync('/proc', path.join(root, 'proc-link'));
    expect(resolveSafePath(path.join(outside, 'secret.txt'))).toBe(`${outside}/secret.txt`);
    expect(() => resolveSafePath('/proc/self/environ')).toThrow('Access denied');
    expect(() => resolveSafePath(`${root}/proc-link/version`)).toThrow('Access denied');
  });
});

describe('resolveSafeEntryPath', () => {
  it('names the link itself, not its target', async () => {
    const { resolveSafeEntryPath } = await load();
    symlinkSync(path.join(root, 'sub'), path.join(root, 'inner'));
    symlinkSync(root, path.join(root, 'to-root'));
    expect(resolveSafeEntryPath(`${root}/inner`)).toBe(`${root}/inner`);
    expect(resolveSafeEntryPath(`${root}/to-root`)).toBe(`${root}/to-root`);
    expect(resolveSafeEntryPath(`${root}/inner/file.txt`)).toBe(`${root}/sub/file.txt`);
    expect(resolveSafeEntryPath(`${root}/new.txt`)).toBe(`${root}/new.txt`);
  });

  it('rejects the root itself and links leaving the root', async () => {
    const { resolveSafeEntryPath } = await load();
    symlinkSync(outside, path.join(root, 'dir-link'));
    expect(() => resolveSafeEntryPath(root)).toThrow('Access denied');
    expect(() => resolveSafeEntryPath(`${root}/dir-link`)).toThrow('Access denied');
    expect(() => resolveSafeEntryPath(`${root}/dir-link/secret.txt`)).toThrow('Access denied');
  });

  it('rejects the root behind a symlink alias and the filesystem root', async () => {
    const alias = path.join(base, 'alias');
    symlinkSync(root, alias);
    const aliased = await load({ FILE_ACCESS_ROOT: alias });
    expect(() => aliased.resolveSafeEntryPath(alias)).toThrow('Access denied');
    expect(() => aliased.resolveSafeEntryPath(root)).toThrow('Access denied');
    const full = await load({ ALLOW_FULL_FILESYSTEM: 'true' });
    expect(() => full.resolveSafeEntryPath('/')).toThrow('Access denied');
  });
});
