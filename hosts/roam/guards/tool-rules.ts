// What the gate does with each Pi Roam tool, by its exact name. Reviewed against the source of Pi Roam 1.12.0; a test
// compares the names with the tools a real session offers. A tool that is not listed here asks.
//
// "Harmless" means: it only reads what the agents' own role already shows them, or it adds to content people see
// inside Pi Roam. It runs no code, reaches nothing outside, and changes no access, setting, instruction or plugin.

export type ToolRule =
  /** The kit's guard scripts decide. */
  | { readonly kind: 'guard' }
  /** Runs without a check. */
  | { readonly kind: 'allow'; readonly why: string }
  /** Runs without a person once the kit's own check found no secret in its question. */
  | { readonly kind: 'question' }
  /** Never runs, whoever would approve it. */
  | { readonly kind: 'refuse'; readonly why: string }
  /** A person decides. */
  | { readonly kind: 'ask'; readonly why: string }
  /** Runs without a check on the machine Pi Roam runs on, and never on any other. */
  | { readonly kind: 'place'; readonly why: string }
  /** Runs without a check for a thing of a `PASSIVE_KINDS` kind; for any other a person decides. */
  | { readonly kind: 'thing'; readonly why: string };

/** The tools whose calls the kit's guard scripts check. */
export const GUARDED_TOOLS = ['read', 'write', 'edit', 'bash'] as const;
export type GuardedTool = (typeof GUARDED_TOOLS)[number];

export const isGuarded = (name: string): name is GuardedTool => (GUARDED_TOOLS as readonly string[]).includes(name);

const SWITCHES = 'reads which switches a setting has off';

/** Harmless tools, each with the reason it needs no check. */
export const HARMLESS: Readonly<Record<string, string>> = {
  // The agent's own run.
  codemode: 'runs a script without files, network or processes; every tool the script calls passes this gate by itself',
  handoff: "restarts the agent's own context with its own text",
  reply: "gives a one-shot subagent's result to the agent that started it",
  pi__context__tools__search: 'searches this conversation',
  pi__context__tools__read: 'reads this conversation',

  // The kit's own.
  locbt__kit__routing__route: 'writes down how the agent understands the current request; it allows nothing that would ask otherwise unless the words themselves name it',

  // Subagents: every tool they call passes this gate too.
  pi__subagents__tools__send: 'messages a subagent of this session',
  pi__subagents__tools__answer: "reads a subagent's last answer",
  pi__subagents__tools__stop: 'stops a subagent of this session',
  pi__subagents__tools__list: "lists this session's subagents",

  // Places and things.
  pi__things__workspace__things: 'lists things the agents may see',
  pi__things__workspace__workspaces: 'lists places the agents have a role in',
  pi__things__workspace__rename: 'changes a name, which can be changed back',
  pi__things__workspace__archived: 'lists archived places',
  pi__things__workspace__preview_move: 'says what a move would change and moves nothing',
  pi__things__workspace__preview_private: 'says who would lose access and changes nothing',
  pi__things__workspace__preview_invite: 'says what an invited person would reach and invites nobody',
  pi__things__workspace__roles: 'reads who has a role at a place',
  pi__things__workspace__candidates: 'reads who could get a role at a place',
  pi__things__workspace__groups: 'reads the groups of a place',
  pi__things__workspace__group: 'reads the members of a group',
  pi__things__workspace__ask: 'asks a person a question; the answer changes nothing by itself',
  // Of the optional plugin `locbt.ask-user`.
  locbt__ask_user__ask: 'asks a person questions; the answer changes nothing by itself',
  locbt__ask_user__answer: "reads the answer to this session's own question; it can never give one",
  pi__things__workspace__requests: "reads this session's own questions",
  pi__things__workspace__withdraw: "closes this session's own question; it can never answer one",
  pi__things__workspace__request_schema: 'reads the form of a request',
  pi__things__workspace__drop_elevation: 'gives up rights',

  // Content people see in Pi Roam. What replaces or erases other people's content asks: there are no versions.
  pi__markdown_documents__document__make: 'makes a new text document',
  pi__markdown_documents__document__read: 'reads a document',
  pi__markdown_documents__document__edit: 'replaces exact passages of a document the agents may write',
  pi__canvas__board__make: 'makes an empty drawing board',
  pi__canvas__board__view: 'shows a drawing board',
  pi__canvas__board__read: 'reads a drawing board',
  pi__canvas__board__draw: 'adds shapes to a drawing board',
  pi__html_widgets__widget__read: "reads a widget's page",
  pi__html_widgets__widget__state: "reads a widget's data",
  pi__html_widgets__widget__errors: "reads a widget's errors",
  pi__html_widgets__widget__frames: 'reads who has a widget open',
  pi__vcs__tools__comments: "reads this session's review comments",
  pi__vcs__tools__comment: 'adds a review comment, which changes no file',
  pi__vcs__tools__reply: 'replies to a review comment',
  pi__vcs__tools__resolve: 'marks a review comment resolved, or open again',

  // Documentation, models and state, read only.
  pi__docs__tools__list: "lists Pi Roam's and the plugins' documentation",
  pi__docs__tools__read: 'reads one of those documents by its id, never a file path',
  pi__providers__model_provider__models: 'lists the models on offer',
  pi__model_tools__tools__models: 'lists the image and classifier models on offer',
  pi__agent_to_agent__messages__list: 'lists the sessions this one may write to',
  pi__agent_to_agent__messages__answer: "reads another session's answers where the agents may",
  pi__ports__forwards__list: 'lists the forwarded ports',
  pi__control__plugins__list: 'lists the plugins and their state',
  pi__control__plugins__sources: 'lists where plugins come from',
  pi__control__plugins__config: "reads Pi Roam's settings, with values that may be secret left out by Pi Roam",
  pi__control__plugins__errors: 'reads the errors of open pages',
  pi__sessions__session__config: "reads a session's settings",
  pi__sessions__defaults__config: 'reads what new sessions start with',
  pi__public_address__address__config: 'reads the host names Pi Roam answers to',
  pi__prompt__instructions__read: 'reads instructions the agents already follow',
  pi__prompt__agents_files__config: SWITCHES,
  pi__prompt__skills__config: SWITCHES,
  pi__prompt__templates__config: SWITCHES,
  pi__mcp__files__config: SWITCHES,
  pi__agent_to_agent__messages__config: SWITCHES,
  pi__context__tools__config: SWITCHES,
  pi__control__tools__config: SWITCHES,
  pi__docs__tools__config: SWITCHES,
  pi__harness__codemode__config: SWITCHES,
  pi__harness__places__config: SWITCHES,
  pi__model_tools__tools__config: SWITCHES,
  pi__ports__forwards__config: SWITCHES,
  pi__subagents__tools__config: SWITCHES,
  pi__tools__coding__config: SWITCHES,
  pi__vcs__tools__config: SWITCHES,
};

