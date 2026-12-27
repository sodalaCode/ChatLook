import type { ServerEvent } from '../shared/types.ts';

/** Fan-out of server events to connected windows (SSE). */
export class EventBus {
  #listeners = new Set<(e: ServerEvent) => void>();
  emit(e: ServerEvent) { for (const l of this.#listeners) l(e); }
  subscribe(l: (e: ServerEvent) => void): () => void { this.#listeners.add(l); return () => this.#listeners.delete(l); }
}

/**
 * Passes events on at a pace a window can follow. While mail is being loaded there may be dozens a second, and each makes the window
 * ask for its lists again. The first one goes out at once, further ones of the same kind together after a pause. Notifications never wait.
 */
export function calm(send: (e: ServerEvent) => void, pause = 1_000): { push(e: ServerEvent): void; stop(): void } {
  const last = new Map<string, number>(), waiting = new Map<string, { e: ServerEvent; timer: NodeJS.Timeout }>();
  const out = (e: ServerEvent) => { last.set(e.type, performance.now()); send(e); };
  return {
    push(e) {
      if (e.type === 'notify') return send(e);
      const w = waiting.get(e.type), wait = (last.get(e.type) ?? -Infinity) + pause - performance.now();
      if (w) w.e = e;
      else if (wait <= 0) out(e);
      else waiting.set(e.type, { e, timer: setTimeout(() => { const { e: latest } = waiting.get(e.type)!; waiting.delete(e.type); out(latest); }, wait) });
    },
    stop() { for (const { timer } of waiting.values()) clearTimeout(timer); waiting.clear(); },
  };
}
