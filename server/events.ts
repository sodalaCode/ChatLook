import type { ServerEvent } from '../shared/types.ts';

/** Fan-out of server events to connected windows (SSE). */
export class EventBus {
  #listeners = new Set<(e: ServerEvent) => void>();
  emit(e: ServerEvent) { for (const l of this.#listeners) l(e); }
  subscribe(l: (e: ServerEvent) => void): () => void { this.#listeners.add(l); return () => this.#listeners.delete(l); }
}
