// The kit's text for Pi Roam's prompt: tool-map.md with its slots filled, then the shared rules/*.md. The web search belongs
// to a plugin that may be off, so the map has parts for either case: `{{webSearch}}…{{/webSearch}}` and
// `{{noWebSearch}}…{{/noWebSearch}}`.
// Pure and free of host imports, `import.meta` and `__dirname`, so a Roam plugin entry can import it;
// the caller reads the files.

export interface RoamPromptSources {
  /** Content of hosts/roam/tool-map.md. */
  toolMap: string;
  /** Contents of rules/*.md, in file name order. */
  rules: readonly string[];
  /** Absolute path of the kit's folder on the machine the session works on, where agents read role files. */
  kitDir: string;
  /** Whether the agent has the web search. */
  webSearch: boolean;
}

export function roamPromptText({ toolMap, rules, kitDir, webSearch }: RoamPromptSources): string {
  // The path lands inside Markdown code and a quoted string of an example script.
  if (!/^\/[^\r\n`"\\{}]*$/.test(kitDir)) throw new Error(`the kit folder is not a usable absolute path: ${JSON.stringify(kitDir)}`);
  const folder = kitDir.replace(/\/+$/, '');
  const part = (text: string, name: string, stays: boolean) => text.replace(new RegExp(`\\{\\{${name}\\}\\}([\\s\\S]*?)\\{\\{/${name}\\}\\}`, 'g'), (_, inside: string) => (stays ? inside : ''));
  const map = part(part(toolMap, 'webSearch', webSearch), 'noWebSearch', !webSearch).replaceAll('{{kitDir}}', () => folder);
  const open = /\{\{[^}]*\}\}/.exec(map);
  if (open) throw new Error(`the Pi Roam tool map has an unknown slot: ${open[0]}`);
  return [map, ...rules].map((text) => text.trim()).join('\n\n');
}
