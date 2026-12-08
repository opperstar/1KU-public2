/**
 * OWNER CONTRACT — Platform Host admission facts for the existing Search Writer.
 * Owns current workspace-window focus, native user-idle facts and cancellable admission.
 * Inputs: native Workspace and the original work purpose; outputs: ELIGIBLE/DEFERRED.
 * Does not own indexing, queues, sync, or window lifecycle; extend this same Host seam.
 * Consumers pass the native Workspace; regular backup observes system idle transitions.
 */
import type { Workspace } from 'obsidian';
import type { KnowledgeSearchHostSchedulingCapabilities } from '@/app/wiring/knowledge-search-runtime';

function isActiveDocument(doc: Document): boolean {
  return !doc.defaultView?.closed && doc.visibilityState === 'visible' && doc.hasFocus();
}

function systemIdleSeconds(): number | null {
  try {
    const electron = require('electron') as {
      remote?: { powerMonitor?: { getSystemIdleTime?: () => number } };
    };
    const seconds = electron.remote?.powerMonitor?.getSystemIdleTime?.();
    return typeof seconds === 'number' && Number.isInteger(seconds) && seconds >= 0
      ? seconds
      : null;
  } catch {
    return null;
  }
}

export function createSearchHostScheduling(
  workspace: Workspace,
): KnowledgeSearchHostSchedulingCapabilities {
  const ownerDocument = workspace.containerEl.ownerDocument;
  const isWorkspaceActive = () => {
    if (isActiveDocument(ownerDocument)) return true;
    let active = false;
    // Read the Host's current windows; never retain popout documents or mirror their lifecycle.
    workspace.iterateAllLeaves((leaf) => {
      if (!active) active = isActiveDocument(leaf.getContainer().doc);
    });
    return active;
  };
  return {
    scheduleBackgroundAdmission(request, onResult) {
      if (request.purpose === 'REGULAR_BACKUP') {
        let cancelled = false;
        let wasIdle = false;
        let timer: ReturnType<typeof setTimeout>;
        const poll = () => {
          if (cancelled) return;
          const seconds = systemIdleSeconds();
          const idle = seconds !== null && seconds >= 300;
          const enteredIdle = idle && !wasIdle;
          wasIdle = idle;
          // Electron exposes the OS idle clock, not Gecko's idle observer. Poll the
          // native clock, scheduling the next threshold directly while active.
          timer = setTimeout(
            poll,
            idle || seconds === null ? 5000 : Math.max(1000, (300 - seconds) * 1000),
          );
          if (enteredIdle) onResult('ELIGIBLE');
        };
        timer = setTimeout(poll, request.delayMs);
        return () => {
          cancelled = true;
          clearTimeout(timer);
        };
      }
      let cancelled = false;
      const delayMs = request.delayMs;
      const timer = setTimeout(() => {
        if (cancelled) return;
        if (request.purpose !== 'SOURCE_CONTENT' && request.purpose !== 'C01_MAINTENANCE') {
          onResult('ELIGIBLE');
          return;
        }
        const active = isWorkspaceActive();
        if (!active) {
          onResult('ELIGIBLE');
          return;
        }
        onResult((systemIdleSeconds() ?? 0) >= 3 ? 'ELIGIBLE' : 'DEFERRED');
      }, delayMs);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    },
  };
}
