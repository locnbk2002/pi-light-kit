// Reads what Codex reports with `exec --json`: one event per line. Everything it may report is listed here, and
// anything else ends the search.

// Items that a web search needs:
// - web_search: the search itself.
// - reasoning, agent_message: the model's thoughts and its answer.
// - error: a warning of Codex. What ends a turn is an event of its own.
// - tool_call (from 0.180.0): `exec` is not a shell but Codex's JavaScript cell without files or network. The current
//   models can call the search tool only from there. `wait` goes on waiting for a cell whose search takes long.
const PLAIN_ITEMS = new Set(['web_search', 'reasoning', 'agent_message', 'error']);
const CELL_TOOLS = new Set(['exec', 'wait']);
const isExpectedItem = ({ type, tool }) => PLAIN_ITEMS.has(type) || (type === 'tool_call' && CELL_TOOLS.has(tool));

const ITEM_EVENTS = new Set(['item.started', 'item.updated', 'item.completed']);
const OTHER_EVENTS = new Set(['thread.started', 'turn.started', 'turn.completed', 'turn.failed', 'error']);

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * `read(line)` returns 'unreadable' or 'unexpected_action' when the search must stop. `seen` collects the rest;
 * `seen.completed` means that there was exactly one turn, that it ended well, and that nothing but warnings came after.
 */
export function eventReader() {
  let starts = 0;
  let ends = 0;
  const seen = { searches: 0, reportedUrls: [], message: null, usage: null, completed: false, failed: false, errors: [] };
  const read = (line) => {
    if (!line.trim()) return null;
    const event = parseObject(line);
    if (!event) return 'unreadable';
    const isItem = ITEM_EVENTS.has(event.type);
    if (!isItem && !OTHER_EVENTS.has(event.type)) return 'unexpected_action';
    if (event.item?.type !== 'error') seen.completed = false;
    if (isItem) {
      const { item } = event;
      if (!isObject(item) || !isExpectedItem(item)) return 'unexpected_action';
      if (event.type !== 'item.completed') return null;
      if (item.type === 'web_search') {
        seen.searches += 1;
        // Only results: the address of an opened page is what the model asked for, not what the search found.
        for (const result of Array.isArray(item.results) ? item.results : []) if (typeof result?.url === 'string') seen.reportedUrls.push(result.url);
      }
      if (item.type === 'agent_message' && item.phase !== 'commentary') seen.message = item.text;
      return null;
    }
    if (event.type === 'turn.started') starts += 1;
    if (event.type === 'error') seen.errors.push(String(event.message));
    if (event.type === 'turn.failed') { ends += 1; seen.failed = true; seen.errors.push(String(event.error?.message)); }
    if (event.type === 'turn.completed') { ends += 1; seen.completed = starts === 1 && ends === 1; seen.usage = isObject(event.usage) ? event.usage : null; }
    return null;
  };
  return { seen, read };
}

/** The JSON schema that Codex gives the model for its answer. */
export const ANSWER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['found', 'answer', 'sources'],
  properties: {
    found: { type: 'boolean' },
    answer: { type: 'string' },
    sources: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'url'],
        properties: { title: { type: 'string' }, url: { type: 'string' } },
      },
    },
  },
};

/** The model's answer when it has exactly the form of ANSWER_SCHEMA, else null. */
export function parseAnswer(message) {
  const reply = typeof message === 'string' ? parseObject(message) : null;
  const has = (value, names) => isObject(value) && Object.keys(value).sort().join() === names;
  const valid = has(reply, 'answer,found,sources') && typeof reply.found === 'boolean' && typeof reply.answer === 'string'
    && Array.isArray(reply.sources)
    && reply.sources.every((source) => has(source, 'title,url') && typeof source.title === 'string' && typeof source.url === 'string');
  return valid ? reply : null;
}
