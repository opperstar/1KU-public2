/**
 * OWNER CONTRACT — C04 admission for one HostLocal Main path.
 * Owns the single SQLite gate connection and its release.
 * Does not own Product identity, Main SQL, backup, recovery, or cross-device coordination.
 * The Obsidian composition root acquires this before any writable Main consumer and releases it last.
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface LocalMainExclusiveSession {
  release(): void;
}

export type LocalMainAdmission =
  | { readonly status: 'HELD'; readonly session: LocalMainExclusiveSession }
  | { readonly status: 'DENIED' };

function isBusy(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  const code = (cause as Error & { readonly errcode?: number }).errcode;
  return code === 5 || code === 6 || /\b(?:busy|locked)\b/iu.test(cause.message);
}

export function acquireLocalMainExclusiveSession(
  hostLocalDataRoot: string,
  canonicalMainPath: string,
): LocalMainAdmission {
  const gateRoot = join(hostLocalDataRoot, 'c04');
  mkdirSync(gateRoot, { recursive: true });
  const gateName = createHash('sha256').update(canonicalMainPath).digest('hex');
  const gate = new DatabaseSync(join(gateRoot, `${gateName}.sqlite`));
  try {
    gate.exec('PRAGMA busy_timeout=250; BEGIN EXCLUSIVE');
  } catch (cause) {
    gate.close();
    if (isBusy(cause)) return { status: 'DENIED' };
    throw cause;
  }

  let released = false;
  return {
    status: 'HELD',
    session: {
      release() {
        if (released) return;
        released = true;
        try {
          gate.exec('ROLLBACK');
        } finally {
          gate.close();
        }
      },
    },
  };
}
