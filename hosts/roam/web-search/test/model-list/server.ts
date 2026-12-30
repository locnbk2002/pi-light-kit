import { defineFacet, keyed, method, obj, ThingId } from '@earendil-works/pi-roam/v1';
import { thingServer } from '@earendil-works/pi-roam/v1/server';
import { ModelListKind, Value } from './contract.ts';
import { modelsPlugin } from './plugin.ts';

const Lists = modelsPlugin.document('lists', { schema: Value, version: 1, keyed: true, persist: true, checkpointWhen: () => true, initial: () => ({ models: [], roles: {} }) });
const Store = modelsPlugin.local('store', { version: 1, params: {}, members: { lists: keyed(Value), put: method(obj({ thing: ThingId, input: Value })) } });

export default defineFacet((host) => {
  host.serve(Store, (_params, object) => {
    const lists = object.document(Lists);
    return {
      lists,
      put: ({ thing, input }, ctx) => object.tx(async (tx) => {
        Object.assign(await tx.draft(lists, thing), input);
        return null;
      }, ctx),
    };
  });
  thingServer(host, ModelListKind, {
    implement: ({ thing, self: object }) => {
      const list = object.get(Store, {}).lists.at(thing);
      return { models: () => object.derive([list], ([{ models }]) => models), roles: () => object.derive([list], ([{ roles }]) => roles) };
    },
    making: async ({ thing, input }, ctx) => {
      await (await ctx.get(Store, {})).put({ thing, input }, ctx);
    },
  });
});
