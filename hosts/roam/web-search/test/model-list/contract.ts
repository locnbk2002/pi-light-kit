import { arr, editor, map, obj, opt, str, viewer } from '@earendil-works/pi-roam/v1';
import { modelsPlugin } from './plugin.ts';

const messages = modelsPlugin.messages({ en: { read: 'Read' } });
const Entry = obj({ provider: str(), account: opt(str()), model: str(), thinking: opt(str()) });
export const Value = obj({ models: arr(Entry), roles: map(Entry) });

export const ModelListKind = modelsPlugin.thing('list', {
  version: 1,
  make: { atLeast: editor },
  override: true,
  state: { models: arr(Entry), roles: map(Entry) },
  ticks: { read: { label: messages.message('read'), gives: ['models', 'roles'], atLeast: viewer } },
  input: Value,
});
