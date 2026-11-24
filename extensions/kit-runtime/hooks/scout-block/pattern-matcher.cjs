#!/usr/bin/env node
/**
 * pattern-matcher.cjs - Gitignore-spec compliant pattern matching
 *
 * Uses 'ignore' package for .pikitignore parsing and path matching.
 * Supports negation patterns (!) for allowlisting.
 */

const Ignore = require('./vendor/ignore.cjs');
const fs = require('fs');
const path = require('path');

// Default patterns if .pikitignore doesn't exist or is empty
// Only includes directories with HEAVY file counts (1000+ files typical)
const DEFAULT_PATTERNS = [
  // JavaScript/TypeScript - package dependencies & build outputs
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  // Python - virtualenvs & cache
  '__pycache__',
  '.venv',
  'venv',
  // Go/PHP - vendor dependencies
  'vendor',
  // Rust/Java - compiled outputs
  'target',
  // Version control
  '.git',
  // Test coverage (can be large with reports)
  'coverage',
];

/**
 * Parse ignore-file content into patterns: one per line, blank lines and
 * `#` comments dropped.
 * @param {string} content
 * @returns {string[]}
 */
function parsePatterns(content) {
  return String(content)
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));
}

const SECTION_HEADER = /^\[([A-Za-z][A-Za-z0-9_-]*)\]$/;
const KNOWN_SECTIONS = new Set(['scout', 'privacy']);

/**
 * Split a sectioned `.pikitignore` into its `[scout]` and `[privacy]` pattern
 * lists. Lines before any header belong to `[scout]` (legacy headerless
 * files). An unknown header sends the rest of the file to no section and logs
 * one warning, so a typo never widens either list.
 * @param {string} text
 * @returns {{scout: string[], privacy: string[]}}
 */
function parseSections(text) {
  const sections = { scout: [], privacy: [] };
  let current = 'scout';
  let warned = false;
  for (const line of parsePatterns(text)) {
    const header = SECTION_HEADER.exec(line);
    if (header) {
      const name = header[1].toLowerCase();
      if (KNOWN_SECTIONS.has(name)) {
        current = name;
      } else {
        current = null;
        if (!warned) {
          console.error(`WARN: .pikitignore has unknown section [${header[1]}]; its lines are ignored`);
          warned = true;
        }
      }
      continue;
    }
    if (current) sections[current].push(line);
  }
  return sections;
}

function readPatternsFromFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return [];
  }

  try {
    return parseSections(fs.readFileSync(filePath, 'utf-8')).scout;
  } catch (error) {
    console.error('WARN: Failed to read .pikitignore:', error.message);
    return [];
  }
}

/**
 * Load patterns from the shipped .pikitignore plus an optional project override.
 * Falls back to DEFAULT_PATTERNS if the shipped file doesn't exist or is empty.
 *
 * @param {string} ckignorePath - Path to shipped/global .pikitignore file
 * @param {string} [projectCkignorePath] - Optional project-local .pikitignore path
 * @returns {string[]} Array of patterns
 */
function loadPatterns(ckignorePath, projectCkignorePath) {
  const shippedPatterns = readPatternsFromFile(ckignorePath);
  const projectPatterns = readPatternsFromFile(projectCkignorePath);
  const basePatterns = shippedPatterns.length > 0 ? shippedPatterns : DEFAULT_PATTERNS;
  return [...basePatterns, ...projectPatterns];
}

/**
 * Create a matcher from patterns
 * Normalizes patterns to match anywhere in the path tree
 *
 * @param {string[]} patterns - Array of patterns from .pikitignore
 * @returns {Object} Matcher object with ig instance and pattern info
 */
