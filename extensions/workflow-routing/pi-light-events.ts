// The routing workflow's side of the pi.events contract with pi-light (no source import either way).
// Pi's bus is a node EventEmitter: emit() runs every listener synchronously up to its first await,
// so synchronous replies arrive before emit() returns. No listener (pi-light absent or a child run)
// means no answer.

export interface EventBus {
  on(channel: string, handler: (data: unknown) => void): unknown;
  emit(channel: string, data: unknown): void;
}

// Model facts owned by pi-light: the implementing model and its other-family reviewer.
export const MODELS_QUERY = 'pi-light:models:query';

/** What pi-light replies with. Every field is validated before use. */
export interface PiLightModels {
  /** The model implementing the work, as provider/id (the routed controller model). */
  controllerModel: string;
  /** Vendor family of the controller model, for example "anthropic". */
  controllerFamily: string;
  /** First available configured model of another family, or undefined when there is none. */
  reviewerModel?: string;
}

/** Query payload: `ctx` lets pi-light check model availability for this turn. */
export interface ModelsQuery {
  ctx: unknown;
  reply(answer: unknown): void;
}

const MODEL_REF = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:/-]+$/;
const FAMILY = /^[A-Za-z0-9._-]+$/;

function modelRef(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 200 && MODEL_REF.test(value) ? value : undefined;
}

/** Accept only a well-formed answer; anything else is treated as no answer. */
export function parseModels(value: unknown): PiLightModels | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const answer = value as Record<string, unknown>;
  const controllerModel = modelRef(answer.controllerModel);
  const family = answer.controllerFamily;
  if (!controllerModel || typeof family !== 'string' || family.length > 50 || !FAMILY.test(family)) return undefined;
  if (answer.reviewerModel !== undefined && !modelRef(answer.reviewerModel)) return undefined;
  return { controllerModel, controllerFamily: family, ...(answer.reviewerModel !== undefined ? { reviewerModel: answer.reviewerModel as string } : {}) };
}

/** Ask pi-light for its model facts. The first valid reply wins; undefined when nobody answers. */
export function queryModels(events: EventBus, ctx: unknown): PiLightModels | undefined {
  let answer: PiLightModels | undefined;
  try {
    events.emit(MODELS_QUERY, {
      ctx,
      reply(value: unknown) { answer ??= parseModels(value); },
    } satisfies ModelsQuery);
  } catch {
    // A failing listener must not break the controller turn; fall back to the generic text.
    return undefined;
  }
  return answer;
}

// Input preflight. pi-light selects the controller for every input and drops the input (returns
// `handled`) when it cannot; Pi then calls no later input handler. While pi-light drives this
// preflight, binding follows its signals instead of the workflow's own input handler, in either
// load order: `received` (sent before the asynchronous selection) revokes earlier authority and
// holds the input as pending, without authority; `accepted` binds it; `handled` drops it. Inputs can
// overlap, so every signal carries the opaque dispatch id of its input and an outcome applies only
// to the input with that id.
export const INPUT_PREFLIGHT_QUERY = 'pi-light:input:query';
export const INPUT_RECEIVED = 'pi-light:input:received';
export const INPUT_ACCEPTED = 'pi-light:input:accepted';
export const INPUT_HANDLED = 'pi-light:input:handled';

export interface InputSignal {
  dispatchId: string;
  text: string;
  source: string;
  streamingBehavior?: string;
  ctx: unknown;
}

/** True when pi-light announces every input through the signals above. */
export function piLightDrivesInput(events: EventBus): boolean {
  let answered = false;
  try {
    events.emit(INPUT_PREFLIGHT_QUERY, { reply(value: unknown) { if (value === true) answered = true; } });
  } catch { return false; }
  return answered;
}

/** Validate a signal payload; malformed payloads are ignored. */
export function parseInputSignal(value: unknown): InputSignal | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const signal = value as Record<string, unknown>;
  if (typeof signal.dispatchId !== 'string' || !signal.dispatchId || signal.dispatchId.length > 100) return undefined;
  if (typeof signal.text !== 'string' || typeof signal.source !== 'string' || !signal.ctx || typeof signal.ctx !== 'object') return undefined;
  if (signal.streamingBehavior !== undefined && typeof signal.streamingBehavior !== 'string') return undefined;
  return { dispatchId: signal.dispatchId, text: signal.text, source: signal.source, ctx: signal.ctx,
    ...(signal.streamingBehavior !== undefined ? { streamingBehavior: signal.streamingBehavior } : {}) };
}