/**
 * The web search of the optional plugin `locbt.web-search`. It reaches outside, and the owner wants it without a card for
 * each search. So the gate looks at the question itself, with the kit's code, and locks the tool: it runs once, with
 * exactly the checked question. Nothing of it runs on a machine, so it does not matter where the agent works.
 *
 * This says nothing about the plugin's own code, which could send anything. Neither would a card for each search: code in
 * Pi Roam reads the session and reaches the network without any tool call. What protects there is the question before
 * plugin code runs (`PLUGINS` below), and where approvals are automatic nobody is asked that. For the same reason nobody
 * looks whose tool has this name.
 *
 * The plugin's tool can be used only while a gate locks this name and opens it. So the name stays in `FENCED_TOOLS` only
 * as long as the gate checks the question.
 */
export const WEB_SEARCH = 'locbt__web_search__search';

/**
 * Puts a file into a web page, from the optional plugin `rolandkakonyi.browser`. The page's own code can read the file and
 * send it anywhere, so a file that may hold secrets is refused before anybody is asked: "Approve automatically" would say yes.
 */
export const BROWSER_UPLOAD = 'rolandkakonyi__browser__tools__upload';

const HERE = 'agents work only on the machine Pi Roam runs on, because the kit cannot check their calls on another one. Leave `machine` out';

/** Tools whose arguments decide, each with the reason it asks or is refused. */
export const DEPENDS: Readonly<Record<string, Extract<ToolRule, { readonly kind: 'place' | 'thing' }>>> = {
  pi__subagents__tools__spawn: { kind: 'place', why: HERE },
  pi__subagents__tools__update: { kind: 'place', why: HERE },
  // The page of a thing opens by itself for everybody who looks at the session.
  pi__things__workspace__open: { kind: 'thing', why: 'it opens a page for everybody in this session that may run code or change settings' },
};

