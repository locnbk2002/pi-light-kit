// Decides whether a question may leave this machine. A question that only talks about secrets ("how long do
// OAuth tokens live?") is fine; one that carries a secret value is not.
import { createRequire } from 'node:module';

const { SECRET_KEYWORD_PATTERNS } = createRequire(import.meta.url)('../../extensions/kit-runtime/hooks/lib/secret-keywords.cjs');

export const MAX_QUESTION_LENGTH = 2000;

// Every pattern of skills/security/references/secret-patterns.md (a test keeps the two in step), then the
// shapes named by the git skill and the context firewall, then a few common token formats.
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
  /\b[A-Z0-9_]*(TOKEN|SECRET|PASSWORD|PASSWD|APIKEY|API_KEY|ACCESS_KEY)[A-Z0-9_]*=(?![<$*])\S{4,}/i,
  /--(token|password|secret|api-key|access-key)(=|\s+)(?![<$*-])(?=\S*\d)\S{6,}/i,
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

export function containsSecret(text) {
  // Also look at the text without invisible characters and with look-alike letters made plain.
  return [text, text.normalize('NFKC').replace(/\p{Cf}/gu, '')].some((version) =>
    SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(version))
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
