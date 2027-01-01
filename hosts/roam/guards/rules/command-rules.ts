// Which commands and files ask a person or never run. Data only; `check.ts` applies it.
//
// Written by hand after the rules the Pi CLI's setup generates for its permission extension
// (pi-light, extensions/setup/setup.json). There the last pattern that matches a command wins; here every rule that
// matches counts and the strictest wins, so an exception stands inside its rule (`except`). `extra` marks what the CLI
// lets through; a test holds the two against each other.

import type { Risk } from './risks.ts';

export type CommandRule = {
  /** The program and the words after it that name the action; `*` stands for any text within a word. */
  readonly run: string;
  /** Applies only with one of these among the later words. A long option also counts shortened or with a value. */
  readonly with?: readonly string[];
  /** Does not apply when these words follow the program at once. */
  readonly except?: readonly string[];
  /** Completes "it …" for the person who decides. */
  readonly why: string;
  readonly risk?: Risk;
  /** Never runs, whoever would allow it. */
  readonly deny?: true;
  /** The CLI has no such rule. */
  readonly extra?: true;
};

const all = (runs: readonly string[], rule: Omit<CommandRule, 'run'>): readonly CommandRule[] => runs.map((run) => ({ run, ...rule }));

const DISCARDS = 'throws away work that git cannot bring back';
const REWRITES = 'rewrites or erases the history of a repository';
const PEOPLE = 'writes something other people see on the server of a repository';
const RELEASES = 'makes, changes or deletes a release';
const API = 'writes through the API of the server of a repository';
const SYSTEM = 'changes the operating system';
const DISK = 'writes to a disk or its start-up';
const POWER = 'stops the machine or ends the session of the person at it';
const INSTALLS = 'installs programs for the whole machine';
const PUBLISHES = 'publishes a package or image';
const DEPLOYS = 'changes something that is deployed';
const SECRETS = 'reads or changes sign-ins or secrets';
const API_WRITES = ['-X', '--method', '-f', '-F', '--field', '--raw-field', '--input'];

