import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACE_ROOT } from '@/lib/server-config';

// Full server access — single-user tool behind nginx basic_auth + JWT
// Deny-list protects critical system paths from accidental damage
const DENIED_PATHS = [
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/root/.ssh',
  '/root/.gnupg',
  '/root/.claude.json',
  '/etc/shadow',
  '/etc/gshadow',
];

const FILE_ACCESS_ROOT = path.resolve(process.env.FILE_ACCESS_ROOT || WORKSPACE_ROOT);
const ALLOW_FULL_FILESYSTEM = process.env.ALLOW_FULL_FILESYSTEM === 'true';

// Paths returned below are canonical, so their last component is never a symlink. O_NOFOLLOW
// makes the kernel enforce that if a link is swapped in between the check and the open.
export const READ_NOFOLLOW = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
export const WRITE_NOFOLLOW =
  fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW;

function denied(reason: string): Error {
  return new Error(`Access denied: ${reason}`);
}

// Returns the path if it is `root` or below it, otherwise null.
function within(candidate: string, root: string): string | null {
  if (candidate === root) return root;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (!candidate.startsWith(prefix)) return null;
  return candidate;
}

// lstat does not follow the link, so this is true for a dangling symlink.
function entryExists(target: string): boolean {
  return fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined;
}

// realpath that also accepts paths which do not exist yet: the nearest existing ancestor is
// resolved and the missing components are appended. A dangling symlink is refused, because
// creating a file "at" it would create the link's target.
function canonicalize(target: string): string {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing);
    } catch (error) {
      const parent = path.dirname(current);
      if (
        (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
        parent === current ||
        entryExists(current)
      ) {
        throw denied('path cannot be resolved');
      }
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

function assertNotProtected(target: string): void {
  for (const protectedPath of DENIED_PATHS) {
    if (within(target, protectedPath) !== null) throw denied(`${protectedPath} is protected`);
  }
}

// Resolves `inputPath` to its canonical location and guarantees that it is inside `root`.
// The textual check runs first so that nothing outside the root is even probed.
export function resolvePathWithin(inputPath: string, root: string): string {
  if (!inputPath) throw new Error('Path is required');
  if (inputPath.includes('\0')) throw new Error('Invalid path');
  const effectiveRoot = ALLOW_FULL_FILESYSTEM ? path.parse(root).root : path.resolve(root);
  const canonicalRoot = canonicalize(effectiveRoot);
  const outside = `path is outside the allowed root (${effectiveRoot})`;

  const requested = path.resolve(inputPath);
  const lexical = within(requested, effectiveRoot) ?? within(requested, canonicalRoot);
  if (lexical === null) throw denied(outside);
  assertNotProtected(lexical);

  const canonical = within(canonicalize(lexical), canonicalRoot);
  if (canonical === null) throw denied(outside);
  assertNotProtected(canonical);
  return canonical;
}

// For operations on file contents (read, write, list, mkdir): symlinks are followed.
export function resolveSafePath(inputPath: string): string {
  return resolvePathWithin(inputPath, FILE_ACCESS_ROOT);
}

// For operations on the directory entry itself (delete, rename): the parent is canonical but a
// final symlink is kept, so deleting a link removes the link and not what it points to.
// The root is refused: its own entry lives in the parent directory, outside the root.
export function resolveSafeEntryPath(inputPath: string): string {
  resolveSafePath(inputPath);
  const requested = path.resolve(inputPath);
  const parent = path.dirname(requested);
  if (parent === requested) throw denied('the filesystem root cannot be changed');
  return path.join(resolveSafePath(parent), path.basename(requested));
}
