#!/usr/bin/env python3
"""Apply the restart-safety and diagnostics fix to SF009/Icy."""
from pathlib import Path
import sys

ROOT = Path.cwd()
TARGET = ROOT / "runner" / "start.mjs"

if not TARGET.is_file():
    raise SystemExit("Error: run this script from the root of your Icy checkout (runner/start.mjs was not found).")

source = TARGET.read_text(encoding="utf-8")
original = source


def replace_once(old: str, new: str, label: str) -> None:
    global source
    count = source.count(old)
    if count != 1:
        raise SystemExit(f"Patch aborted: expected one match for {label}, found {count}. No files were changed.")
    source = source.replace(old, new, 1)

old_publish = '''// ---------------------------------------------------------------- publishing
/**
 * Publishes `state` as a single-commit orphan branch. A fresh repository is
 * used so the branch never accumulates history, and the credentials that
 * actions/checkout configured for this workspace are reused for the push.
 */
function publish(state, message) {
  if (!PUBLISH) {
    log("PUBLISH=false, skipping git publish");
    return;
  }
  const dir = path.join(RUNTIME, "publish");
  const remote = tryGit(["config", "--get", "remote.origin.url"]);
  if (!remote) throw new Error("no origin remote: run this inside a checkout");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "publish", dir], ROOT);
  git(["remote", "add", "origin", remote], dir);
  const extraHeaders = tryGit(["config", "--get-all", "http.https://github.com/.extraheader"]);
  for (const header of (extraHeaders || "").split("\\n").filter(Boolean)) {
    git(["config", "--add", "http.https://github.com/.extraheader", header], dir);
  }
  fs.writeFileSync(path.join(dir, "config.json"), `${JSON.stringify(state, null, 2)}\\n`);
  fs.writeFileSync(path.join(dir, "sub.txt"), `${state.subscription}\\n`);
  git(["add", "--", "config.json", "sub.txt"], dir);
  git([...BOT, "commit", "-q", "-m", message], dir);
  git(["push", "--force", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`], dir);
  log(`published ${state.status} state to origin/${BRANCH}`);
}
/** Marks the currently published config as offline without losing its links. */
function publishOffline() {
  if (!PUBLISH) return;
  const dir = path.join(RUNTIME, "offline");
  const remote = tryGit(["config", "--get", "remote.origin.url"]);
  if (!remote) return;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "publish", dir], ROOT);
  git(["remote", "add", "origin", remote], dir);
  const extraHeaders = tryGit(["config", "--get-all", "http.https://github.com/.extraheader"]);
  for (const header of (extraHeaders || "").split("\\n").filter(Boolean)) {
    git(["config", "--add", "http.https://github.com/.extraheader", header], dir);
  }
  if (tryGit(["fetch", "--depth=1", "origin", BRANCH], dir) === null) {
    log(`origin/${BRANCH} does not exist yet, nothing to mark offline`);
    return;
  }
  git(["checkout", "-q", "FETCH_HEAD"], dir);
  const file = path.join(dir, "config.json");
  if (!fs.existsSync(file)) return;
  const state = { ...JSON.parse(fs.readFileSync(file, "utf8")), status: "offline", updatedAt: new Date().toISOString() };
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\\n`);
  git(["add", "--", "config.json"], dir);
  git([...BOT, "commit", "-q", "-m", "runner stopped: mark config offline"], dir);
  git(["push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`], dir);
  log(`marked origin/${BRANCH} offline`);
}
'''

