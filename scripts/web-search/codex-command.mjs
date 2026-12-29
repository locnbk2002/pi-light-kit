// Finds the installed Codex command and builds the call that leaves it with web search and nothing else.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const CODEX_PATH_VARIABLE = 'WEB_SEARCH_CODEX';

const isProgram = (file) => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/** The usual install places. PATH is not used: it differs between shells, services and agents. */
export function knownCodexPaths(home) {
  return [
    path.join(home, '.local/bin/codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    path.join(home, '.npm-global/bin/codex'),
    path.join(home, '.local/share/pnpm/codex'),
    path.join(home, '.local/share/pnpm/bin/codex'),
    path.join(home, 'Library/pnpm/codex'),
    path.join(home, 'Library/pnpm/bin/codex'),
    path.join(home, '.volta/bin/codex'),
    path.join(home, '.bun/bin/codex'),
    '/usr/bin/codex',
    '/Applications/Codex.app/Contents/Resources/codex',
  ];
}

/** An explicit choice stands alone: when it is wrong, no other Codex is used instead. */
export function findCodex({ codexPath, env, places = knownCodexPaths(homeOf(env)) }) {
  const chosen = codexPath || env[CODEX_PATH_VARIABLE];
  if (chosen) return isProgram(path.resolve(chosen)) ? path.resolve(chosen) : null;
  return places.find(isProgram) ?? null;
}

export const homeOf = (env) => env.HOME || os.homedir();

// What Codex needs to find its own sign-in and reach the network. Everything else stays out, above all keys
// such as OPENAI_API_KEY and CODEX_API_KEY, which would replace the normal sign-in.
const PASSED_VARIABLES = [
  'CODEX_HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', // the Linux keyring
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CODEX_CA_CERTIFICATE',
];

export function codexEnvironment({ env, codex, temporary }) {
  const clean = {};
  for (const name of PASSED_VARIABLES) if (env[name]) clean[name] = env[name];
  return {
    ...clean,
    HOME: homeOf(env),
    // Codex from npm is a Node script, so it needs `node`: this one, or the one installed beside it.
    PATH: [...new Set([path.dirname(process.execPath), path.dirname(codex), '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(path.delimiter),
    TMPDIR: temporary,
    // Codex then has no place to run commands or touch files, whatever tools the model is offered. Codex reads
    // this only together with --ignore-user-config.
    CODEX_EXEC_SERVER_URL: 'none',
  };
}

// Everything that could act on this machine or on an account, start something else, or add to the prompt.
const UNWANTED_FEATURES = [
  'shell_tool', 'unified_exec', 'shell_snapshot', 'view_image',
  'apps', 'plugins', 'remote_plugin', 'tool_suggest', 'skill_mcp_dependency_install', 'config_tools', 'host_skills_read',
  'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'in_app_browser', 'computer_use', 'in_app_local_automation',
  'multi_agent', 'multi_agent_v2', 'goals', 'memories', 'hooks', 'image_generation', 'workspace_dependencies', 'sleep_tool',
  'daemon_auto_start',
  'unbounded_connection_retries', // without a network, fail at once instead of at the time limit
];

/**
 * The unwanted features that this Codex has, from the output of `codex features list`. Codex refuses to start when
 * asked to switch off a feature it does not know, and each version knows others. Null when the list makes no sense.
 */
export function featuresToSwitchOff(list) {
  const known = new Set(list.split('\n').map((line) => /^([a-z][a-z0-9_.]*)\s+\S.*\s(?:true|false)\s*$/.exec(line)?.[1]));
  return known.has('shell_tool') ? UNWANTED_FEATURES.filter((name) => known.has(name)) : null;
}

// JSON strings are valid TOML strings.
const setting = (name, value) => ['-c', `${name}=${JSON.stringify(value)}`];

/** The arguments after the program. The question goes in on stdin, where a process list does not show it. */
export function codexArguments({ instructions, schemaFile, stateFolder, switchOff }) {
  return [
    'exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
    '--color', 'never', '--sandbox', 'read-only', '--output-schema', schemaFile,
    ...setting('approval_policy', 'never'),
    // `codex --search exec` does not reach `exec`, which then searches only OpenAI's stored copy of the web.
    ...setting('web_search', 'live'),
    ...setting('model_reasoning_effort', 'low'),
    ...setting('developer_instructions', instructions),
    ...switchOff.flatMap((name) => ['--disable', name]),
    ...setting('agents.enabled', false),
    ...setting('orchestrator.mcp.enabled', false),
    ...setting('orchestrator.skills.enabled', false),
    ...setting('skills.bundled.enabled', false),
    ...setting('skills.include_instructions', false),
    ...setting('tools.update_plan.enabled', false),
    ...setting('tools.experimental_request_user_input.enabled', false),
    ...setting('shell_environment_policy.inherit', 'none'),
    // Nothing about this machine or folder in the prompt.
    ...setting('project_doc_max_bytes', 0),
    ...setting('project_root_markers', []),
    ...setting('include_environment_context', false),
    ...setting('include_permissions_instructions', false),
    ...setting('include_apps_instructions', false),
    ...setting('include_collaboration_mode_instructions', false),
    // Nothing kept on disk, and no side business.
    ...setting('history.persistence', 'none'),
    ...setting('sqlite_home', stateFolder),
    ...setting('log_dir', stateFolder),
    ...setting('analytics.enabled', false),
    ...setting('check_for_update_on_startup', false),
    '-',
  ];
}

/** Codex's instructions for all projects. It has no setting that leaves them out. */
export function globalInstructionFiles(env) {
  const home = env.CODEX_HOME || path.join(homeOf(env), '.codex');
  return ['AGENTS.override.md', 'AGENTS.md'].flatMap((name) => {
    try {
      const file = fs.realpathSync(path.join(home, name));
      return fs.statSync(file).size > 0 ? [file] : [];
    } catch {
      return []; // not there
    }
  });
}

/**
 * A command prefix under which a program sees everything as it is, except that `files` are unreadable. Codex then
 * goes on without them. Its own folder stays in place, so its sign-in is neither copied nor moved.
 * Null when this machine cannot do it, for example inside another sandbox.
 */
export function hidingPrefix(files, { platform = process.platform, tools = { linux: '/usr/bin/bwrap', darwin: '/usr/bin/sandbox-exec' }, env, cwd } = {}) {
  let prefix;
  if (platform === 'linux') {
    prefix = [tools.linux, '--dev-bind', '/', '/', ...files.flatMap((file) => ['--ro-bind', '/dev/null', file]), '--'];
  } else if (platform === 'darwin') {
    prefix = [tools.darwin, ...files.flatMap((file, index) => ['-D', `FILE${index}=${file}`]), '-p',
      `(version 1)(allow default)(deny file-read* ${files.map((_, index) => `(literal (param "FILE${index}"))`).join(' ')})`];
  } else {
    return null;
  }
  // Try it on something harmless first, so that a machine that forbids this only costs the longer prompt.
  const [program, ...rest] = [...prefix, '/bin/sh', '-c', 'cat -- "$@" 2>/dev/null; echo ready', 'sh', ...files];
  const probe = spawnSync(program, rest, { encoding: 'utf8', timeout: 5000, env, cwd });
  return probe.status === 0 && probe.stdout === 'ready\n' ? prefix : null;
}