export const COMMAND_RULES: readonly CommandRule[] = [
  // Git.
  { run: 'git push', why: 'pushes to a remote repository', risk: 'push' },
  ...all(['git send-pack', 'git subtree push', 'git svn dcommit', 'git lfs push'], { why: 'pushes to a remote repository', risk: 'push', extra: true }),
  { run: 'git reset', with: ['--hard'], why: DISCARDS },
  { run: 'git clean', why: DISCARDS },
  { run: 'git checkout', with: ['--', '.'], why: DISCARDS },
  { run: 'git checkout', with: ['-f', '--force'], why: DISCARDS, extra: true },
  { run: 'git switch', with: ['--discard-changes'], why: DISCARDS },
  { run: 'git switch', with: ['-f', '--force'], why: DISCARDS, extra: true },
  { run: 'git restore', why: DISCARDS },
  ...all(['git stash drop', 'git stash clear'], { why: DISCARDS }),
  { run: 'git branch', with: ['-D'], why: DISCARDS },
  { run: 'git branch', with: ['-f', '--force'], why: DISCARDS, extra: true },
  ...all(['git filter-branch', 'git filter-repo', 'git reflog expire'], { why: REWRITES }),

  // The servers of repositories.
  { run: 'gh pr merge', why: 'merges a pull request', risk: 'merge' },
  { run: 'glab mr merge', why: 'merges a merge request', risk: 'merge' },
  ...all([
    'gh pr create', 'gh pr close', 'gh pr comment', 'gh pr review', 'gh issue create', 'gh issue comment', 'gh issue close',
    'glab mr create', 'glab mr approve', 'glab mr close', 'glab mr note', 'glab mr update', 'glab mr delete',
    'glab issue create', 'glab issue note', 'glab issue close',
  ], { why: PEOPLE }),
  ...all([
    'gh pr edit', 'gh pr ready', 'gh pr reopen', 'gh pr lock', 'gh pr unlock', 'gh pr update-branch', 'gh pr revert',
    'gh issue edit', 'gh issue delete', 'gh issue reopen', 'gh issue lock', 'gh issue unlock', 'gh issue transfer', 'gh issue pin', 'gh issue unpin', 'gh issue develop',
    'gh label create', 'gh label edit', 'gh label delete', 'gh label clone', 'gh gist create', 'gh gist edit', 'gh gist delete', 'gh gist rename',
    'gh project create', 'gh project edit', 'gh project delete', 'gh project close', 'gh project copy', 'gh project item-*', 'gh project field-create', 'gh project field-delete',
    'gh cache delete', 'gh repo fork', 'gh repo sync',
  ], { why: PEOPLE, extra: true }),
  ...all(['gh repo create', 'gh repo delete', 'glab repo create', 'glab repo delete'], { why: 'makes or deletes a repository', risk: 'access' }),
  ...all(['gh repo edit', 'gh repo archive', 'gh repo unarchive', 'gh repo rename', 'gh repo deploy-key', 'gh ssh-key add', 'gh ssh-key delete', 'gh gpg-key add', 'gh gpg-key delete'], { why: 'changes who can reach a repository, or how', risk: 'access', extra: true }),
  ...all(['gh release create', 'gh release delete', 'gh release edit', 'gh release upload', 'gh release delete-asset'], { why: RELEASES, risk: 'release' }),
  { run: 'glab release', except: ['list', 'view'], why: RELEASES, risk: 'release' },
  // What they add runs as a command of `gh` itself.
  ...all(['gh extension install', 'gh extension upgrade', 'gh extension exec', 'gh alias set', 'gh alias import'], { why: 'gives `gh` another program to run', risk: 'unknown', extra: true }),
  // It can merge, release or change access as well.
  ...all(['gh api', 'glab api'], { with: API_WRITES, why: API, risk: 'unknown' }),
  ...all(['glab ci run', 'glab ci retry', 'glab ci cancel', 'glab ci delete'], { why: 'starts or stops automation, which may deploy', risk: 'deploy' }),
  ...all(['gh workflow run', 'gh workflow enable', 'gh workflow disable', 'gh run rerun', 'gh run cancel', 'gh run delete'], { why: 'starts or stops automation, which may deploy', risk: 'deploy', extra: true }),
  ...all(['gh secret', 'gh auth login', 'gh auth logout', 'gh auth refresh', 'gh auth token', 'gh auth setup-git', 'gh variable set', 'gh variable delete', 'glab auth login', 'glab auth logout'], { why: SECRETS, risk: 'credentials', extra: true }),

  // Publishing.
  ...all([
    'npm publish', 'npm unpublish', 'npm deprecate', 'npm dist-tag', 'pnpm publish', 'yarn publish', 'yarn npm publish', 'bun publish',
    'cargo publish', 'cargo yank', 'twine upload', 'poetry publish', 'uv publish', 'gem push', 'gem yank', 'docker push', 'podman push', 'helm push',
    'vsce publish', 'ovsx publish', 'changeset publish', 'semantic-release', 'np',
  ], { why: PUBLISHES, risk: 'publish', extra: true }),
  ...all(['npm login', 'npm logout', 'npm adduser', 'npm token', 'npm owner', 'npm access', 'pnpm login', 'cargo login', 'docker login'], { why: SECRETS, risk: 'credentials', extra: true }),

  // Deploying.
  ...all([
    'wrangler deploy', 'wrangler publish', 'wrangler rollback', 'wrangler delete', 'wrangler secret', 'wrangler pages deploy',
    'vercel deploy', 'vercel promote', 'vercel rollback', 'vercel remove', 'vercel env', 'netlify deploy', 'firebase deploy',
    'fly deploy', 'flyctl deploy', 'eb deploy', 'cdk deploy', 'cdk destroy', 'sam deploy', 'sam delete', 'serverless deploy', 'serverless remove', 'sls deploy', 'sls remove',
    'terraform apply', 'terraform destroy', 'tofu apply', 'tofu destroy', 'pulumi up', 'pulumi destroy',
    'kubectl apply', 'kubectl delete', 'kubectl create', 'kubectl replace', 'kubectl patch', 'kubectl scale', 'kubectl rollout', 'kubectl set', 'kubectl edit', 'kubectl drain', 'kubectl exec',
    'helm install', 'helm upgrade', 'helm uninstall', 'helm rollback', 'ansible-playbook', 'gcloud app deploy', 'gcloud run deploy', 'gcloud functions deploy',
    'aws cloudformation deploy', 'aws cloudformation delete-stack', 'aws cloudformation update-stack', 'aws cloudformation create-stack',
  ], { why: DEPLOYS, risk: 'deploy', extra: true }),
  { run: 'vercel', with: ['--prod'], why: DEPLOYS, risk: 'deploy', extra: true },

  // Programs with other rights, or for the whole machine.
  ...all(['sudo', 'doas', 'pkexec', 'su'], { why: "runs with an administrator's rights", risk: 'root' }),
  ...all(['yay', 'paru'], { except: ['-Q*', '-Ss'], why: INSTALLS, risk: 'machine' }),
  ...all(['npm i', 'npm install'], { with: ['-g', '--global'], why: INSTALLS, risk: 'machine' }),
  { run: 'pnpm add', with: ['-g'], why: INSTALLS, risk: 'machine' },
  { run: 'pnpm add', with: ['--global'], why: INSTALLS, risk: 'machine', extra: true },
  ...all(['npm i', 'npm install'], { with: ['--location=global'], why: INSTALLS, risk: 'machine', extra: true }),
  ...all([
    'npm add', 'npm ci', 'npm update', 'npm up', 'npm uninstall', 'npm remove', 'npm rm', 'pnpm i', 'pnpm install', 'pnpm update', 'pnpm up', 'pnpm remove', 'pnpm rm',
    'bun add', 'bun install', 'bun remove', 'deno install',
  ], { with: ['-g', '--global'], why: INSTALLS, risk: 'machine', extra: true }),
  // They put a package among those of the whole machine, also without an option that says so.
  ...all(['npm link', 'npm ln', 'pnpm link', 'pnpm ln'], { why: INSTALLS, risk: 'machine', extra: true }),
  ...all(['yarn global', 'pipx install', 'pipx upgrade', 'pipx uninstall', 'uv tool install', 'uv tool upgrade', 'uv tool uninstall', 'cargo install', 'cargo uninstall', 'go install', 'gem install', 'gem uninstall', 'gem update'], { why: INSTALLS, risk: 'machine', extra: true }),
  ...['apt', 'apt-get', 'dnf', 'yum', 'zypper', 'snap', 'flatpak', 'port', 'apk'].flatMap((name) =>
    all(['install', 'remove', 'upgrade', 'update', 'add', 'del', 'purge', 'autoremove', 'uninstall'].map((action) => `${name} ${action}`), { why: INSTALLS, risk: 'machine', extra: true })),
  { run: 'pacman', except: ['-Q*', '-Ss*', '-Si*', '-F*', '-T*', '-V', '--version', '-h', '--help'], why: INSTALLS, risk: 'machine', extra: true },
  // `pip install` and `uv pip` are looked at in check-command.ts: only there it can be told whether it is for one project.
  { run: 'brew', except: ['list', 'ls', 'info', 'search', 'deps', 'uses', 'outdated', '--prefix', '--version', '--cellar', 'config', 'doctor', 'leaves', 'desc', 'home', 'services list', 'services info'], why: INSTALLS, risk: 'machine' },
  ...all(['reboot', 'poweroff', 'shutdown', 'halt', 'loginctl terminate*', 'loginctl kill*'], { why: POWER }),
  { run: 'systemctl', with: ['*reboot*', '*poweroff*', '*halt*', '*suspend*', '*hibernate*'], why: POWER },
  { run: 'hyprctl dispatch', with: ['*exit*'], why: POWER },
  { run: 'hyprctl reload', with: ['full-reset*'], why: 'crashes Hyprland 0.56.2; plain `hyprctl reload` works', deny: true },
  ...all(['killall', 'pkill'], { with: ['*Hyprland*', '*WindowServer*', '*loginwindow*'], why: POWER }),
  { run: 'killall', with: ['Finder*', 'Dock*', 'SystemUIServer*'], why: POWER },
  { run: 'crontab', with: ['-r'], why: 'deletes all timed jobs' },
  ...all(['dd', 'mkfs*', 'wipefs', 'fdisk', 'sgdisk', 'parted', 'cryptsetup', 'blkdiscard', 'bootctl', 'efibootmgr', 'grub-install', 'mkinitcpio', 'asr', 'bless'], { why: DISK }),
  { run: 'diskutil', except: ['list', 'info', 'apfs list'], why: DISK },
  { run: 'hdiutil', except: ['info'], why: DISK },
  { run: 'shred', why: 'destroys files for good' },

  // macOS.
  { run: 'nvram', except: ['-p'], why: SYSTEM },
  ...all(['csrutil', 'fdesetup'], { except: ['status'], why: SYSTEM }),
  { run: 'spctl', except: ['--status', '--assess', '-a'], why: SYSTEM },
  ...all(['tccutil', 'kmutil', 'kextload', 'kextunload', 'sysadminctl', 'dseditgroup'], { why: SYSTEM }),
  { run: 'security dump-keychain', why: 'prints the secrets of the keychain', risk: 'credentials', deny: true },
  { run: 'security', why: SECRETS, risk: 'credentials' },
  { run: 'osascript', why: 'controls other programs of the person at the machine' },
  { run: 'pbpaste', why: 'reads the clipboard of the person at the machine' },
  { run: 'launchctl', except: ['list', 'print', 'print-*'], why: SYSTEM },
  ...all(['defaults write', 'defaults delete', 'defaults import'], { why: SYSTEM }),
  { run: 'dscl', with: ['-create*', '-delete*', '-append*', '-passwd*', '-change*'], why: SYSTEM },
  { run: 'systemsetup', except: ['-get*'], why: SYSTEM },
  { run: 'scutil', with: ['--set*'], why: SYSTEM },
  { run: 'networksetup', with: ['-set*', '-remove*', '-delete*'], why: SYSTEM },
  { run: 'pmset', except: ['-g'], why: SYSTEM },
  { run: 'softwareupdate', except: ['-l', '--list'], why: SYSTEM },
  ...all(['tmutil delete*', 'tmutil disable*', 'tmutil thinlocalsnapshots*'], { why: 'deletes or stops backups' }),
  { run: 'mdutil', with: ['-E', '-i'], why: SYSTEM },
  { run: 'xattr', with: ['-d', '-c'], why: 'can take the download mark off a file, so that it starts unchecked' },
  { run: 'codesign', with: ['--remove-signature'], why: SYSTEM },

  // The network.
  ...all(['nc', 'ncat', 'socat', 'telnet'], { why: 'opens a connection that nobody can check' }),
  { run: 'netcat', why: 'opens a connection that nobody can check', extra: true },
  ...all(['scp', 'sftp'], { why: 'copies files to or from another machine' }),

  // The Pi CLI without its guards.
  { run: 'pi', with: ['--auto-approve', '--unrestricted', '--no-extensions', '-ne'], why: 'starts the Pi CLI without its guards', risk: 'settings' },
];