function createMatcher(patterns) {
  const ig = Ignore();

  // Normalize patterns to match anywhere in path tree
  // e.g., "node_modules" becomes "**\/node_modules" and "**\/node_modules/**"
  const normalizedPatterns = [];

  for (const p of patterns) {
    if (p.startsWith('!')) {
      // Negation pattern - un-ignore
      const inner = p.slice(1);
      if (inner.includes('/') || inner.includes('*')) {
        // Already has path or glob - use as-is
        normalizedPatterns.push(p);
      } else {
        // Simple dir name - match anywhere
        normalizedPatterns.push(`!**/${inner}`);
        normalizedPatterns.push(`!**/${inner}/**`);
      }
    } else {
      // Block pattern
      if (p.includes('/') || p.includes('*')) {
        // Already has path or glob - use as-is
        normalizedPatterns.push(p);
      } else {
        // Simple dir name - match the dir and contents anywhere
        normalizedPatterns.push(`**/${p}`);
        normalizedPatterns.push(`**/${p}/**`);
        // Also match at root
        normalizedPatterns.push(p);
        normalizedPatterns.push(`${p}/**`);
      }
    }
  }

  ig.add(normalizedPatterns);

  return {
    ig,
    patterns: normalizedPatterns,
    original: patterns
  };
}

/**
 * Check if a path should be blocked
 *
 * @param {Object} matcher - Matcher object from createMatcher
 * @param {string} testPath - Path to test
 * @returns {Object} { blocked: boolean, pattern?: string }
 */
function matchPath(matcher, testPath) {
  if (!testPath || typeof testPath !== 'string') {
    return { blocked: false };
  }

  // Normalize path separators (Windows backslash to forward slash)
  let normalized = testPath.replace(/\\/g, '/');

  // Strip Windows drive prefix ("C:/Users/x" -> "/Users/x", "C:src" -> "src").
  // The ignore lib throws a RangeError on drive-qualified paths when running
  // on win32, which would otherwise make every absolute path fail open.
  normalized = normalized.replace(/^[a-zA-Z]:/, '');

  // Strip leading ./, / and ../ in any order until none is left: the ignore lib
  // requires a relative path and throws on prefixes such as ".//".
  let previous;
  do {
    previous = normalized;
    if (normalized.startsWith('./')) normalized = normalized.slice(2);
    while (normalized.startsWith('/')) normalized = normalized.slice(1);
    while (normalized.startsWith('../')) normalized = normalized.slice(3);
  } while (normalized !== previous);

  // Drop `.`, `..`, and other dot-only segments: the ignore lib throws on
  // them, and none of them names a directory a pattern can block.
  normalized = normalized.split('/').filter(segment => segment && !/^\.+$/.test(segment)).join('/');

  // Empty after normalization, or still not a valid relative path (a command-text
  // token such as a regex), is not a blockable path. Never let the ignore lib
  // throw: the sentinel would turn the crash into a blocked command.
  if (!normalized || !Ignore.isPathValid(normalized)) {
    return { blocked: false };
  }

  // Check if path is ignored (blocked)
  const blocked = matcher.ig.ignores(normalized);

  if (blocked) {
    // Find which original pattern matched for error message
    const matchedPattern = findMatchingPattern(matcher.original, normalized);
    return { blocked: true, pattern: matchedPattern };
  }

  return { blocked: false };
}

/**
 * Find which original pattern matched (for error messages)
 *
 * @param {string[]} originalPatterns - Original patterns from .pikitignore
 * @param {string} path - The path that was blocked
 * @returns {string} The pattern that matched
 */
function findMatchingPattern(originalPatterns, path) {
  for (const p of originalPatterns) {
    if (p.startsWith('!')) continue; // Skip negations

    // Simple substring check for common cases
    const pattern = p.replace(/\*\*/g, '').replace(/\*/g, '');
    if (pattern && path.includes(pattern)) {
      return p;
    }

    // For more complex patterns, use ignore to test individually
    const tempIg = Ignore();
    if (p.includes('/') || p.includes('*')) {
      tempIg.add(p);
    } else {
      tempIg.add([`**/${p}`, `**/${p}/**`, p, `${p}/**`]);
    }

    if (tempIg.ignores(path)) {
      return p;
    }
  }

  return originalPatterns.find(p => !p.startsWith('!')) || 'unknown';
}

module.exports = {
  parsePatterns,
  parseSections,
  loadPatterns,
  createMatcher,
  matchPath,
  findMatchingPattern,
  DEFAULT_PATTERNS
};
