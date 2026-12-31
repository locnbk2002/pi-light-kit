// What a route is and which one is accepted, for every host. Nothing here knows a host: no imports of the Pi CLI, of Pi
// Roam or of an adapter.
import { randomUUID } from 'node:crypto';

export type Mode = 'auto' | 'advice' | 'plan' | 'brainstorm' | 'work';
export const INTENTS = ['advice', 'brainstorm', 'plan', 'implement'] as const;
export type TaskIntent = (typeof INTENTS)[number];
export interface TaskRoute {
  intent: TaskIntent;
  requestId: string;
  requestQuote: string;
  scope: string;
}
/** A person's own words, with the ID a route has to name. */
export type HumanRequest = Readonly<{ id: string; text: string }>;

export const SCOPE_MAX = 4000;

export function nonempty(value: unknown, label: string, max = 32_000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(`${label} must be nonempty text, at most ${max} characters.`);
  }
  return value;
}

/** Throws unless `route` names the current request and quotes it exactly. Never repeats the request's text. */
export function checkRoute(request: HumanRequest | undefined, route: TaskRoute): void {
  if (!request || route.requestId !== request.id || route.requestQuote !== request.text) {
    throw new Error('Route rejected: missing or stale human request, or exact request quote mismatch.');
  }
  if (!INTENTS.includes(route.intent)) throw new Error('Invalid task intent.');
  nonempty(route.scope, 'Scope', SCOPE_MAX);
}

/**
 * The approved implementation after a route: a new one replaces it, and any other route ends it unless the message leaves
 * it running (`keep`). `before`: the one approved or suspended until now.
 */
export function taskAfterRoute<T>(intent: TaskIntent, keep: boolean | undefined, before: T | undefined, next: T): T | undefined {
  if (intent === 'implement') return next;
  return keep ? before : undefined;
}

/** Request binding is enforced here; semantic intent/scope remain an LLM judgment, not a sandbox. */
export class ControllerPolicy {
  mode: Mode = 'auto';
  request?: HumanRequest;
  route?: Readonly<TaskRoute>;
  private nextMode?: 'plan' | 'brainstorm';
  reset(mode: Mode = 'auto'): void {
    this.request = undefined;
    this.nextMode = undefined;
    this.route = undefined;
    this.mode = mode;
  }
  /** Drop current authority but keep a pending stage preference for the next captured input. */
  revoke(): void {
    this.request = undefined;
    this.route = undefined;
    this.mode = this.nextMode ?? 'auto';
  }
  captureInput(text: string, source: string): void {
    const preference = this.nextMode;
    this.reset(preference ?? 'auto');
    if ((source === 'interactive' || source === 'rpc') && text.trim() && text.length <= 128_000) {
      this.request = { id: randomUUID(), text };
    }
  }
  routeTask(route: TaskRoute): void {
    // Revoke first, including on malformed/stale attempts. Never echo request text on errors.
    this.route = undefined;
    this.mode = 'auto';
    checkRoute(this.request, route);
    this.route = { ...route };
    this.mode = route.intent === 'implement' ? 'work' : route.intent;
  }
  setMode(mode: Mode): void {
    if (mode === 'work') throw new Error('Work requires route_task for the current explicit human implementation request.');
    this.reset(mode);
    if (mode === 'plan' || mode === 'brainstorm') this.nextMode = mode;
  }
}