/**
 * The kit's own scripts for people, by their names. This catches the direct ways to start them, not a copy, another name
 * or a script around them, like every rule here that reads a command's text.
 */
export const KIT_SCRIPTS: Readonly<Record<string, { readonly why: string; readonly risk?: Risk }>> = {
  'web-search.mjs': { why: "starts the kit's web search with Codex, which is for people: agents use the web search of the plugin locbt.web-search, if they have it" },
  'vet-codex.mjs': { why: 'runs a Codex version that nobody has checked yet', risk: 'unknown' },
};
/** Programs that run a script they are given. */
export const SCRIPT_RUNNERS: ReadonlySet<string> = new Set(['node', 'nodejs', 'bun', 'deno', 'tsx']);

/** Hosts `curl` may reach without a question. */
export const CURL_HOSTS = [
  'localhost', '127.0.0.1', '[::1]', 'api.github.com', 'raw.githubusercontent.com', 'registry.npmjs.org', 'api.npmjs.org',
  'context7.com', 'archlinux.org', 'wiki.archlinux.org', 'aur.archlinux.org',
] as const;
/** Options that send a request somewhere else than its address says, or read more options from a file. */
export const CURL_DETOURS = ['--resolve', '--connect-to', '--proxy*', '--preproxy', '-x', '--config', '-K', '--unix-socket', '--abstract-unix-socket'] as const;
/** `wget`: this machine only, and only with a port. */
export const WGET_HOSTS = ['localhost', '127.0.0.1'] as const;

