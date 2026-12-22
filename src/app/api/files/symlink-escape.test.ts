import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth', () => ({ verifyToken: vi.fn(() => true) }));

const SECRET = 'outside-content';
let base: string;
let root: string;
let outside: string;

function request(url: string, init: { method?: string; body?: BodyInit } = {}) {
  return new NextRequest(`http://localhost${url}`, {
    ...init,
    headers: { cookie: 'wc-token=test' },
  });
}
const query = (target: string) => `path=${encodeURIComponent(target)}`;
const post = (body: unknown) => request('/', { method: 'POST', body: JSON.stringify(body) });

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'files-api-')));
  root = path.join(base, 'root');
  outside = path.join(base, 'outside');
  mkdirSync(path.join(root, 'sub'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(path.join(root, 'sub', 'file.txt'), 'inside');
  writeFileSync(path.join(outside, 'secret.txt'), SECRET);
  symlinkSync(outside, path.join(root, 'dir-link'));
  symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'file-link'));
  symlinkSync(path.join(outside, 'created.txt'), path.join(root, 'dangling'));
  symlinkSync(path.join(root, 'sub'), path.join(root, 'inner'));
  vi.stubEnv('FILE_ACCESS_ROOT', root);
  vi.stubEnv('WORKSPACE_ROOT', root);
  vi.stubEnv('ALLOW_FULL_FILESYSTEM', 'false');
  vi.resetModules();
});

afterEach(() => {
  // Whatever a route did, nothing outside the root may have changed.
  const names = readdirSync(outside);
  const secret = readFileSync(path.join(outside, 'secret.txt'), 'utf8');
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
  expect(names).toEqual(['secret.txt']);
  expect(secret).toBe(SECRET);
});

describe('file routes reject symlinks that leave the root', () => {
  it('read', async () => {
    const { GET } = await import('./read/route');
    for (const target of ['file-link', 'dir-link/secret.txt']) {
      for (const raw of ['', '&raw=1']) {
        const res = await GET(request(`/?${query(path.join(root, target))}${raw}`));
        expect(res.status).toBe(400);
        expect(await res.text()).not.toContain(SECRET);
      }
    }
  });

  it('write', async () => {
    const { POST } = await import('./write/route');
    for (const target of ['file-link', 'dangling', 'dir-link/new.txt', 'dir-link/a/b.txt']) {
      const res = await POST(post({ path: path.join(root, target), content: 'x' }));
      expect(res.status, target).toBe(400);
    }
  });

  it('mkdir', async () => {
    const { POST } = await import('./mkdir/route');
    const res = await POST(post({ path: path.join(root, 'dir-link', 'a', 'b') }));
    expect(res.status).toBe(400);
  });

  it('rename, in both directions', async () => {
    const { POST } = await import('./rename/route');
    const inside = path.join(root, 'sub', 'file.txt');
    const out = await POST(post({ oldPath: inside, newPath: `${root}/dir-link/stolen.txt` }));
    const into = await POST(
      post({ oldPath: `${root}/dir-link/secret.txt`, newPath: `${root}/stolen.txt` }),
    );
    expect([out.status, into.status]).toEqual([400, 400]);
    expect(existsSync(inside)).toBe(true);
  });

  it('list and delete', async () => {
    const { GET, DELETE } = await import('./route');
    expect((await GET(request(`/?${query(`${root}/dir-link`)}`))).status).toBe(400);
    for (const target of ['dir-link/secret.txt', 'dir-link', 'file-link']) {
      const res = await DELETE(request(`/?${query(path.join(root, target))}`));
      expect(res.status, target).toBe(400);
    }
  });

  it('listing does not expose metadata of an outside target', async () => {
    const { GET } = await import('./route');
    const { entries } = await (await GET(request(`/?${query(root)}`))).json();
    const link = entries.find((entry: { name: string }) => entry.name === 'file-link');
    expect(link).toMatchObject({ size: 0, mtime: '' });
  });

  it('upload', async () => {
    const { POST } = await import('../upload/route');
    for (const [targetDir, name] of [
      [`${root}/dir-link`, 'new.txt'],
      [root, 'file-link'],
      [root, 'dangling'],
    ]) {
      const form = new FormData();
      form.set('targetDir', targetDir);
      form.set('files', new File(['x'], name));
      expect((await POST(request('/', { method: 'POST', body: form }))).status).toBe(500);
    }
  });

  it('recipes', async () => {
    writeFileSync(path.join(root, 'sub', 'file.txt'), 'inside');
    symlinkSync(path.join(outside, 'secret.txt'), path.join(root, '.web-console.json'));
    const { loadUserRecipes } = await import('@/lib/recipe-loader');
    await expect(loadUserRecipes()).rejects.toThrow('Access denied');
  });
});

describe('file routes keep working inside the root', () => {
  it('write, read, rename, list and delete', async () => {
    const write = await import('./write/route');
    const read = await import('./read/route');
    const rename = await import('./rename/route');
    const files = await import('./route');
    const created = path.join(root, 'new', 'deep', 'note.txt');
    const moved = path.join(root, 'moved', 'note.txt');

    expect((await write.POST(post({ path: created, content: 'long text' }))).status).toBe(200);
    expect((await write.POST(post({ path: created, content: 'text' }))).status).toBe(200);
    expect((await rename.POST(post({ oldPath: created, newPath: moved }))).status).toBe(200);
    expect(await (await read.GET(request(`/?${query(moved)}`))).json()).toEqual({
      path: moved,
      content: 'text',
    });
    const listing = await (await files.GET(request(`/?${query(path.dirname(moved))}`))).json();
    expect(listing.entries).toMatchObject([{ name: 'note.txt', type: 'file', size: 4 }]);
    expect((await files.DELETE(request(`/?${query(moved)}`))).status).toBe(200);
    expect(existsSync(moved)).toBe(false);
  });

  it('deleting or renaming an inner symlink leaves its target alone', async () => {
    const rename = await import('./rename/route');
    const files = await import('./route');
    const res = await rename.POST(post({ oldPath: `${root}/inner`, newPath: `${root}/inner2` }));
    expect(res.status).toBe(200);
    expect(lstatSync(`${root}/inner2`).isSymbolicLink()).toBe(true);
    expect((await files.DELETE(request(`/?${query(`${root}/inner2`)}`))).status).toBe(200);
    expect(existsSync(`${root}/inner2`)).toBe(false);
    expect(readFileSync(`${root}/sub/file.txt`, 'utf8')).toBe('inside');
  });

  it('refuses to delete the root itself', async () => {
    const { DELETE } = await import('./route');
    expect((await DELETE(request(`/?${query(root)}`))).status).toBe(400);
    expect(existsSync(root)).toBe(true);
  });

  it('serves raw SVG without letting it run scripts in the app origin', async () => {
    writeFileSync(path.join(root, 'x.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const { GET } = await import('./read/route');
    const res = await GET(request(`/?${query(`${root}/x.svg`)}&raw=1`));
    expect(res.headers.get('content-type')).toBe('image/svg+xml');
    expect(res.headers.get('content-security-policy')).toContain('sandbox');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });
});
