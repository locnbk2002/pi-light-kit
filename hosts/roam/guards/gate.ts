// The gate: a hook before every tool call of a session's agents (direct, from a script, from a subagent), and a wrapper
// around the four guarded tools and all that ask, which lets only a checked call run, and once.
//
// Why the wrapper: Pi Roam looks up a call's folder and machine again after the hook, so a session moved in between
// would run a checked command somewhere else, and a later plugin's hook could still change the command, also in the very
// object this hook saw. The hook therefore leaves a permit for the call: a copy of the arguments, the place and that
// place's environment. The wrapper runs the tool with exactly those, and refuses without a permit or when the call, the
// place or the file its path leads to is no longer the same. That look comes last, after everything the server is asked,
// and the tool opens the place that was looked at without following the links again. Between the two stays an instant in
// which another program could still swap a folder for a link: Pi Roam's tools take a path, not an open file.
// The other tools get their approved arguments; what they look up by a name while they run is their own affair, but for
// plugin code: a yes to run it holds for the code the question named. The same goes for the text of a `pi.json` a call
// changes. Both are looked at again when an answer arrives and directly before the run. `read` changes nothing, so it is
// the one guarded tool that does without the server's list of plugins.
//
// What a person allowed for the whole session answers an ordinary question of a guarded tool, after every check, and only
// while the server says that it covers this call: asked here, and again directly before the run. For a command that is
// high-risk only because nobody can tell what it does, the owner can allow exactly that command.
//
// The owner's own words can answer a high-risk question too, when they plainly name the call: the approvals say so, and the
// words are used up as the last thing before the run, after the look at the place: a call that is refused then or fails has
// used them all the same. Nothing but this machine is asked after the look at the refuse switch, so a message that comes
// until then still counts.
//
// Where the owner switched "Approve automatically" on, the approvals say yes without asking anybody. Every check stays, and
// what is refused stays refused.
//
// Before all of that, and again directly before any of these tools runs, the gate asks whether the owner switched every
// call off. No answer from the server blocks.

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Context, JsonObject } from '@earendil-works/pi-roam/v1';
import { conversationKey, type Location } from '@earendil-works/pi-roam/v1/harness';
import {
  type ConversationId, defineExtension, type ExecutionEnv, type Extension, type HookApi, hook, type TaskId,
  type ToolExecutionResult, type ToolHookCall, ToolTask, type Wrap,
} from '@earendil-works/pi-roam/v1/worker';
import type { OpenHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import type { CoveredCall } from '../approvals/contract.ts';
import type { Approvals, HookAnswer, Lasting, Question, SpokenYes } from './approvals.ts';
import { within } from './deadline.ts';
import { guardRunner, type Limits, LIMITS, type StartProcess } from './guard-process.ts';
import { messageOf, type Outcome, PRIVACY, runGuards } from './guard-scripts.ts';
import type { Identified } from './identify.ts';
import { type Installation, onThisMachine } from './installation.ts';
import { type Kit, ONLY_A_PERSON, textsIn, toolChangesKit } from './kit-itself.ts';
import { fullPath, openedPath } from './opened-path.ts';
import { codeToRun, type ReadPluginList } from './plugin-code.ts';
import { type QuestionCheck, searchProblem, withCheckedQuestion } from './question-check.ts';
import { contentOf, isWithin, type Places, placeSeen, pluginFolders, realPlace, settingsCommand, settingsFile } from './roam-settings.ts';
import { checkRules } from './rules/check.ts';
import { DOTENV, namesSecretFile, RISKS, toolRisks } from './rules/risks.ts';
import { missingParts, PROBE, probeAnswer } from './self-check.ts';
import { onlyUnclear } from './rules/unclear.ts';
import { mayCover, sessionCover } from './session-cover.ts';
import { BROWSER_UPLOAD, FENCED_TOOLS, type GuardedTool, isGuarded, PASSIVE_KINDS, RUNS_AGAIN, toolRule, WEB_SEARCH } from './tool-rules.ts';

export type GateOptions = {
  /** The extension's name. */
  readonly name: string;
  readonly session: string;
  /** The session's harness once it is open: where a conversation works, and the environment there. */
  readonly harness: () => Pick<OpenHarness, 'location' | 'env'> | undefined;
  readonly startProcess: StartProcess;
  /** Node and the kit on the machine of this worker. */
  readonly own: Omit<Installation, 'home'>;
  /** The folders this Pi keeps its settings, data and logs in. */
  readonly piFolders: readonly string[];
  /** What the agents name by an id; `undefined` when it is not known. */
  readonly identify: (id: unknown, context: Context) => Promise<Identified | undefined>;
  /** Which plugins there are, from Pi Roam's server. */
  readonly plugins: ReadPluginList;
  /** When Pi Roam's server started. */
  readonly serverStart: (context: Context) => Promise<number>;
  /** Why every call is refused now; `undefined` when none is. */
  readonly refusal: (context: Context) => Promise<string | undefined>;
  readonly approvals: Approvals;
  /** The kit's check of what a web search may send. */
  readonly checkQuestion: QuestionCheck;
  /** Writes down that a call of this tool runs because of an earlier yes; never fails. */
  readonly logEarlier: (tool: string) => Promise<void>;
  readonly limits?: Limits;
  /** Where the calls on their way are kept: a map of its own by default. */
  readonly calls?: Map<TaskId, OpenCall>;
};

type GateSleep = NonNullable<NonNullable<HookAnswer>['sleep']>;

/** What a yes was given for besides the arguments: it holds only while this stays the same. */
type Basis = {
  /** Its name, for a call that comes too late. */
  readonly name: string;
  readonly digest: string;
  /** The digest as it is now. */
  readonly now: (context: Context) => Promise<string>;
};

/** What a checked call may run with. The arguments are a copy nobody can change. */
type Permit = {
  readonly arguments: JsonObject;
  readonly basis?: Basis;
  /** Where the conversation worked when it was checked, whatever the tool is. */
  readonly location: Location | undefined;
  /** For a call that runs because of a yes for the whole session: what that yes has to cover. */
  readonly session?: Lasting & { readonly call: CoveredCall };
  /** For a call that runs because of the owner's own words. */
  readonly spoken?: SpokenYes;
  /** Plugin folders for which one yes holds until the session ends, once the call runs. */
  readonly folders?: readonly string[];
  /** For a guarded tool. */
  readonly place?: {
    readonly env: ExecutionEnv;
    /** Where the path of a file tool leads, links followed; `undefined` for `bash`. */
    readonly target: string | undefined;
    /** Where the folder of a `bash` leads, links followed; `undefined` for the others, whose `target` says it all. */
    readonly folder: string | undefined;
    /** What the kit protects, from Pi Roam's server. */
    readonly protects: (context: Context) => Promise<Places>;
  };
};

/** A call from its check until its result, with the remarks its result will carry. */
export type OpenCall = {
  permit?: Permit;
  /** Whether a person allowed it: this call alone, or by a yes for the whole session. */
  approved?: 'once' | Lasting;
  /** The owner's own words that allowed it. */
  spoken?: SpokenYes;
  readonly remarks: Set<string>;
};

/** What a question says about a call, besides the call itself. */
type About = Pick<Question, 'reasons' | 'risks' | 'path' | 'target' | 'folder' | 'code' | 'cover' | 'secret'>;

/** What the check of a guarded call found: it may not run, or it may, once a person allowed it if there are `reasons`. */
type Checked =
  | { readonly block: string }
  | {
    readonly permit: Permit;
    /** Whether the arguments are other ones than the call's. */
    readonly changed: boolean;
    readonly about: About;
    readonly remarks: readonly string[];
  };

/** How many different remarks one call's result carries at most. */
const MAX_REMARKS = 16;

/** The ids Pi Roam gives to things and places, and how many of one call are looked up for a question. */
const ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const MAX_THINGS = 8;

/** The memo that keeps what the first question of a call was about while the call waits. */
const ASKED_ABOUT = 'locbt.kit.asked-about';

/** The memo that keeps the start of the server which a person allowed to restart. */
const ALLOWED_TO_RESTART = 'locbt.kit.allowed-to-restart';

/** The reasons in a remark: the model reads it with every such result. */
const shortened = (text: string) => (text.length > 300 ? `${text.slice(0, 300)}…` : text);

const digestOf = (text: string) => createHash('sha256').update(text).digest('hex');

export function gateExtension(options: GateOptions): Extension {
  const { calls = new Map<TaskId, OpenCall>(), limits = LIMITS, session, startProcess: start, own, piFolders } = options;
  const kit: Kit = { folder: own.kit, requires: own.requires, updatedByPi: piFolders.some((folder) => isWithin(own.kit, folder)) };
  /** Plugin folders in which a person let this session change files. */
  const allowedFolders = new Set<string>();
  const remark = (call: OpenCall | undefined, texts: Iterable<string>) => {
    for (const text of texts) if (call !== undefined && call.remarks.size < MAX_REMARKS) call.remarks.add(text);
  };

  /** Where `conversation` works now, if anywhere. */
  const locationOf = async (conversation: ConversationId, context: Context) =>
    (await options.harness()?.location(conversationKey(conversation), context)) ?? undefined;

  /** Asks the approvals: the only way past an "ask". They get copies, so nothing they do changes the call. */
  const ask = async (
    question: { readonly call: ToolHookCall; readonly permit: Permit; readonly about: About },
    open: OpenCall,
    api: HookApi,
    context: Context,
  ): Promise<HookAnswer> => {
    const { call, permit: { arguments: args, basis, location }, about } = question;
    const { reasons } = about;
    if (basis !== undefined && (await within(limits.answerMs, context, (limited) => api.memo(ASKED_ABOUT, basis.digest, limited))) !== basis.digest) {
      return { block: `${call.name} did not run: ${basis.name} changed while the question waited. Make the call again, which asks a new one.` };
    }
    const copy = { call: { ...call, arguments: frozenCopy(call.arguments) }, arguments: frozenCopy(args), location, ...about, basis: basis?.digest };
    let things: readonly Identified[] = [];
    try {
      const ids = [...new Set(textsIn(args).filter((text) => ID.test(text)))].slice(0, MAX_THINGS);
      things = await within(limits.answerMs, context, async (limited) =>
        (await Promise.all(ids.map((id) => options.identify(id, limited)))).filter((thing) => thing !== undefined));
    } catch {
      // Without the names the person still reads the ids.
      context.abortSignal?.throwIfAborted();
    }
    const no = (why: string): HookAnswer => ({ block: `${call.name} did not run: it needs a person's approval because ${reasons.join('; and because ')}, and ${why}.` });
    try {
      const decision = await within(limits.answerMs, context, (limited) => options.approvals.decide({ ...copy, things }, api, limited), 'looking up the answer');
      const answer = understood(decision);
      // Only a whole decision that this gate knows lets a call run or wait.
      if (answer !== 'run') return answer ?? no('the answer was not understood');
      const { session: lasting, spoken, automatic } = fieldsOf(decision);
      if (spoken !== undefined && (typeof spoken !== 'function' || !isGuarded(call.name))) return no('the answer was not understood');
      if (lasting !== undefined && (!isLasting(lasting) || about.cover === undefined)) return no('the answer was not understood');
      open.approved = lasting ?? 'once';
      if (spoken !== undefined) open.spoken = spoken as SpokenYes;
      if (automatic === true) remark(open, [`Nobody was asked about this ${call.name}, because approvals are automatic here. It would have asked because ${shortened(reasons.join('; and because '))}.`]);
      return undefined;
    } catch (error) {
      context.abortSignal?.throwIfAborted();
      return no(`the answer could not be looked up: ${messageOf(error)}`);
    }
  };

  /** The answer to the probe: that this gate runs, and what of it the calling agent has. */
  const probe = (api: HookApi, context: Context): Promise<HookAnswer> =>
    within(limits.callMs, context, async (limited) => {
      const [{ extensions }, list] = await Promise.all([api.agent(limited), within(limits.answerMs, limited, (soon) => options.plugins(undefined, soon)).catch(() => undefined)]);
      context.abortSignal?.throwIfAborted();
      const missing = [...missingParts(extensions, options.name), ...(list === undefined ? ["the server's list of plugins"] : [])];
      return { block: probeAnswer(options.own.version, missing) };
    }, 'the self-check');

  /**
   * Whether `location`, as `spawn` and `update` take it, stays on this machine, by the machine's own id: a name can
   * change, and several machines may share one. A folder alone passes. It means the machine an agent works on already,
   * which is another one only where a person placed that agent, and there the four tools do not run anyway.
   */
  const staysHere = async (location: unknown, context: Context): Promise<boolean> => {
    if (location === undefined || location === null) return true;
    if (typeof location !== 'object') return false;
    const { machine } = fieldsOf(location);
    if (machine === undefined) return true;
    if (typeof machine !== 'string') return false;
    const env = await options.harness()?.env({ machine, folder: '/' } as Location, context);
    return env !== undefined && onThisMachine(env);
  };

  const placesOf = async ({ home, kit: folder, requires }: Installation, context: Context): Promise<Places> => {
    const { plugins, sources } = await options.plugins(undefined, context);
    const own = await realPlace(folder, context);
    const running = await Promise.all(plugins.filter(({ on }) => on).map(async (one) => ({ name: one.name, folder: await realPlace(one.folder, context) })));
    const waiting = sources.filter(({ waits, inFile }) => waits && inFile).map(({ label }) => label);
    return { home, kit: folder, requires, pi: piFolders, running: running.filter((one) => one.folder !== own), waiting };
  };

  /** Everything between a call of a guarded tool and the question whether it may run. */
  const check = async (tool: GuardedTool, call: ToolHookCall, api: HookApi, context: Context): Promise<Checked> => {
    const no = (why: string): Checked => ({ block: `${tool} did not run: ${why}.` });
    const called = frozenCopy(call.arguments);
    try {
      return await within(limits.callMs, context, async (limited, left) => {
        const location = await locationOf(api.conversationId, limited);
        const env = location === undefined ? undefined : await options.harness()?.env(location, limited);
        if (location === undefined || env === undefined) return no('there is no machine to check it on');
        if (!onThisMachine(env)) {
          return no('agents work only on the machine Pi Roam runs on, because the kit cannot check their calls on another one');
        }
        const at: Installation = { ...options.own, home: await fullPath(env, '~', limited) };
        const given = await asOpened(tool, called, env, limited);
        const outcome = await runGuards(
          { tool, id: call.id, arguments: given, session, cwd: env.cwd },
          guardRunner({ start, env, at, session, guardMs: limits.guardMs, left }, limited),
          () => context.abortSignal?.throwIfAborted(),
        );
        if (outcome.verdict === 'block') return { block: withRemarks(outcome) };
        const args = frozenCopy(outcome.arguments ?? given);
        const target = await targetOf(tool, args, env, limited);
        const folder = await folderOf(tool, env, limited);
        const protects = (soon: Context) => placesOf(at, soon);
        const placesNow = () => protects(limited);
        const { findings, content } = await settingsFindings(tool, args, target, env, placesNow, limited);
        const path = tool === 'bash' ? undefined : await fullPath(env, String(args.path), limited);
        const pluginsIn = pluginFolders({ home: at.home, pi: piFolders });
        const ruled = await checkRules({ tool, arguments: args, path, env, home: at.home, kit: at.kit, pluginsIn, allowed: [...allowedFolders] }, limited);
        const refused = findings.filter((one) => one.refused !== undefined);
        if (refused.length > 0) return no(`it ${refused.map(({ what }) => what).join('; and it ')}. ${[...new Set(refused.map((one) => one.refused))].join('. ')}`);
        if (ruled.verdict === 'deny') return no(`${ruled.reasons.join('; and ')}. No approval opens this. Do not try another way`);
        const asks = findings.filter(({ folder }) => folder === undefined || !allowedFolders.has(folder));
        const basis = content === undefined || target === undefined ? undefined : {
          name: String(args.path),
          digest: digestOf(content),
          // A source from that file that waits by now would run through the change: no digest, and a new call says why.
          now: async (soon: Context) => ((await placesOf(at, soon)).waiting?.length ? '' : digestOf(await contentOf(target))),
        };
        // Only a question of the rules alone, without any risk but doubt: what the guards or Pi Roam's settings ask is asked each time.
        const mayLast = ruled.verdict === 'ask' && onlyUnclear(ruled.risks) && outcome.verdict === 'allow' && findings.length === 0 && basis === undefined;
        const cover = !mayLast || ruled.kinds === undefined ? undefined
          : await sessionCover({ tool, arguments: args, folder: folder ?? env.cwd, location, target, kinds: ruled.kinds, ownerOnly: ruled.risks.length > 0 }, placesNow, limited);
        return {
          permit: { arguments: args, location, folders: asks.flatMap(({ folder }) => folder ?? []), place: { env, target, folder, protects }, ...(basis === undefined ? {} : { basis }) },
          changed: !isDeepStrictEqual(args, called),
          about: {
            // The privacy guard's own question names the file already.
            reasons: [
              ...(outcome.verdict === 'ask' ? [outcome.reason] : []), ...asks.map(({ what }) => `it ${what}`),
              ...ruled.reasons.filter((reason) => outcome.verdict !== 'ask' || reason !== DOTENV),
            ],
            risks: [...new Set([
              ...(outcome.verdict === 'ask' ? [RISKS.credentials] : []), ...asks.map(({ folder }) => (folder === undefined ? RISKS.settings : RISKS.plugins)), ...ruled.risks,
            ])],
            ...(path === undefined ? {} : { path }),
            ...(target === undefined ? {} : { target }),
            ...(folder === undefined ? {} : { folder }),
            ...(cover === undefined ? {} : { cover }),
            ...(outcome.verdict === 'ask' || ruled.reasons.some(namesSecretFile) ? { secret: true } : {}),
          },
          remarks: outcome.warnings,
        };
      });
    } catch (error) {
      context.abortSignal?.throwIfAborted();
      return no(messageOf(error));
    }
  };

  /**
   * Why a file may not go into a web page; `undefined` when it may. Both names count, the one in the call and the one its
   * links lead to: the browser follows them.
   */
  const uploadProblem = (call: ToolHookCall, api: HookApi, context: Context): Promise<string | undefined> =>
    within(limits.callMs, context, async (limited, left) => {
      const { path: given } = call.arguments;
      if (typeof given !== 'string' || given === '') return 'it names no file';
      const location = await locationOf(api.conversationId, limited);
      const env = location === undefined ? undefined : await options.harness()?.env(location, limited);
      if (env === undefined || !onThisMachine(env)) return 'the kit can check files only on the machine Pi Roam runs on';
      const at: Installation = { ...options.own, home: await fullPath(env, '~', limited) };
      const run = guardRunner({ start, env, at, session, guardMs: limits.guardMs, left }, limited);
      // As the browser finds it: below the working folder, without `~` and addresses.
      const written = resolve(env.cwd, given);
      for (const path of new Set([written, await realPlace(written, limited)])) {
        const args = { path };
        const outcome = await runGuards(
          { tool: 'read', id: call.id, arguments: args, session, cwd: env.cwd }, run, () => context.abortSignal?.throwIfAborted(), [PRIVACY],
        );
        const ruled = await checkRules({ tool: 'read', arguments: args, path, env, home: at.home, kit: at.kit }, limited);
        if (outcome.verdict === 'ask' || ruled.reasons.some(namesSecretFile)) return 'the file may hold secrets, and a web page can send it anywhere';
        if (outcome.verdict === 'block') return outcome.reason;
        if (ruled.verdict === 'deny') return ruled.reasons.join('; and ');
      }
      return undefined;
    });

  const guard = async (tool: GuardedTool, call: ToolHookCall, open: OpenCall, api: HookApi, context: Context): Promise<HookAnswer> => {
    const checked = await check(tool, call, api, context);
    if ('block' in checked) return checked;
    const { permit, changed, about, remarks } = checked;
    if (about.reasons.length > 0) {
      const decision = await ask({ call, permit, about }, open, api, context);
      if (decision !== undefined) return decision;
    }
    remark(open, remarks);
    const given = open.approved;
    open.permit = {
      ...permit,
      ...(about.cover !== undefined && typeof given === 'object' ? { session: { ...given, call: about.cover.call } } : {}),
      ...(open.spoken === undefined ? {} : { spoken: open.spoken }),
    };
    return changed ? { arguments: plain(permit.arguments) } : undefined;
  };

  const decide = async (call: ToolHookCall, open: OpenCall, api: HookApi, context: Context): Promise<HookAnswer> => {
    const rule = toolRule(call.name);
    if (rule.kind === 'allow') return undefined;
    if (rule.kind === 'refuse') return { block: `${call.name} is switched off for agents: ${rule.why}.` };
    if (call.name === 'bash' && call.arguments.command === PROBE) return probe(api, context);
    if (rule.kind === 'guard') return guard(call.name as GuardedTool, call, open, api, context);
    const args = frozenCopy(call.arguments);
    if (rule.kind === 'question') {
      const problem = searchProblem(args, options.checkQuestion);
      if (problem !== undefined) return { block: `${call.name} did not run. ${problem}` };
      open.permit = { arguments: args, location: await within(limits.callMs, context, (limited) => locationOf(api.conversationId, limited)) };
      return undefined;
    }
    if (call.name === BROWSER_UPLOAD) {
      const problem = await uploadProblem(call, api, context);
      if (problem !== undefined) return { block: `${call.name} did not run: ${problem}. No approval opens this. Do not try another way.` };
    }
    const home = homedir();
    const folders = pluginFolders({ home, pi: piFolders });
    const found = await within(limits.callMs, context, async (limited) => {
      const harmless = async () => ({ permit: { arguments: args, location: await locationOf(api.conversationId, limited) } });
      if (rule.kind === 'place') return (await staysHere(args.location, limited)) ? harmless() : { no: rule.why };
      if (rule.kind === 'thing' && PASSIVE_KINDS.has((await options.identify(args.thing, limited))?.kind ?? '')) return harmless();
      if (await toolChangesKit(call.name, args, kit)) return { no: `it would switch off, remove or replace the guards of pi-light-kit. ${ONLY_A_PERSON}` };
      const run = (soon: Context) => codeToRun(call.name, args, folders, home, options.plugins, soon);
      const [location, code] = await Promise.all([locationOf(api.conversationId, limited), run(limited)]);
      if (code !== undefined && 'refused' in code) return { no: code.refused };
      const now = async (soon: Context) => {
        const later = await run(soon);
        if (later !== undefined && 'refused' in later) throw new Error(`${call.name} did not run: ${later.refused}.`);
        return later?.digest ?? '';
      };
      const basis: Basis | undefined = code && { name: 'the plugin code', digest: code.digest, now };
      const about: About = {
        reasons: [code?.what === undefined ? rule.why : `${rule.why}: ${code.what}`],
        risks: toolRisks(call.name),
        ...(code === undefined || code.plugins.length === 0 ? {} : { code: { why: rule.why, plugins: code.plugins } }),
      };
      return { permit: { arguments: args, location, ...(basis === undefined ? {} : { basis }) }, about };
    });
    if ('no' in found) return { block: `${call.name} did not run: ${found.no}.` };
    const { permit } = found;
    if (!('about' in found)) {
      open.permit = permit;
      return undefined;
    }
    const decision = await ask({ call, permit, about: found.about }, open, api, context);
    if (decision !== undefined) return decision;
    if (call.name === RUNS_AGAIN) {
      await within(limits.answerMs, context, async (limited) => api.memo(ALLOWED_TO_RESTART, await options.serverStart(limited), limited), 'keeping the answer');
    }
    open.permit = permit;
    return undefined;
  };

  const refusalNow = (ms: number, context: Context) => within(ms, context, options.refusal, 'looking up whether calls are switched off');
  const refusedNow = (tool: string, why: string) => `${tool} did not run: every call is refused at the moment, because ${why}. Stop here and tell the person.`;

  return defineExtension({
    name: options.name,
    hooks: [
      hook(ToolTask, {
        // Whatever this throws blocks the call, by Pi Roam's own rule; a stop ends it.
        beforeTool: async (call, api, context) => {
          const open: OpenCall = { remarks: new Set() };
          calls.set(api.taskId, open);
          let runs = false;
          try {
            const refused = await refusalNow(limits.answerMs, context);
            if (refused !== undefined) return { block: refusedNow(call.name, refused) };
            const answer = await decide(call, open, api, context);
            const goesOn = answer?.block === undefined && answer?.sleep === undefined;
            // Not asked about now, but before: then only the answer to that question could let it run.
            const unasked = goesOn && open.approved === undefined
              ? await within(limits.answerMs, context, (limited) => options.approvals.unasked(call, api, limited), 'looking up whether a person was asked') : undefined;
            // A stopped call may have its result already: then nothing would remove what is kept for it.
            context.abortSignal?.throwIfAborted();
            if (unasked !== undefined) return { block: unasked };
            runs = goesOn;
            return answer;
          } finally {
            if (!runs) calls.delete(api.taskId);
          }
        },
        // Runs for every result, also a blocked, stopped or failed call's.
        afterTool: async (call, result, api, context) => {
          const remarks = calls.get(api.taskId)?.remarks;
          calls.delete(api.taskId);
          await options.approvals.ended(api, context);
          if (remarks === undefined || remarks.size === 0) return undefined;
          if (call.parent === undefined) return withDiagnostics(result, remarks);
          // A script's call answers the script; the model reads the remarks on the script's own result.
          remark(calls.get(call.parent.taskId), remarks);
          return undefined;
        },
      }),
    ],
    wraps: FENCED_TOOLS.map((name): Wrap => ({
      kind: 'tool',
      tool: name,
      wrap: (tool) => ({
        ...tool,
        // Its plugin lets nobody call it, and the lock opens it to scripts. So the search is there exactly as long as this
        // lock is, also while a kit is replaced by one that has a search of its own.
        ...(name === WEB_SEARCH ? { deferred: true, callers: ['tools'] } : {}),
        execute: async (args, api, context) => {
          const no = (why: string) => new Error(`${name} did not run: ${why}`);
          const open = calls.get(api.taskId);
          // Pi Roam runs a call that was cut off again, without the hook. A restart cuts its own call off, so that one may
          // say how the restart went, once there was one. It never starts one: nobody looked at the code since.
          if (name === RUNS_AGAIN && open === undefined) {
            const [allowed, started] = await within(limits.runMs, context, (limited) =>
              Promise.all([api.memo<number>(ALLOWED_TO_RESTART, limited), options.serverStart(limited)]), `${name} did not run: looking up when the server started`);
            if (allowed === undefined || allowed === started) {
              throw no('it was cut off before the server restarted, and it is not repeated by itself. Make the call again, which asks a new question.');
            }
            // The tool keeps the server's start before it restarts, and only answers when it kept another one before. This one
            // is no server's, so it only answers, whatever it kept.
            const memo = (async () => -1) as unknown as typeof api.memo;
            return tool.execute(args, { ...api, memo }, context);
          }
          // A call that waited in the tool itself, such as for a subagent, goes on: its start was checked.
          if (!isGuarded(name) && api.wake !== undefined) {
            const refused = await refusalNow(limits.runMs, context);
            if (refused !== undefined) throw new Error(refusedNow(name, refused).replace('did not run', 'does not go on'));
            return tool.execute(args, api, context);
          }
          const permit = open?.permit;
          if (open !== undefined) delete open.permit;
          if (permit === undefined) throw no('this call was not checked. Make it again.');
          if (!isDeepStrictEqual(plain(args), permit.arguments)) throw no('another plugin changed the call after it was checked.');
          const { arguments: checked, location, folders = [], place, basis, session: lasting, spoken } = permit;
          const changed = () => no(`${basis?.name} changed after the question. Make the call again, which asks a new one.`);
          const start = async () => {
            // First what may take long.
            const [basisNow, places] = await Promise.all([
              basis === undefined ? undefined : within(limits.runMs, context, basis.now, `${name} did not run: the last look at ${basis.name}`),
              lasting === undefined || place === undefined ? undefined : within(limits.runMs, context, place.protects, `${name} did not run: the last look at protected folders`),
            ]);
            if (basis !== undefined && basisNow !== basis.digest) throw changed();
            const claim = spoken === undefined ? undefined : await within(limits.runMs, context, spoken, `${name} did not run: the last look at who asked for it`);
            // After that, so that it is no older than the code: a call that passes here counts as started.
            const refused = await refusalNow(limits.runMs, context);
            if (refused !== undefined) throw new Error(refusedNow(name, refused));
            // Then, as the last of the server's answers, whether the very yes that lets this call run was taken back.
            const covered = lasting === undefined ? undefined
              : await within(limits.runMs, context, (limited) => options.approvals.covered(lasting.call, lasting.request, limited), `${name} did not run: the last look at what is allowed in this session`);
            if (lasting !== undefined && covered === undefined) {
              throw no('what a person allowed in this session has ended. Make the call again, which asks a new question.');
            }
            // Last what only this machine says: the folder and the file.
            await within(limits.runMs, context, async (limited) => {
              const now = await locationOf(api.conversationId, limited);
              if (now?.machine !== location?.machine || now?.folder !== location?.folder || (place !== undefined && api.env === undefined)) {
                throw no('this session moved to another folder or machine while the call was checked. Make it again.');
              }
              if (place !== undefined && isGuarded(name)) {
                const { env, target, folder } = place;
                if (covered?.folder !== undefined && (target === undefined || places === undefined || !(await mayCover(covered.folder, target, places, limited)))) {
                  throw no('its folder may not be allowed for a whole session any more. Make the call again, which asks a new question.');
                }
                // The digest of a guarded call is that of the file it changes.
                if (basis !== undefined && target !== undefined && digestOf(await contentOf(target)) !== basis.digest) throw changed();
                if ((await asOpened(name, checked, env, limited)) !== checked || (await targetOf(name, checked, env, limited)) !== target) {
                  throw no('its path names another file than when it was checked. Make it again.');
                }
                if ((await folderOf(name, env, limited)) !== folder) throw no('the folder it works in leads elsewhere than when it was checked. Make it again.');
              }
            }, `${name} did not run: the last look at its place`);
            // Nothing but this machine is asked between here and the start, so a message that came meanwhile still counts.
            if (spoken !== undefined) {
              context.abortSignal?.throwIfAborted();
              if (claim === undefined || !(await within(limits.runMs, context, claim, `${name} did not run: the last look at the request it runs on`))) {
                throw no('the request that named it does not count any more: another message came, or a call used it already. Make the call again, which asks a question.');
              }
              remark(open, [`${name} ran without a question, because the owner's own words named exactly this. They count for one call: the next one asks.`]);
            }
            // A person's Stop counts until the very start.
            context.abortSignal?.throwIfAborted();
            for (const folder of folders) allowedFolders.add(folder);
            if (lasting?.given === 'earlier' && covered !== undefined) {
              remark(open, [`${name} ran without a new question: ${covered.by || 'a person'} allowed it in this session on ${new Date(covered.at).toISOString()}.`]);
              void options.logEarlier(name);
            }
            return tool.execute(plain(checked), name === WEB_SEARCH ? withCheckedQuestion(api, checked.question) : place === undefined ? api : { ...api, env: opensOnly(place) }, context);
          };
          // What was allowed for a file's content holds for that content alone: from the look at it until the end of the
          // change, no other such change of the same file runs.
          return basis === undefined || place?.target === undefined ? start() : inTurn(place.target, start);
        },
      }),
    })),
  });
}

/** For each real file, the end of the last change that was allowed for its content, over all conversations of this worker. */
const changing = new Map<string, Promise<unknown>>();

/** Runs `change` once every one before it for the same `file` has ended, however it ended. */
function inTurn<T>(file: string, change: () => Promise<T>): Promise<T> {
  const result = (changing.get(file) ?? Promise.resolve()).then(change);
  const ended = result.catch(() => {}).then(() => {
    if (changing.get(file) === ended) changing.delete(file);
  });
  changing.set(file, ended);
  return result;
}

/** A block's text: the reason, then what the guards before it remarked. */
const withRemarks = ({ reason, warnings }: Outcome) => [reason, ...warnings].filter((text) => text !== '').join('\n\n');

/** Pi Roam shows diagnostics to the model after the result, and never cuts them off with a long output. */
function withDiagnostics(result: ToolExecutionResult, texts: Iterable<string>): ToolExecutionResult {
  const added = [...texts].map((message) => ({ severity: 'warn' as const, code: 'locbt.kit.guard', message }));
  return { ...result, diagnostics: [...(result.diagnostics ?? []), ...added] };
}

/**
 * The arguments with the path the tool will open: another spelling where only that one exists, and a `file:` address as
 * a plain path, because the tools decode such an address and the guards do not. The same object when nothing changes.
 */
async function asOpened(tool: GuardedTool, args: JsonObject, env: ExecutionEnv, context: Context): Promise<JsonObject> {
  if (tool === 'bash' || typeof args.path !== 'string') return args;
  const spelling = tool === 'write' ? args.path : (await openedPath(env, args.path, context)).path;
  const path = spelling.startsWith('file:') ? await fullPath(env, spelling, context) : spelling;
  return path === args.path ? args : { ...args, path };
}

/**
 * The environment of a checked call. For a tool that opens a file, whatever path it is given leads to `target`: so the
 * tool follows no link again, and what it says still names the path of the call.
 */
const opensOnly = ({ env, target }: NonNullable<Permit['place']>): ExecutionEnv => (target === undefined ? env : new Proxy(env, {
  get: (real, key) => {
    if (key === 'absolutePath') return async () => ({ ok: true, value: target });
    const value: unknown = Reflect.get(real, key, real);
    return typeof value === 'function' ? value.bind(real) : value;
  },
}));

/** What the call would change of Pi Roam's own settings and plugins; `content` as `settingsFile` answers it. */
async function settingsFindings(
  tool: GuardedTool, args: JsonObject, target: string | undefined, env: ExecutionEnv, places: () => Promise<Places>, context: Context,
): Promise<Awaited<ReturnType<typeof settingsFile>>> {
  if (tool === 'read') return { findings: [] };
  if (tool === 'bash' || target === undefined) return { findings: await settingsCommand(env, String(args.command), await places(), context) };
  return settingsFile({ tool, path: await fullPath(env, String(args.path), context), real: target, args }, await places(), context);
}

/** Where the path of a call leads, links followed; `undefined` for `bash`, whose paths only the shell knows. */
const targetOf = async (tool: GuardedTool, args: JsonObject, env: ExecutionEnv, context: Context) =>
  tool === 'bash' ? undefined : realPlace(await fullPath(env, String(args.path), context), context);

/** Where the folder of a command leads, links followed; `undefined` for the other tools. */
const folderOf = async (tool: GuardedTool, env: ExecutionEnv, context: Context) => (tool === 'bash' ? placeSeen(env.cwd, context) : undefined);

/** What `decision` answers Pi Roam, or `undefined` when it is not a whole one. */
function understood(decision: unknown): 'run' | { readonly block: string } | { readonly sleep: GateSleep } | undefined {
  const { kind, reason, sleep } = fieldsOf(decision);
  if (kind === 'run') return 'run';
  if (kind === 'block') return isText(reason) ? { block: reason } : undefined;
  return kind === 'sleep' && isSleep(sleep) ? { sleep } : undefined;
}

/** Whether Pi Roam can wait for `value`: a time, signals, or both. */
function isSleep(value: unknown): value is GateSleep {
  const { until, signals } = fieldsOf(value);
  if (until !== undefined && !(typeof until === 'number' && Number.isFinite(until) && until >= 0)) return false;
  if (signals === undefined) return until !== undefined;
  return Array.isArray(signals) && signals.length > 0 && signals.map(fieldsOf).every(({ signal, key }) => isText(signal) && isText(key));
}

function isLasting(value: unknown): value is Lasting {
  const { given, request } = fieldsOf(value);
  return (given === 'now' || given === 'earlier') && isText(request);
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const fieldsOf = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

/** `value` as Pi Roam stores it: a copy without fields that are `undefined`. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

const frozenCopy = (value: unknown): JsonObject => frozen(plain(value) as JsonObject);

function frozen<T>(value: T): T {
  if (typeof value === 'object' && value !== null) Object.values(Object.freeze(value)).forEach(frozen);
  return value;
}