/**
 * Programs that never write, whatever their arguments are: only they may name a file outside the working folder without
 * a question. The CLI's list; `check.ts` looks at the arguments of the last five.
 */
export const READERS: ReadonlySet<string> = new Set([
  'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'diff', 'ls', 'stat', 'pwd', 'basename', 'dirname', 'realpath', 'echo', 'which',
  'cd', 'true', 'false', ':', '[[', 'for', 'find', 'fd', 'sort', 'sed', 'awk',
]);

/** Programs whose plain words are files, so that they are looked up in a folder outside the working folder too. */
export const FILE_WRITERS: ReadonlySet<string> = new Set([
  'rm', 'rmdir', 'unlink', 'mv', 'cp', 'install', 'ln', 'touch', 'mkdir', 'mkfifo', 'mknod', 'truncate', 'tee', 'chmod', 'chown', 'chgrp',
]);

/** Programs that only print: their words are text, and never a file they write. */
export const TEXT_PROGRAMS: ReadonlySet<string> = new Set(['printf', 'tr']);

/** Commands of `gh` that only ask the server. `gh` itself may ask Git which repository is meant, and show the answer in a pager. */
export const GH_ITSELF: ReadonlySet<string> = new Set([
  'api', 'repo view', 'repo list', 'pr list', 'pr view', 'pr status', 'pr checks', 'pr diff', 'issue list', 'issue view', 'issue status',
  'release list', 'release view', 'run list', 'run view', 'workflow list', 'workflow view', 'label list',
  'search code', 'search commits', 'search issues', 'search prs', 'search repos',
]);