/** Kinds of things whose page only shows what people wrote or what agents said. */
export const PASSIVE_KINDS: ReadonlySet<string> = new Set(['pi.markdown-documents.document', 'pi.canvas.board', 'pi.sessions.agent']);

const PLUGINS = "changes which code runs in Pi Roam, with access to all of this Pi's data";
const MCP = 'can start a program or change which outside tools the agents get';
const ACCESS = 'changes who can reach what';
const SETTINGS = "changes Pi Roam's settings for the agents";

/**
 * Reviewed tools that ask, each with the reason a person reads. A tool that is on no list asks too. A person decides on
 * exactly the arguments of the call. Some of these tools take a name and look up what has it only while they run; the
 * question therefore shows the ids in the arguments, and what had them when it was asked.
 */
export const ASKS: Readonly<Record<string, string>> = {
  pi__control__plugins__install: PLUGINS,
  pi__control__plugins__new: PLUGINS,
  pi__control__plugins__update: PLUGINS,
  pi__control__plugins__retry: PLUGINS,
  pi__control__plugins__remove: PLUGINS,
  pi__control__plugins__switch: PLUGINS,
  pi__control__plugins__apply: "runs all plugin code that changed since the last time, with access to all of this Pi's data",
  pi__control__plugins__restart: "restarts Pi Roam and everybody's sessions, and runs all plugin code that changed",
  pi__control__plugins__check_updates: 'makes the server contact every plugin source',
  pi__control__tools__make: SETTINGS,
  pi__control__tools__switch: SETTINGS,
  pi__mcp__server__make: MCP,
  pi__mcp__server__configure: MCP,
  pi__mcp__server__reconnect: MCP,
  pi__mcp__server__config: "shows a server's start command, which may hold a secret",
  pi__mcp__files__make: MCP,
  pi__mcp__files__configure: MCP,
  pi__providers__model_provider__config: "shows a provider's headers, which may hold a secret",
  pi__providers__model_provider__configure: 'changes where model requests and their content go',
  pi__public_address__address__configure: 'changes the addresses Pi Roam answers to',
  pi__ports__forwards__open: 'can open a port of the machine to anyone',
  pi__things__workspace__ask_elevation: 'asks for administrator rights',
  pi__things__workspace__request: 'asks a person to make something the agents may not make themselves',
  pi__things__workspace__invite: ACCESS,
  pi__things__workspace__invites: 'shows invite links',
  pi__things__workspace__invite_link: 'shows an invite link, which lets anyone in who has it',
  pi__things__workspace__set_role: ACCESS,
  pi__things__workspace__set_role_extra: ACCESS,
  pi__things__workspace__unset_role: ACCESS,
  pi__things__workspace__set_private: ACCESS,
  pi__things__workspace__add_member: ACCESS,
  pi__things__workspace__remove_member: ACCESS,
  pi__things__workspace__move: ACCESS,
  pi__things__workspace__remove: 'deletes for good',
  pi__prompt__instructions__write: 'changes the instructions agents follow',
  pi__tools__coding__make: SETTINGS,
  pi__tools__coding__switch: SETTINGS,
  pi__tools__coding__configure: SETTINGS,
  pi__sessions__session__configure: "changes a session's model, folder, thinking level or who can see it",
  pi__sessions__session__make: 'starts another session',
  pi__sessions__session__archive: 'ends this session until a person restores it',
  pi__sessions__defaults__make: SETTINGS,
  pi__sessions__defaults__configure: SETTINGS,
  pi__coding__project__make: 'makes a project with a folder of its own',
  pi__context__tools__make: SETTINGS,
  pi__context__tools__switch: SETTINGS,
  pi__context__tools__configure: SETTINGS,
  pi__docs__tools__make: SETTINGS,
  pi__docs__tools__switch: SETTINGS,
  pi__harness__codemode__make: SETTINGS,
  pi__harness__codemode__switch: SETTINGS,
  pi__harness__codemode__configure: SETTINGS,
  pi__harness__places__make: SETTINGS,
  pi__harness__places__switch: SETTINGS,
  pi__model_tools__tools__make: SETTINGS,
  pi__model_tools__tools__switch: SETTINGS,
  pi__ports__forwards__make: SETTINGS,
  pi__ports__forwards__switch: SETTINGS,
  pi__subagents__tools__make: SETTINGS,
  pi__subagents__tools__switch: SETTINGS,
  pi__vcs__tools__make: SETTINGS,
  pi__vcs__tools__switch: SETTINGS,
  pi__agent_to_agent__messages__make: SETTINGS,
  pi__agent_to_agent__messages__switch: SETTINGS,
  pi__prompt__agents_files__make: SETTINGS,
  pi__prompt__agents_files__configure: SETTINGS,
  pi__prompt__instructions__make: 'changes the instructions agents follow',
  pi__prompt__skills__make: SETTINGS,
  pi__prompt__skills__configure: SETTINGS,
  pi__prompt__templates__make: SETTINGS,
  pi__prompt__templates__configure: SETTINGS,
  pi__things__workspace__archive: 'ends the work of a place and everything in it until it is restored',
  pi__things__workspace__restore: 'starts the work of an archived place again',
  pi__things__workspace__hide: SETTINGS,
  pi__things__workspace__show_things: SETTINGS,
  pi__things__workspace__make_group: ACCESS,
  pi__things__workspace__rename_group: ACCESS,
  pi__things__workspace__remove_group: ACCESS,
  pi__things__workspace__revoke_invite: ACCESS,

  // Other sessions, other people and what they made.
  pi__agent_to_agent__messages__send: 'makes the agents of another session work',
  pi__agent_to_agent__messages__stop: 'stops the agents of another session',
  pi__agent_to_agent__messages__inbox: 'can change who may write to a session',
  pi__markdown_documents__document__write: 'replaces a whole document, which has no earlier versions',
  pi__canvas__board__change: "changes anybody's drawing",
  pi__canvas__board__erase: "erases anybody's drawing",
  pi__html_widgets__widget__make: "makes a page whose code runs in people's browsers",
  pi__html_widgets__widget__write: "changes code that runs in people's browsers",
  pi__html_widgets__widget__edit: "changes code that runs in people's browsers",
  pi__html_widgets__widget__run: "runs code in a person's browser",
  pi__html_widgets__widget__change_state: "changes a widget's data for everyone",
  pi__mcp__server__ask_sign_in: 'asks a person to sign in to an outside service',
  pi__model_tools__tools__classify: 'sends content to another model, which may cost money',
  pi__model_tools__tools__generate_images: 'sends content to an image model, which may cost money',
  pi__ports__forwards__close: 'closes an address somebody may be using',
};

