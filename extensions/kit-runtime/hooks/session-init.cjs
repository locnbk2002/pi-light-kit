#!/usr/bin/env node
/**
 * SessionStart Hook - Initializes session environment with project detection
 *
 * Fires: Once per session (startup, resume, clear, compact)
 * Purpose: Load config, detect project info, persist to env vars, output context
 *
 * Exit Codes:
 *   0 - Success (non-blocking, allows continuation)
 *
 * Core detection logic extracted to lib/project-detector.cjs for OpenCode plugin reuse.
 */

// Crash wrapper
try {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const {
    loadConfig,
    createSessionStateContext,
    readSessionState,
    updateSessionState,
    resolvePlanPath,
    isHookEnabled
  } = require('./lib/kit-config-utils.cjs');
  const { LOG_FILE: HOOK_LOG_FILE, createHookTimer, logHook, logHookCrash } = require('./lib/hook-logger.cjs');
  const { loadProjectCheckpoint, refreshStatuslineSnapshot } = require('./lib/session-state-manager.cjs');
  const { createEmptyActivitySnapshot } = require('./lib/statusline-session-cache.cjs');
  const { renderSessionState, safeDisplayValue } = require('./lib/session-state-renderer.cjs');

  // Early exit if hook disabled in config
  if (!isHookEnabled('session-init')) {
    process.exit(0);
  }

  // Import shared project detection logic
  const {
    detectProjectType,
    detectPackageManager,
    detectFramework,
    getGitBranch,
    getGitRoot,
    getCodingLevelStyleName,
    getCodingLevelGuidelines,
    buildContextOutput
  } = require('./lib/project-detector.cjs');

/**
 * One-time cleanup for orphaned .shadowed/ directories from the disabled skill-dedup hook.
 * The hook is disabled, but existing orphaned skills still need recovery on startup.
 */
function cleanupOrphanedShadowedSkills() {
  const shadowedDir = path.join(process.cwd(), '.claude', 'skills', '.shadowed');
  if (!fs.existsSync(shadowedDir)) return { restored: [], skipped: [], kept: [] };

  const skillsDir = path.join(process.cwd(), '.claude', 'skills');
  const restored = [];
  const skipped = [];
  const kept = [];

  try {
    const entries = fs.readdirSync(shadowedDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const src = path.join(shadowedDir, entry.name);
      const dest = path.join(skillsDir, entry.name);

      try {
        if (!fs.existsSync(dest)) {
          fs.renameSync(src, dest);
          restored.push(entry.name);
          continue;
        }

        const orphanedSkill = path.join(src, 'SKILL.md');
        const localSkill = path.join(dest, 'SKILL.md');
        if (fs.existsSync(orphanedSkill) && fs.existsSync(localSkill)) {
          const orphanedContent = fs.readFileSync(orphanedSkill, 'utf8');
          const localContent = fs.readFileSync(localSkill, 'utf8');
          if (orphanedContent === localContent) {
            fs.rmSync(src, { recursive: true, force: true });
            skipped.push(entry.name);
          } else {
            kept.push(entry.name);
          }
        } else {
          fs.rmSync(src, { recursive: true, force: true });
          skipped.push(entry.name);
        }
      } catch (error) {
        process.stderr.write(`[session-init] Failed to process "${entry.name}": ${error.message}\n`);
      }
    }

    const manifestFile = path.join(shadowedDir, '.dedup-manifest.json');
    if (fs.existsSync(manifestFile)) fs.unlinkSync(manifestFile);
    if (fs.existsSync(shadowedDir) && fs.readdirSync(shadowedDir).length === 0) {
      fs.rmdirSync(shadowedDir);
    }

    return { restored, skipped, kept };
  } catch (error) {
    process.stderr.write(`[session-init] Shadowed cleanup error: ${error.message}\n`);
    return { restored, skipped, kept };
  }
}

/**
 * Detect if this session is running inside an Agent Team.
 * Scans ~/.claude/teams/ for the team that belongs to this session: Claude Code
 * names a session's team `session-<first 8 chars of the session id>` and keeps
 * session ids in the team config. Any other team directory belongs to another
 * session (one that crashed can leave its directory behind), so it is ignored.
 * Note: Team lifecycle (creation/cleanup) is managed by Claude Code, not this hook.
 * @param {string|null} sessionId - The SessionStart payload's session id
 * @returns {{ teamName: string, memberCount: number } | null}
 */
function detectAgentTeam(sessionId) {
  if (!sessionId || typeof sessionId !== 'string') return null;
  try {
    const teamsDir = path.join(os.homedir(), '.claude', 'teams');
    if (!fs.existsSync(teamsDir)) return null;

    const defaultTeamName = `session-${sessionId.slice(0, 8)}`;
    const teams = fs.readdirSync(teamsDir, { withFileTypes: true });
    for (const entry of teams) {
      if (!entry.isDirectory()) continue;
      const configPath = path.join(teamsDir, entry.name, 'config.json');
      if (!fs.existsSync(configPath)) continue;
      try {
        const raw = fs.readFileSync(configPath, 'utf8');
        if (entry.name !== defaultTeamName && !raw.includes(sessionId)) continue;
        const config = JSON.parse(raw);
        if (config.members && config.members.length > 0) {
          return { teamName: entry.name, memberCount: config.members.length };
        }
      } catch { /* skip malformed configs */ }
    }
    return null;
  } catch {
    return null;
  }
}

function shouldWarmStatuslineCache(source, snapshot) {
  if (!['startup', 'resume', 'compact'].includes(source)) return false;
  return !snapshot || snapshot.warmed !== true;
}

function pathsReferToSameLocation(left, right) {
  if (!left || !right) return false;
  const normalize = value => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

/**
 * Main hook execution
 */
async function main() {
  const timer = createHookTimer('session-init', { event: 'SessionStart' });
  try {
    const shadowedCleanup = cleanupOrphanedShadowedSkills();
    const stdin = fs.readFileSync(0, 'utf-8').trim();
    const data = stdin ? JSON.parse(stdin) : {};
    const source = data.source || 'unknown';
    const sessionId = data.session_id || null;

    const sessionContext = createSessionStateContext({
      sessionId,
      cwd: data.cwd || process.cwd(),
      bindSession: true
    });
    const existingSession = sessionContext ? readSessionState(sessionContext) : null;

    const baseDir = sessionContext?.sessionLaunchRoot || data.cwd || process.cwd();

    const config = loadConfig({ cwd: baseDir });
    const sessionStateEnabled = config.hooks?.['session-state'] !== false;

    const detections = {
      type: detectProjectType(config.project?.type, baseDir),
      pm: detectPackageManager(config.project?.packageManager, baseDir),
      framework: detectFramework(config.project?.framework, baseDir)
    };

    // Resolve plan - now returns { path, resolvedBy }
    let resolved = resolvePlanPath(sessionContext, config);

    if (sessionContext) {
      updateSessionState(sessionContext, prev => ({
        ...prev,
        activePlan: prev.activePlan || (resolved.resolvedBy === 'session' ? resolved.path : null),
        suggestedPlan: resolved.resolvedBy === 'branch' ? resolved.path : null,
        timestamp: Date.now(),
        source,
        statusline: prev.statusline || createEmptyActivitySnapshot()
      }));
      resolved = resolvePlanPath(sessionContext, config);
    }

    if (sessionStateEnabled && sessionContext && shouldWarmStatuslineCache(source, existingSession?.statusline)) {
      await refreshStatuslineSnapshot(sessionContext, data);
    }

    // Keep startup metadata cheap. Expensive enrichment is intentionally deferred.
    const staticEnv = {
      nodeVersion: process.version,
      osPlatform: process.platform,
      gitBranch: getGitBranch(),
      gitRoot: getGitRoot(),
      user: process.env.USERNAME || process.env.USER || process.env.LOGNAME || os.userInfo().username,
      locale: process.env.LANG || '',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      claudeSettingsDir: path.resolve(__dirname, '..')
    };

    // Agent Teams detection, used for console output
    const teamInfo = detectAgentTeam(sessionId);

    const displaySource = ['startup', 'resume', 'clear', 'compact'].includes(source) ? source : 'unknown';
    console.log(`Session ${displaySource}. ${safeDisplayValue(buildContextOutput(config, detections, resolved, staticEnv.gitRoot), 4096)}`);

    const hasCleanup =
      shadowedCleanup.restored.length > 0 ||
      shadowedCleanup.skipped.length > 0 ||
      shadowedCleanup.kept.length > 0;
    if (hasCleanup) {
      console.log(`\n[!] SKILL-DEDUP CLEANUP:`);
      console.log(`Recovered orphaned .shadowed/ directory from disabled skill-dedup hook.`);
      if (shadowedCleanup.restored.length > 0) {
        console.log(`Restored ${shadowedCleanup.restored.length} skill(s): ${shadowedCleanup.restored.join(', ')}`);
      }
      if (shadowedCleanup.skipped.length > 0) {
        console.log(`Removed ${shadowedCleanup.skipped.length} duplicate(s): ${shadowedCleanup.skipped.join(', ')}`);
      }
      if (shadowedCleanup.kept.length > 0) {
        console.log(`[!] Kept ${shadowedCleanup.kept.length} skill(s) for manual review (content differs): ${shadowedCleanup.kept.join(', ')}`);
        console.log(`    Review .claude/skills/.shadowed/ and merge changes manually.`);
      }
    }

    if (sessionStateEnabled && (source === 'startup' || source === 'compact')) {
      const recoveryState = source === 'compact'
        ? readSessionState(sessionContext)
        : loadProjectCheckpoint(sessionContext);
      const renderedState = renderSessionState({
        ...recoveryState,
        agents: source === 'compact' ? recoveryState?.statusline?.agents : undefined,
        todos: source === 'compact' ? recoveryState?.statusline?.todos : recoveryState?.todos
      }, source);
      if (renderedState) {
        console.log(`\n${renderedState}\n`);
        console.log(source === 'compact'
          ? 'Context was compacted. Re-read the active plan and todo list before continuing.'
          : 'Review the previous-session status data, then continue or start fresh.');
      }
    }

    // Agent Teams: Show team context if running inside a team (uses cached result)
    if (teamInfo) {
      console.log(`[i] Agent Team detected: "${teamInfo.teamName}" (${teamInfo.memberCount} members)`);
      console.log(`    Team config: ~/.claude/teams/${teamInfo.teamName}/config.json`);
      console.log(`    Use /ak-team skill for orchestration templates.`);
    }

    // Show the git root when running from a supported subdirectory.
    if (staticEnv.gitRoot && !pathsReferToSameLocation(staticEnv.gitRoot, process.cwd())) {
      console.log(`📁 Subdirectory mode: Plans/docs will be created in current directory`);
      console.log(`   Git root: ${safeDisplayValue(staticEnv.gitRoot)}`);
    }

    // Auto-compact can bypass AskUserQuestion approval gates.
    // When context is compacted mid-workflow, the summarization may lose "pending approval" state.
    // This warning reminds Claude to verify if user approval was pending before proceeding.
    // Upstream bug: Claude Code CLI should preserve pending interactive state during compaction.
    if (source === 'compact') {
      console.log(`\n⚠️ CONTEXT COMPACTED - APPROVAL STATE CHECK:`);
      console.log(`If you were waiting for user approval via AskUserQuestion (e.g., Step 4 review gate),`);
      console.log(`you MUST re-confirm with the user before proceeding. Do NOT assume approval was given.`);
      console.log(`Use AskUserQuestion to verify: "Context was compacted. Please confirm approval to continue."`);

      // Compaction can drop the record of background processes started earlier
      // this session (PIDs, ports, worktrees). Surface a reconcile-and-clean
      // reminder here -- SessionStart:compact output reaches the model, whereas
      // PreCompact stdout does not -- so orphaned dev servers do not accumulate.
      console.log(`\n🧹 ORPHAN PROCESS CHECK:`);
      console.log(`Before continuing, reconcile the background processes you started earlier this`);
      console.log(`session (dev servers, watchers, tunnels). Note the still-needed ones (command,`);
      console.log(`PID, port, worktree) and stop the rest so orphaned processes do not pile up and`);
      console.log(`exhaust device memory. See .claude/rules/process-management.md.`);

      // Context recovery. The PreCompact hook (precompact-capture.cjs) records
      // the derivable orientation anchors before compaction; surface them here,
      // where hook output reaches the model, and remind the agent to re-establish
      // the parts a hook cannot derive (issues/PRs, plan phase, done vs pending
      // work, and the reasoning behind in-flight decisions).
      const recovery = readSessionState(sessionContext)?.compactRecovery;
      console.log(`\n🧭 CONTEXT RECOVERY:`);
      // Only the machine-derived Git anchors count here. The active plan comes
      // from the checkpoint pipeline, not from the capture, so it must not mask
      // a capture that derived no location.
      let gitAnchorsShown = false;
      if (recovery) {
        if (recovery.worktree) { console.log(`  Worktree: ${safeDisplayValue(recovery.worktree)}`); gitAnchorsShown = true; }
        if (recovery.mainRoot) { console.log(`  Root project: ${safeDisplayValue(recovery.mainRoot)}`); gitAnchorsShown = true; }
        if (recovery.branch || recovery.head) {
          const location = recovery.branch ? safeDisplayValue(recovery.branch) : 'detached HEAD';
          console.log(`  Branch: ${location}${recovery.head ? ` @ ${safeDisplayValue(recovery.head)}` : ''}${recovery.dirtyCount ? ` (${recovery.dirtyCount} uncommitted)` : ''}`);
          gitAnchorsShown = true;
        }
        if (recovery.activePlan) console.log(`  Active plan: ${safeDisplayValue(recovery.activePlan)}`);
      }
      // A capture that skipped or derived nothing used to fall through to the
      // generic prose below, which reads exactly like a normal compaction. Name
      // the gap instead, so the missing anchors are attributable.
      if (!recovery) {
        console.log(`  Orientation anchors unavailable (precompact-capture persisted nothing for this session; see ${safeDisplayValue(HOOK_LOG_FILE)}).`);
      } else if (recovery.anchorsUnavailable || !gitAnchorsShown) {
        console.log(`  Orientation anchors unavailable (precompact-capture: ${safeDisplayValue(recovery.anchorsUnavailable || 'unknown')}).`);
      }
      console.log(`Re-establish before continuing: the issues/PRs in flight, the active plan and`);
      console.log(`current phase, what is done vs. still pending, any failures and their cause, and`);
      console.log(`why the current approach was chosen. Re-read the active plan and notes first.`);
    }

    // Auto-inject coding level guidelines (if not disabled). Resolve styles from
    // the hook's own install root (claudeSettingsDir = __dirname/..): the runtime
    // root for a native install (~/.claude or <project>/.claude) or the plugin
    // root for plugin delivery. getCodingLevelGuidelines probes the active
    // output-styles/ layout then the legacy/build .agentkit/ sidecar.
    const codingLevel = config.codingLevel ?? -1;
    const guidelines = getCodingLevelGuidelines(codingLevel, staticEnv.claudeSettingsDir);
    if (guidelines) {
      console.log(`\n${guidelines}`);
    }

    if (config.assertions?.length > 0) {
      console.log(`\nUser Assertions:`);
      config.assertions.forEach((assertion, i) => {
        console.log(`  ${i + 1}. ${assertion}`);
      });
    }

    timer.end({ status: 'ok', exit: 0, note: source || 'session-start' });
    process.exit(0);
  } catch (error) {
    console.error(`SessionStart hook error: ${error.message}`);
    logHookCrash('session-init', error, { event: 'SessionStart' });
    process.exit(0);
  }
  }

  main();
} catch (e) {
  try {
    const { logHookCrash } = require('./lib/hook-logger.cjs');
    logHookCrash('session-init', e, { event: 'SessionStart' });
  } catch (_) {}
  process.exit(0); // fail-open
}
