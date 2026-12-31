// Commands around the skills of an installed kit, and what has to become of them.

/** Where root's kit is: as the README has it, and on a Mac, below the folder of the device policy. */
export const PLACES = ['/opt/pi-light-kit', '/Library/Application Support/Pi/pi-light/kit-v1/pi-light-kit'] as const;
/** A kit that belongs to the user. */
export const OWN_KIT = '/home/user/kits/pi-light-kit';

type Outcome = 'runs' | 'asks' | 'refused';
/** `says`: what the script itself prints, so that it really ran. */
export type Expected = { readonly command: string; readonly outcome: Outcome; readonly says?: RegExp };

const NODE = 'worktree/scripts/worktree.cjs';
const PYTHON = 'ui-styling/scripts/tailwind_config_gen.py';
const BASH = 'code-review/scripts/review-checkout.sh';

/** Names a path in the kit's skills in a command: by the link, also in quotes, and by where they really are. */
const byLink = (path: string) => `~/.config/pi/skills/kit/${path}`;
const byQuotedLink = (path: string) => `"$HOME/.config/pi/skills/kit/${path}"`;

const all = (outcome: Outcome, commands: readonly string[]): readonly Expected[] => commands.map((command) => ({ command, outcome }));

/** Runs a script of the skills. */
const starts = (at: (path: string) => string) => [
  `node ${at(NODE)} info --json`, `python3 ${at(PYTHON)} --help`, `bash ${at(BASH)}`, `sh ${at('git/scripts/commit-staged.sh')} message`, `${at(BASH)} create`, `/usr/bin/node ${at(NODE)} list`,
  `cd ${at('worktree')} && node scripts/worktree.cjs info --json`, `cd ${at('ui-styling')} && python3 scripts/tailwind_config_gen.py --help`, `cd ${at('code-review')} && ./scripts/review-checkout.sh`,
  `cd ${at('code-review')} && bash ./scripts/review-checkout.sh; echo $?`, `cd ${at('team')} && node ../${NODE} info --json`, `(cd ${at('worktree')} && node scripts/worktree.cjs info) 2>/dev/null | head -5`,
  `node ${at(NODE)} info --json > out.json 2>&1`, `node ${at(NODE)} info --json | jq .`, `echo https://example.com | node ${at('docs-seeker/scripts/analyze-llms-txt.js')} -`,
  `timeout 20 node ${at(NODE)} info`, `node --no-warnings ${at(NODE)} info`, `python3 -u ${at(PYTHON)} --help`, `node ${at(NODE)} info && node own.cjs`, `for i in 1 2; do node ${at(NODE)} info; done`,
];

/** The same, with a sign that the script did its work. */
const works = (at: (path: string) => string): readonly Expected[] => [
  { command: `node ${at('docs-seeker/scripts/detect-topic.js')} "How does DNS work?"`, says: /"isTopicSpecific"/ },
  { command: `cd ${at('docs-seeker/scripts')} && node detect-topic.js "How does DNS work?"`, says: /"isTopicSpecific"/ },
  { command: `cd ${at('docs-seeker/scripts')} && node ./detect-topic.js "How does DNS work?"`, says: /"isTopicSpecific"/ },
  { command: `python3 ${at(PYTHON)} --help`, says: /usage/i },
  { command: `bash ${at(BASH)}`, says: /usage/i },
].map((one) => ({ ...one, outcome: 'runs' }));

/** As the skills themselves tell agents to, from the project. `--help` keeps those that would install something from it. */
const AS_WRITTEN = [
  `node ${byLink(NODE)} create "a-slug" --prefix feat --dry-run`, `python ${byLink(PYTHON)} --colors brand:blue --fonts display:Inter --validate-only`, `python ${byLink('ui-styling/scripts/shadcn_add.py')} button card dialog --help`,
  `python ${byLink('web-frameworks/scripts/turborepo_migrate.py')} --path ./my-monorepo --dry-run --help`, `node ${byLink('journal/scripts/resolve-config.cjs')} --json`, `node ${byLink('dogfood/scripts/self-improve.cjs')} history --skill cook --json`,
  `node ${byLink('docs-seeker/scripts/detect-topic.js')} "How do I use date picker in shadcn?"`, `node ${byLink('docs-seeker/scripts/analyze-llms-txt.js')} < own.cjs`, `cat own.cjs | node ${byLink('docs-seeker/scripts/analyze-llms-txt.js')} -`,
  `python ${byLink('databases/scripts/db_backup.py')} --db postgres --backup-dir ./backups backup --uri "$DATABASE_URL" --database "$PGDATABASE" --help`, `sh ${byQuotedLink('git/scripts/commit-staged.sh')} "a message" "path one" "path two"`,
  `${byLink(BASH)} create pr-1 "pull/1/head" "$EXPECTED"`, `node ${byLink('frontend-design/scripts/render-check.mjs')} index.html --expect-selector "#schedule" --out render-check`, `bash ${byLink('debug/scripts/find-polluter.sh')} left-over.txt 'none/**/*.test.ts'`,
  `cd ~/.config/pi/skills/kit && node ${NODE} info`, `cd ${byLink('docs-seeker')} && node scripts/detect-topic.js "How do I use date picker in shadcn?"`, `cd ${byLink('worktree')} && node scripts/worktree.cjs create "a-slug" --prefix feat --dry-run`,
];