new_publish = '''// ---------------------------------------------------------------- publishing
/** Prepare an isolated repository while reusing checkout's short-lived token. */
function preparePublishRepo(dir) {
  const remote = tryGit(["config", "--get", "remote.origin.url"]);
  if (!remote) throw new Error("no origin remote: run this inside a checkout");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "publish", dir], ROOT);
  git(["remote", "add", "origin", remote], dir);
  const extraHeaders = tryGit(["config", "--get-all", "http.https://github.com/.extraheader"]);
  for (const header of (extraHeaders || "").split("\\n").filter(Boolean)) {
    git(["config", "--add", "http.https://github.com/.extraheader", header], dir);
  }
  return dir;
}

/** Read the current branch head and its config without checking it out. */
function fetchPublishedSnapshot(dir) {
  try {
    git(["fetch", "--depth=1", "origin", BRANCH], dir);
  } catch (error) {
    // Distinguish a not-yet-created branch from authentication/network errors.
    const refs = tryGit(["ls-remote", "--heads", "origin", `refs/heads/${BRANCH}`], dir);
    if (refs === "") return { sha: null, state: null };
    throw new Error(`could not fetch origin/${BRANCH}: ${error.message}`);
  }

  const sha = git(["rev-parse", "FETCH_HEAD"], dir);
  const raw = tryGit(["show", "FETCH_HEAD:config.json"], dir);
  let state = null;
  if (raw) {
    try { state = JSON.parse(raw); } catch { /* malformed prior state: caller can report/replace it */ }
  }
  return { sha, state };
}

function runVersion(state) {
  const id = Number(state?.run?.runId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const attemptValue = Number(state?.run?.runAttempt ?? 1);
  const attempt = Number.isSafeInteger(attemptValue) && attemptValue > 0 ? attemptValue : 1;
  return { id, attempt };
}

/** True when another, newer workflow run/attempt already owns the public branch. */
function isSuperseded(publishedState, incomingState) {
  const current = runVersion(publishedState);
  if (!current) return false;
  const incoming = runVersion(incomingState) ?? runVersion({ run: {
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT
  } });
  if (!incoming) return true;
  return current.id > incoming.id || (current.id === incoming.id && current.attempt > incoming.attempt);
}

/**
 * Publishes `state` as a one-commit orphan branch. A lease prevents an older
 * run from overwriting a branch update made after its fetch (compare-and-swap).
 * Returns false when a newer run already owns the branch.
 */
function publish(state, message) {
  if (!PUBLISH) {
    log("PUBLISH=false, skipping git publish");
    return true;
  }

  const dir = preparePublishRepo(path.join(RUNTIME, "publish"));
  const snapshot = fetchPublishedSnapshot(dir);
  if (isSuperseded(snapshot.state, state)) {
    log(`publish skipped: a newer workflow run already owns origin/${BRANCH}`);
    return false;
  }

  fs.writeFileSync(path.join(dir, "config.json"), `${JSON.stringify(state, null, 2)}\\n`);
  fs.writeFileSync(path.join(dir, "sub.txt"), `${state.subscription}\\n`);
  git(["add", "--", "config.json", "sub.txt"], dir);
  git([...BOT, "commit", "-q", "-m", message], dir);

  // Empty expected SHA means the branch must not exist yet. Otherwise the
  // remote must still be exactly the commit observed above.
  const lease = `--force-with-lease=refs/heads/${BRANCH}:${snapshot.sha ?? ""}`;
  try {
    git(["push", lease, "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`], dir);
  } catch (error) {
    const latest = fetchPublishedSnapshot(dir);
    if (isSuperseded(latest.state, state)) {
      log(`publish skipped after race: a newer workflow run owns origin/${BRANCH}`);
      return false;
    }

    // Some repositories protect the config branch against force-pushes. In
    // that case, fall back to a normal fast-forward commit on the current tip.
    if (!latest.sha) throw error;
    const fallbackDir = preparePublishRepo(path.join(RUNTIME, "publish-fast-forward"));
    const fallbackSnapshot = fetchPublishedSnapshot(fallbackDir);
    if (isSuperseded(fallbackSnapshot.state, state)) {
      log(`fast-forward fallback skipped: a newer workflow run owns origin/${BRANCH}`);
      return false;
    }
    if (!fallbackSnapshot.sha) throw error;

    git(["checkout", "-q", "FETCH_HEAD"], fallbackDir);
    fs.writeFileSync(path.join(fallbackDir, "config.json"), `${JSON.stringify(state, null, 2)}\n`);
    fs.writeFileSync(path.join(fallbackDir, "sub.txt"), `${state.subscription}\n`);
    git(["add", "--", "config.json", "sub.txt"], fallbackDir);
    git([...BOT, "commit", "-q", "-m", message], fallbackDir);
    try {
      git(["push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`], fallbackDir);
    } catch (fallbackError) {
      const newest = fetchPublishedSnapshot(fallbackDir);
      if (isSuperseded(newest.state, state)) {
        log(`fast-forward fallback skipped after race: a newer workflow run owns origin/${BRANCH}`);
        return false;
      }
      throw new Error(`publish failed; force-push error: ${error.message}; fast-forward fallback error: ${fallbackError.message}`);
    }
    log(`published ${state.status} state using fast-forward fallback (branch protection may be enabled)`);
    return true;
  }

  log(`published ${state.status} state to origin/${BRANCH}`);
  return true;
}

/** Mark offline only if this exact workflow run/attempt still owns the config. */
function publishOffline() {
  if (!PUBLISH) return;

  const dir = preparePublishRepo(path.join(RUNTIME, "offline"));
  const snapshot = fetchPublishedSnapshot(dir);
  if (!snapshot.sha || !snapshot.state) {
    log(`origin/${BRANCH} does not exist or has no config.json; nothing to mark offline`);
    return;
  }

  const expectedRunId = process.env.GITHUB_RUN_ID;
  const expectedAttempt = process.env.GITHUB_RUN_ATTEMPT || "1";
  const publishedRunId = String(snapshot.state.run?.runId ?? "");
  const publishedAttempt = String(snapshot.state.run?.runAttempt ?? "1");
  if (expectedRunId && (publishedRunId !== expectedRunId || publishedAttempt !== expectedAttempt)) {
    log(`offline update skipped: branch belongs to run ${publishedRunId || "unknown"}/attempt ${publishedAttempt}, not ${expectedRunId}/attempt ${expectedAttempt}`);
    return;
  }

  git(["checkout", "-q", "FETCH_HEAD"], dir);
  const file = path.join(dir, "config.json");
  const state = { ...JSON.parse(fs.readFileSync(file, "utf8")), status: "offline", updatedAt: new Date().toISOString() };
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\\n`);
  git(["add", "--", "config.json"], dir);
  git([...BOT, "commit", "-q", "-m", "runner stopped: mark config offline"], dir);

  const lease = `--force-with-lease=refs/heads/${BRANCH}:${snapshot.sha}`;
  try {
    git(["push", lease, "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`], dir);
  } catch (error) {
    // The branch changed after our fetch (usually a new activation). Never
    // let the old run's cleanup overwrite the newly-published live config.
    log(`offline update skipped because origin/${BRANCH} changed during cleanup: ${error.message}`);
    return;
  }
  log(`marked origin/${BRANCH} offline`);
}
'''