/** The tools that run only as they were checked or approved, and once: all that ask, and those whose arguments decide. */
export const FENCED_TOOLS: readonly string[] = [...GUARDED_TOOLS, WEB_SEARCH, BROWSER_UPLOAD, ...Object.keys(ASKS), ...Object.keys(DEPENDS)];

/**
 * The one tool that has to run twice: the restart it asks for cuts it off, and the second run only answers, because it
 * finds a server that started later. The gate sees to it that the second run does no more than that.
 */
export const RUNS_AGAIN = 'pi__control__plugins__restart';

/** Every tool of the agents' terminals: typed text cannot be checked, and `bash` does what they are for. */
const TERMINALS = 'pi__terminals__';

export function toolRule(name: string): ToolRule {
  if (isGuarded(name)) return { kind: 'guard' };
  if (name === WEB_SEARCH) return { kind: 'question' };
  if (name === BROWSER_UPLOAD) return { kind: 'ask', why: 'it puts a file into a web page, which can send it anywhere' };
  if (name.startsWith(TERMINALS)) {
    return { kind: 'refuse', why: 'terminals are for people only, because what is typed into one cannot be checked. Use bash' };
  }
  // `Object.hasOwn`: a tool may be named like a property every object has.
  if (Object.hasOwn(HARMLESS, name)) return { kind: 'allow', why: HARMLESS[name]! };
  if (Object.hasOwn(DEPENDS, name)) return DEPENDS[name]!;
  if (Object.hasOwn(ASKS, name)) return { kind: 'ask', why: `it ${ASKS[name]}` };
  return { kind: 'ask', why: 'it is not on the list of reviewed tools' };
}