/** Git servers whose `ssh` runs nothing but Git. */
export const GIT_HOSTS: ReadonlySet<string> = new Set(['git@github.com', 'git@gitlab.com', 'git@bitbucket.org', 'git@codeberg.org']);

/** Folders outside the working folder where anybody may write. */
export const OPEN_FOLDERS = ['/tmp', '/private/tmp'] as const;
export const DEVICES: ReadonlySet<string> = new Set(['/dev/null', '/dev/stdin', '/dev/stdout', '/dev/stderr', '/dev/tty']);

export type SecretRule = {
  /** A whole path below the home folder (`~/…`), or the end of any path; `*` stands for any text. */
  readonly path: string;
  readonly except?: string;
  readonly deny: boolean;
};

/** Files with sign-ins and keys. The CLI denies all of them; a dotenv file asks the owner here. */
export const SECRET_FILES: readonly SecretRule[] = [
  { path: '*.env', deny: false },
  { path: '*.env.*', except: '*.env.example', deny: false },
  { path: '*.envrc', deny: false },
  ...['~/.ssh/id_*'].map((path) => ({ path, except: '~/.ssh/id_*.pub', deny: true })),
  ...[
    '~/.gnupg/*', '~/.pi/agent/auth.json', '~/.claude/.credentials*', '~/.codex/auth.json', '~/.config/gh/hosts.yml', '~/.local/share/keyrings/*',
    '~/Library/Keychains/*', '~/Library/Cookies/*', '~/Library/Application Support/*/Login Data*', '~/Library/Application Support/*/Cookies*',
    '~/Library/Application Support/glab-cli/config.yml', '~/Library/Application Support/gh/hosts.yml',
  ].map((path) => ({ path, deny: true })),
];

/** Folders whose whole content is secret: copying or packing one asks, although no single file is named. */
export const SECRET_FOLDERS = ['~/.ssh', '~/.gnupg', '~/.local/share/keyrings', '~/Library/Keychains'] as const;
