/** Card identity stays in Main; Host supplies observed Vault coordinates to the native editor. */
import type { KnowledgeVaultFileLink } from '../knowledge/query-contract';

export interface IkuKanbanBodyRecord {
  readonly id: string;
  readonly title: string;
  readonly number: number | null;
  readonly description: string | null;
  readonly bodyPath: string | null;
  /** Public file identity; Source is projected from the Item rather than stored twice. */
  readonly bodyFileItemId?: string | null;
  readonly bodyFileSourceId?: string | null;
  readonly bodyFolder: string;
}

export interface IkuKanbanBodyCapability {
  ensureCardBody(id: string): Promise<KnowledgeVaultFileLink>;
}

/** Original Kanban history journals file effects; Markdown remains the membership authority. */
export interface IkuKanbanLabelFileEffect {
  readonly kind: 'tags';
  readonly cardId: string;
  readonly itemId: string;
  readonly changes: readonly {
    readonly name: string;
    readonly before: boolean;
    readonly after: boolean;
  }[];
  readonly primaryBefore: readonly string[];
  readonly primaryAfter: readonly string[];
}
export interface IkuKanbanCreatedBodyEffect {
  readonly kind: 'body-create';
  readonly cardId: string;
  readonly itemId: string | null;
  readonly path: string | null;
  readonly reversible: boolean;
}
export type IkuKanbanFileEffect = IkuKanbanLabelFileEffect | IkuKanbanCreatedBodyEffect;
export interface IkuKanbanFileWork {
  readonly id: string;
  readonly groupId: string | null;
  readonly boardId: string | null;
  readonly status: 'applying' | 'undoing' | 'redoing';
  readonly published: boolean;
  readonly effect: IkuKanbanFileEffect;
  readonly expectedSha256: string | null;
  readonly targetSha256: string | null;
  readonly bodySeed?: string;
}

export function isPendingKanbanBodyCreation(work: IkuKanbanFileWork): boolean {
  return work.effect.kind === 'body-create' && work.status === 'applying';
}

export interface MountedIkuKanbanBody {
  readonly properties?: import('../markdown').NativeMarkdownProperties;
  flush?(): Promise<void>;
  dispose(): void;
  subscribeCloseRequested(listener: () => void): () => void;
  subscribeClosed(listener: () => void): () => void;
}
/** App binds the shared native document presenter to its body-only variant. */
export type MountIkuKanbanBody = (
  file: () => Promise<KnowledgeVaultFileLink>,
  slot: HTMLElement,
  signal: AbortSignal,
) => Promise<MountedIkuKanbanBody>;
