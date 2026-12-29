// Decides whether a question may leave this machine. A question that only talks about secrets ("how long do
// OAuth tokens live?") is fine; one that carries a secret value is not.
import { createRequire } from 'node:module';

const { SECRET_KEYWORD_PATTERNS } = createRequire(import.meta.url)('../../extensions/kit-runtime/hooks/lib/secret-keywords.cjs');

export const MAX_QUESTION_LENGTH = 2000;

// Every pattern of skills/security/references/secret-patterns.md (a test keeps the two in step), then the
// shapes named by the git skill, then a few common token formats. Fields with a value are found below.
export const SECRET_VALUE_PATTERNS = [
  /AKIA[0-9A-Z]{16}/,
  /gh[pousr]_[A-Za-z0-9_]{36,255}/,
  /github_pat_[A-Za-z0-9_]{22,}/,
  /sk_live_[0-9a-zA-Z]{24,}/,
  /rk_live_[0-9a-zA-Z]{24,}/,
  /xox[baprs]-[0-9a-zA-Z-]{10,}/,
  /AIza[0-9A-Za-z_-]{35}/,
  /sk-ant-[A-Za-z0-9_-]{40,}/,
  /-----BEGIN (RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /(api[_-]?key|apikey|api[_-]?secret)\s*[:=]\s*['"][A-Za-z0-9/+=]{16,}['"]/i,
  /(postgres|mysql|mongodb|redis):\/\/[^:]+:[^@]+@/i,
  /(password|passwd|pwd)\s*[:=]\s*['"][^'"]{8,}['"]/i,
  /(secret|token|credential)\s*[:=]\s*['"][A-Za-z0-9/+=]{16,}['"]/i,

  /-----BEGIN [A-Z ]*PRIVATE KEY/,
  /(^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/,
  /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@/i,
  /\b(Bearer|Basic)\s+(?=[A-Za-z0-9._~+/-]*\d)[A-Za-z0-9._~+/-]{8,}/i,

  /PuTTY-User-Key-File-\d/,
  /ASIA[0-9A-Z]{16}/,
  /glpat-[A-Za-z0-9_-]{20,}/,
  /npm_[A-Za-z0-9]{36}/,
  /hf_[A-Za-z0-9]{30,}/,
];

// A long unbroken string with letters and digits, as keys have. Web addresses are looked at piece by piece.
const looksRandom = (word) => /^[A-Za-z0-9+/_=.~-]{20,}$/.test(word) && /\d/.test(word) && /[A-Za-z]/.test(word)
  && word.split(/[-_./=]/).some((part) => part.length >= 16 && /\d/.test(part) && /[A-Za-z]/.test(part));

// A credential field or header and what follows it: `password: x`, `DB_TOKEN=x`, `"apiKey": "x"`, `X-Api-Key: x`,
// `--password x`. A plural or a longer word (`max_tokens`, `tokenizer`) is not such a field.
const FIELD = new RegExp([
  /(?<![\p{L}\p{N}_])(?<flag>--)?(?<name>[\p{L}\p{N}_.-]{0,40}?(?:password|passwd|passphrase|passcode|pwd|secret|token|credential|authorization|cookie|(?:api|access|private|secret|auth|account)[ _-]?key|mật khẩu|mat khau)(?<suffix>[_-][\p{L}\p{N}_-]{0,40}|\d{1,3})?)/,
  /["'`“”‘’]?(?:(?<sign>\s*(?::=|=>|={1,3}|:(?![:/])))\s*|(?<space>\s+))/,
].map(({ source }) => source).join(''), 'giu');

const ABOUT_THE_FIELD = /[_-](?:counts?|types?|limits?|endpoints?|urls?|uris?|length|size|names?|ids?|expir\w*|expires\w*|ttl|policy|policies|fields?|min|max|format|header|file|path)$/iu;
// Values that clearly stand for another one. Only as a whole: "$ecret" and "<3 my dog" are values.
const NAMED_ELSEWHERE = /^(?:<[^<>]*>|\$\{[^{}]*\}|\$\([^()]*\)|\{\{[^{}]*\}\}|\$[A-Z][A-Z0-9_]*|%[A-Z][A-Z0-9_]*%)$/;
const LEFT_OUT = /^(?:\*{3,}|\.{3}|…|x{3,}|example|placeholder|\[?redacted\]?|change[_-]?me|your(?:[_-][a-z]+)*[_-](?:key|token|secret|password|passphrase|credentials?|value))$/i;
const TYPES = /^(?:string|str|text|char|varchar|number|int|integer|boolean|bool|bytes|object|any|array|null|none|nil|undefined|true|false|required|optional)$/i;
const standsForAnother = (value) => NAMED_ELSEWHERE.test(value) || LEFT_OUT.test(value) || TYPES.test(value);

// Words that go on talking about the field instead of giving a value. Only where the value is not in quotes.
const TOPIC_WORDS = new Set(`
a an the this that these my your and or vs versus of for to in on at by from with without into as if not no never
how what why when where which who whose is are was were be been does do did can could should would may must will has have
best good common new old valid invalid expired missing required optional wrong incorrect empty unknown denied mismatch error errors failed
string str text char varchar number int integer boolean bool bytes object any array null none nil undefined true false
option options flag flags argument arguments parameter parameters value values header headers scheme type field file prefix format work works used using
authentication auth authorization bearer basic digest token tokens
là làm có cách tại vì khi thế bao gì nào như và hay hoặc của cho không`.trim().split(/\s+/));

const CLOSING = { '"': '"', "'": "'", '`': '`', '“': '”', '‘': '’' };
const SCHEME = /^(?:bearer|basic|digest|token|negotiate|apikey)(?![\p{L}\p{N}])\s*/iu;

/**
 * The value when `rest` begins with a quote, else null. Only what follows the field counts: quotes and apostrophes
 * elsewhere in the question say nothing about this one. Without its closing quote, the value goes on to the end.
 */
function quotedValue(rest) {
  const [begin, run, quote] = /^[([\s]*((["'`“‘])\2*)/.exec(rest) ?? [];
  if (!quote) return null;
  const isPair = run.length === 2; // nothing between them
  const inside = rest.slice(begin.length);
  // An apostrophe inside a word closes nothing.
  const end = isPair ? 0 : inside.search(new RegExp(`${CLOSING[quote]}(?![\\p{L}\\p{N}])`, 'u'));
  const value = (end < 0 ? inside : inside.slice(0, end)).trim();
  if (value || end < 0) return value;
  const after = inside.slice(isPair ? 0 : 1);
  if (/^[,;})\]]/.test(after)) return ''; // the next part of some code
  return /^[?.:!]*(?:\s|$)/.test(after) && !(isPair && after.includes(run)) ? '' : after; // ''value''
}

function hasValueInField(text) {
  for (const { groups, index, 0: match } of text.matchAll(FIELD)) {
    if (groups.space && !groups.flag) continue; // "token lifetime"
    if (groups.suffix && ABOUT_THE_FIELD.test(groups.suffix)) continue;
    let rest = text.slice(index + match.length);
    if (/cookie$/i.test(groups.name)) {
      const [, name] = /^["'`“‘]?\s*([\w.-]+)=[^\s;]/.exec(rest) ?? [];
      if (!name || /^(?:samesite|path|domain|max-age|expires|priority)$/i.test(name)) continue;
      return true;
    }
    const isAuthorization = /authorization$/i.test(groups.name);
    if (isAuthorization) rest = rest.replace(SCHEME, '');
    let quoted = quotedValue(rest);
    if (quoted !== null) {
      if (isAuthorization) quoted = quoted.replace(SCHEME, '');
      if (!quoted || standsForAnother(quoted)) continue;
      return true;
    }
    if (/^(?:<[^<>]*>|\$\{[^{}]*\}|\$\([^()]*\)|\{\{[^{}]*\}\})(?![\p{L}\p{N}])/u.test(rest)) continue; // may have spaces inside
    const word = /^[^\s"'`]*/.exec(rest)[0];
    const value = word.replace(/^[([{]+/, '').replace(/[?.,;:!)}\]]+$/, '');
    if (!value || standsForAnother(word) || standsForAnother(value) || TOPIC_WORDS.has(value.toLowerCase())) continue;
    if (/pwd$/i.test(groups.name) && /^[/~.]/.test(value)) continue; // the working folder
    return true;
  }
  return false;
}

export function containsSecret(text) {
  // Also look at the text without invisible characters and with look-alike letters made plain.
  return [text, text.normalize('NFKC').replace(/\p{Cf}/gu, '')].some((version) =>
    SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(version))
    || hasValueInField(version)
    || (SECRET_KEYWORD_PATTERNS.some((pattern) => pattern.test(version)) && version.split(/[\s'"`,;:()[\]{}<>?&]+/).some(looksRandom)));
}

/** Why the question may not be sent, or null. Never repeats any part of the question. */
export function questionProblem(question) {
  if (typeof question !== 'string' || question.trim() === '') return { code: 'usage', message: 'The question is empty.' };
  if (question.length > MAX_QUESTION_LENGTH) {
    return { code: 'refused', message: `The question is too long: ${question.length} characters, at most ${MAX_QUESTION_LENGTH} are allowed.` };
  }
  if (containsSecret(question)) {
    return { code: 'refused', message: 'The question seems to contain a secret, such as a key, token or password. Nothing was sent. Ask again without it.' };
  }
  return null;
}
