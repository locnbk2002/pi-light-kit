// Model facts owned by pi-light (controller chain, reviewer model, effort judge) reach the routing
// workflow over Pi's event bus, never through a source import. Pi's bus is a node EventEmitter:
// emit() runs every listener synchronously, so a listener that replies synchronously answers before
// emit() returns. No listener (pi-light absent or a child run) means no answer.

export const MODELS_QUERY = 'pi-light:models:query';

/** What pi-light replies with. Every field is validated before use. */
export interface PiLightModels {
  /** The model implementing the work, as provider/id (the routed controller model). */
  controllerModel: string;
  /** Vendor family of the controller model, for example "anthropic". */
  controllerFamily: string;
  /** First available configured model of another family, or undefined when there is none. */
  reviewerModel?: string;
  /** pi-light's own delegation instruction for its effort judge; present only while the judge is on. */
  effortInstruction?: string;
}

/** Query payload: `ctx` lets pi-light check model availability for this turn. */
export interface ModelsQuery {
  ctx: unknown;
  reply(answer: unknown): void;
}

export interface EventBus {
  on(channel: string, handler: (data: unknown) => void): unknown;
  emit(channel: string, data: unknown): void;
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
  const effort = answer.effortInstruction;
  if (effort !== undefined && (typeof effort !== 'string' || !effort.trim() || effort.length > 2000)) return undefined;
  return {
    controllerModel, controllerFamily: family,
    ...(answer.reviewerModel !== undefined ? { reviewerModel: answer.reviewerModel as string } : {}),
    ...(effort !== undefined ? { effortInstruction: (effort as string).trim() } : {}),
  };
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