replace_once(old_publish, new_publish, "publisher implementation")

old_child = '''  const handle = chunk => {
    const text = chunk.toString();
    fs.appendFileSync(path.join(RUNTIME, `${name}.log`), text);
    onOutput?.(text);
  };
  child.stdout.on("data", handle);
  child.stderr.on("data", handle);
  child.on("exit", (code, signal) => {
'''
new_child = '''  const handle = chunk => {
    const text = chunk.toString();
    fs.appendFileSync(path.join(RUNTIME, `${name}.log`), text);
    // Previously stderr/stdout were saved to files but never appeared in the
    // Actions log, hiding the real reason Xray/cloudflared failed to start.
    for (const line of text.split(/\\r?\\n/).filter(Boolean)) log(`[${name}] ${line}`);
    onOutput?.(text);
  };
  child.stdout.on("data", handle);
  child.stderr.on("data", handle);
  child.on("error", error => {
    log(`${name} spawn error: ${error.message}`);
    if (!shuttingDown) void shutdown(`${name} could not start`, 1);
  });
  child.on("exit", (code, signal) => {
'''
replace_once(old_child, new_child, "child-process diagnostics")

old_shutdown = '''  try {
    if (state) publish({ ...state, status: "offline", updatedAt: new Date().toISOString() }, "runner stopped: mark config offline");
  } catch (error) {
'''
new_shutdown = '''  try {
    if (state) {
      const updated = publish({ ...state, status: "offline", updatedAt: new Date().toISOString() }, "runner stopped: mark config offline");
      if (updated === false) log("offline publish skipped: this run no longer owns the public config");
    }
  } catch (error) {
'''
replace_once(old_shutdown, new_shutdown, "shutdown ownership guard")

old_initial_publish = '''  fs.writeFileSync(LINKS_FILE, JSON.stringify(state, null, 2));
  publish(state, `config online: ${host}`);
  for (const link of links) console.log(`[runner] ${link.name}: ${link.uri}`);
'''
new_initial_publish = '''  fs.writeFileSync(LINKS_FILE, JSON.stringify(state, null, 2));
  if (!publish(state, `config online: ${host}`)) {
    log("a newer workflow run already owns the config; stopping this run");
    await shutdown("superseded by a newer workflow run", 0);
    return;
  }
  for (const link of links) console.log(`[runner] ${link.name}: ${link.uri}`);
'''
replace_once(old_initial_publish, new_initial_publish, "initial publication guard")

old_run_meta = '''      runId: process.env.GITHUB_RUN_ID ?? null,
      sha: process.env.GITHUB_SHA ?? null
'''
new_run_meta = '''      runId: process.env.GITHUB_RUN_ID ?? null,
      runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? "1",
      sha: process.env.GITHUB_SHA ?? null
'''
replace_once(old_run_meta, new_run_meta, "workflow attempt metadata")

old_heartbeat = '''    try {
      publish(state, `heartbeat ${state.updatedAt}`);
    } catch (error) {
'''
new_heartbeat = '''    try {
      if (!publish(state, `heartbeat ${state.updatedAt}`)) {
        clearInterval(heartbeat);
        void shutdown("superseded by a newer workflow run", 0);
      }
    } catch (error) {
'''
replace_once(old_heartbeat, new_heartbeat, "heartbeat ownership guard")

old_catch = '''} catch (error) {
  log(`fatal: ${error.message}`);
  if (state) await shutdown("fatal error", 1);
  process.exit(1);
}
'''
new_catch = '''} catch (error) {
  log(`fatal: ${error.stack || error.message}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\\n## Runner failed\\n\\n\\`\\`\\`text\\n${error.stack || error.message}\\n\\`\\`\\`\\n`);
    } catch { /* summary is best-effort */ }
  }
  if (state) await shutdown("fatal error", 1);
  process.exit(1);
}
'''
replace_once(old_catch, new_catch, "fatal error diagnostics")

if source == original:
    raise SystemExit("Patch made no changes.")

backup = TARGET.with_suffix(TARGET.suffix + ".pre-activation-fix.bak")
if backup.exists():
    raise SystemExit(f"Backup already exists: {backup.name}. Move it aside before reapplying.")
backup.write_text(original, encoding="utf-8")
TARGET.write_text(source, encoding="utf-8")
print("Applied activation/restart-safety fix to runner/start.mjs")
print(f"Backup created: {backup.relative_to(ROOT)}")
print("Next: node --check runner/start.mjs && npm run build")