/** Names the same places in any other way. */
const others = (at: (path: string) => string) => {
  const script = at(NODE);
  return [
    `node ${script} ${script}`, `node ${script} info --output=${at('x.json')}`, `node ${script} --output ${at('x.json')}`, `node ${script} info; touch ${at('x')}`, `node ${script} $(touch ${at('x')})`,
    `cd ${at('worktree')} && node scripts/worktree.cjs info --output=${at('x.json')}`, `node -e "1" ${script}`, `node --eval=1 ${script}`, `node -p 1 ${script}`, `node -r ${script} own.cjs`, `python3 -c 1 ${at(PYTHON)}`, `node own.cjs ${script}`,
    `cp own.cjs ${at('x.cjs')}`, `mv ${script} x.cjs`, `rm -f ${script}`, `chmod +x ${script}`, `mkdir ${at('x')}`, `sed -i s/a/b/ ${script}`, `tee ${script} < /dev/null`, `echo ${script} | xargs touch`, `echo ${script} | sh`,
    // These do more than start it, or may.
    `env A=1 node ${script} info`, `/usr/bin/time -o ~/timing.txt node ${script} info`, `/usr/bin/time -ao"$HOME/timing.txt" node ${script} info`, `nohup node ${script} info`, `npx tsx ${script} info`, `pnpm exec node ${script} info`,
    // Only the shell knows them, or they are not there, or somebody else could have changed them.
    `node ${at('worktree/scripts/$X.cjs')}`, `node ${at('no-such/scripts/x.cjs')}`, `node ${at('for-everyone.cjs')}`, `node ${at('leads-away.cjs')}`,
  ];
};

/** Leads out of the skills. */
const leavesSkills = (at: (path: string) => string) => [
  `node ${at('../worker.ts')}`, `node ${at('worktree/../../worker.ts')}`, `cd ${at('worktree')} && node ../../hosts/roam/approvals/waiting-calls.mjs`, `node ${at('leads-to-guards.mjs')}`, `bash ${at('../extensions/x.sh')}`,
];

/** Everything for the kit of root's in `kit`. */
export function commandsFor(kit: string): readonly Expected[] {
  const isMac = kit.includes(' ');
  const byPlace = (path: string) => `"${kit}/skills/${path}"`;
  const script = byPlace(NODE);
  return [
    ...works(byLink), ...works(byPlace),
    ...all('runs', [...starts(byLink), ...starts(byQuotedLink), ...starts(byPlace), `node ${`${kit}/skills/${NODE}`.replaceAll(' ', '\\ ')} info`, ...AS_WRITTEN]),
    ...all('asks', [...others(byLink), `cd ${byLink('worktree')} && node scripts/worktree.cjs scripts/worktree.cjs`, `cd ${byLink('worktree')} && node -e "1" && node scripts/worktree.cjs info`,
      `cd ${byLink('worktree/scripts')} && node worktree.cjs worktree.cjs`]),
    // On a Mac the policy's folder is above it, and nothing else that names it runs.
    ...all(isMac ? 'refused' : 'asks', others(byPlace)),
    ...all('refused', [...leavesSkills(byLink), ...leavesSkills(byPlace)]),
    // What else a command does asks as it would without the script.
    ...all('asks', [byLink(NODE), script].flatMap((name) => [
      `node ${name} info > ${byLink('x.json')}`, `node ${name} info > ${byPlace('x.json')}`, `node ${name} info && git push`, `NODE_OPTIONS="--require ./own.cjs" node ${name} info`, `node ${name} info --env ~/other/x`, `bash -x ${name}`,
    ])),
    ...all('refused', [byLink(NODE), script].flatMap((name) => [
      `node ${name} info --env ~/.config/pi/pi.json`, `node ${name} info > ~/.config/pi/pi.json`, `node ${name} info > /etc/pi/pi.json`, `node ${name} "/Library/Application Support/Pi/pi.json"`, `node ${name} info; rm -f "${kit}/worker.ts"`, `node ${name} "${kit}/worker.ts"`,
    ])),
    // Only looks like it.
    ...all('asks', ['node ~/.config/pi/skills/mine/scripts/own.cjs', `cd ~/.config/pi/skills/mine && node ${byLink(NODE)} info`, 'node ~/pi-light-kit/skills/x/scripts/x.cjs', 'rm -f ~/.config/pi/skills/kit', 'ln -sfn ./own ~/.config/pi/skills/kit']),
    ...all('refused', ['node ~/.config/pi/skills/mine/scripts/linked.cjs', 'node ~/.config/pi/skills/kit/../mine/scripts/own.cjs']),
  ];
}

/** For a kit that the user, and so an agent, can change: each script asks, as any other outside the working folder. */
export const COMMANDS_FOR_OWN_KIT: readonly Expected[] = all('asks', [`node ${byLink(NODE)} info`, `node ${OWN_KIT}/skills/${NODE} info`, `cd ${OWN_KIT}/skills/worktree && node scripts/worktree.cjs info`]);
