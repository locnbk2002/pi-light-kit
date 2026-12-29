// Finds the installed Codex command and builds the call that leaves it with web search and nothing else. Nothing
// here reads this process's environment: whoever calls says what counts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Versions on which `vet-codex.mjs` proved that these options leave only web search, with the number of features
// that each lists. Other versions are not used: an option can lose its effect without an error.
export const VETTED_VERSIONS = JSON.parse(fs.readFileSync(new URL('./vetted-codex-versions.json', import.meta.url), 'utf8'));

export const isProgram = (file) => {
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

export const findCodex = (home) => knownCodexPaths(home).find(isProgram) ?? null;

// The caller can pass these on for networks that need them, and for a sign-in in the Linux keyring. Keys such as
// OPENAI_API_KEY and CODEX_API_KEY are not among them: they would replace the ChatGPT sign-in.
export const PASSABLE_VARIABLES = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CODEX_CA_CERTIFICATE', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
];

/** The whole environment of Codex. `variables` are the caller's own additions. */
export function codexEnvironment({ codex, home, codexHome, temporary, variables = {} }) {
  const { username } = os.userInfo();
  return {
    ...variables,
    HOME: home,
    CODEX_HOME: codexHome,
    USER: username,
    LOGNAME: username,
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

/** The version from `codex --version`, or null. */
export const parseVersion = (output) => /^codex-cli (\S+)\n$/.exec(output)?.[1] ?? null;

/** All features from `codex features list`, or null when a line is not understood. */
export function parseFeatures(output) {
  const names = output.split('\n').slice(0, -1).map((line) => /^([a-z][a-z0-9_.]*) +[a-z][a-z ]* +(?:true|false)$/.exec(line)?.[1]);
  return output.endsWith('\n') && names.every(Boolean) ? names : null;
}

/** Codex refuses to start when asked to switch off a feature it does not know, and each version knows others. */
export const featuresToSwitchOff = (features) => UNWANTED_FEATURES.filter((name) => features.includes(name));

// JSON strings are valid TOML strings.
export const setting = (name, value) => ['-c', `${name}=${JSON.stringify(value)}`];

/**
 * Where Codex looks for its sign-in: 'file' (Codex's own default) or 'keyring'. The search ignores the user's
 * settings, so it has to be told, and `login status` with it. Codex also knows 'auto', but that would move a
 * renewed sign-in from the file to the keyring.
 */
export const CREDENTIAL_STORES = ['file', 'keyring'];
export const credentialStoreSetting = (store) => setting('cli_auth_credentials_store', store);

/** The arguments after the program. The question goes in on stdin, where a process list does not show it. */
export function codexArguments({ instructions, schemaFile, stateFolder, switchOff, credentialStore }) {
  return [
    'exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
    '--color', 'never', '--sandbox', 'read-only', '--output-schema', schemaFile,
    ...credentialStoreSetting(credentialStore),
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

/**
 * Codex's instructions for all projects, which it loads whatever its settings say: { files, plain }. `plain` is
 * false when one is a link: hiding would then have to touch a file somewhere else.
 */
export function globalInstructions(codexHome) {
  const files = [];
  let plain = true;
  for (const name of ['AGENTS.override.md', 'AGENTS.md']) {
    try {
      const file = path.join(fs.realpathSync(codexHome), name);
      const info = fs.lstatSync(file);
      if (info.isFile() && info.size === 0) continue;
      plain &&= info.isFile();
      files.push(file);
    } catch {
      // not there
    }
  }
  return { files, plain };
}

const HIDING_TOOLS = { linux: '/usr/bin/bwrap', darwin: '/usr/bin/sandbox-exec' };

/** A command prefix under which a program sees everything as it is, except that `files` cannot be read. */
export function hidingPrefix(files, { platform = process.platform, tool = HIDING_TOOLS[platform] } = {}) {
  if (platform === 'linux') return [tool, '--dev-bind', '/', '/', ...files.flatMap((file) => ['--ro-bind', '/dev/null', file]), '--'];
  if (platform === 'darwin') {
    return [tool, ...files.flatMap((file, index) => ['-D', `FILE${index}=${file}`]), '-p',
      `(version 1)(allow default)(deny file-read* ${files.map((_, index) => `(literal (param "FILE${index}"))`).join(' ')})`];
  }
  return null;
}

/** Whether hiding works here, tried on a file of our own. Inside another sandbox it may not. */
export function canHide({ folder, env, ...choice }) {
  const canary = path.join(folder, 'canary');
  fs.writeFileSync(canary, 'readable');
  const prefix = hidingPrefix([canary], choice);
  if (!prefix) return false;
  const [program, ...args] = [...prefix, '/bin/sh', '-c', 'cat -- "$1" 2>/dev/null; echo ready', 'sh', canary];
  const result = spawnSync(program, args, { encoding: 'utf8', timeout: 5000, env, cwd: folder });
  return result.status === 0 && result.stdout === 'ready\n';
}
