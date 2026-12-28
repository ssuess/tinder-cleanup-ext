/**
 * Background service worker for Tinder Cleanup.
 * Handles match storage, rules engine, and unmatch execution.
 */

import type {
  MatchData,
  PreviewMatch,
  UserConfig,
  FilterRule,
  SessionState,
  UnmatchQueueItem,
  Message,
  ProxyCommand,
  ProxyResult,
  DistanceEntry,
  DistanceLoadState,
} from "../types";
import { DEFAULT_CONFIG, DISTANCE_DELAY_MS } from "../types";

// ── State ───────────────────────────────────────────────────────────────────

let contentScriptAliveAt: number | null = null;
const ALIVE_TIMEOUT_MS = 60_000;

let tinderTabId: number | null = null;

let session: SessionState = {
  running: false,
  queue: [],
  completedCount: 0,
  startedAt: null,
};

let distanceLoad: DistanceLoadState = {
  running: false,
  done: 0,
  loaded: 0,
  total: 0,
  error: null,
};

let unmatchTimer: ReturnType<typeof setTimeout> | null = null;

// Serialization lock for storage writes to prevent race conditions
let ingestionQueue: Promise<void> = Promise.resolve();

// ── Storage helpers ─────────────────────────────────────────────────────────

async function getMatches(): Promise<Record<string, MatchData>> {
  const result = await chrome.storage.local.get("matches");
  return result.matches ?? {};
}

async function saveMatches(matches: Record<string, MatchData>) {
  await chrome.storage.local.set({ matches });
}

// Distances live outside "matches" so they survive a Tinder reload and don't
// have to be requested again. People move, so entries expire after a day.
const DISTANCE_MAX_AGE_MS = 86_400_000;

async function getDistances(): Promise<Record<string, DistanceEntry>> {
  const result = await chrome.storage.local.get("distances");
  const all: Record<string, DistanceEntry> = result.distances ?? {};
  const cutoff = Date.now() - DISTANCE_MAX_AGE_MS;
  return Object.fromEntries(
    Object.entries(all).filter(([, entry]) => entry.fetchedAt > cutoff)
  );
}

function saveDistance(personId: string, km: number | null): Promise<void> {
  ingestionQueue = ingestionQueue.then(async () => {
    const distances = await getDistances();
    distances[personId] = { km, fetchedAt: Date.now() };
    await chrome.storage.local.set({ distances });
  });
  return ingestionQueue;
}

async function getConfig(): Promise<UserConfig> {
  const result = await chrome.storage.local.get("config");
  return result.config ?? { ...DEFAULT_CONFIG };
}

async function saveConfig(config: UserConfig) {
  await chrome.storage.local.set({ config });
}

// ── Match data ingestion (serialized) ───────────────────────────────────────

function enqueueIngestion(incoming: MatchData[]) {
  ingestionQueue = ingestionQueue.then(() => ingestMatches(incoming));
}

async function ingestMatches(incoming: MatchData[]) {
  const stored = await getMatches();

  for (const m of incoming) {
    const existing = stored[m.matchId];
    if (!existing) {
      stored[m.matchId] = m;
    } else {
      stored[m.matchId] = {
        ...existing,
        personId: m.personId || existing.personId,
        hideDistance: m.hideDistance || existing.hideDistance,
        matchDate: m.matchDate || existing.matchDate,
        lastMessageTimestamp:
          m.lastMessageTimestamp ?? existing.lastMessageTimestamp,
        lastMessageFromMe:
          m.lastMessageFromMe ?? existing.lastMessageFromMe,
        messageCount: Math.max(m.messageCount, existing.messageCount),
        myMessageCount: Math.max(m.myMessageCount, existing.myMessageCount),
        theirMessageCount: Math.max(
          m.theirMessageCount,
          existing.theirMessageCount
        ),
        personName: m.personName || existing.personName,
        personPhotoUrl: m.personPhotoUrl || existing.personPhotoUrl,
        capturedAt: m.capturedAt,
      };
    }
  }

  await saveMatches(stored);
}

// ── Rules engine ────────────────────────────────────────────────────────────

/** undefined = not looked up yet, null = person doesn't share it */
function getDistanceKm(
  match: MatchData,
  distances: Record<string, DistanceEntry>
): number | null | undefined {
  if (match.hideDistance) return null;
  return distances[match.personId]?.km;
}

function getMatchedRules(
  match: MatchData,
  rules: FilterRule,
  distanceKm: number | null | undefined
): string[] {
  const now = Date.now();
  const dayMs = 86_400_000;
  const passed: string[] = [];
  const failed: boolean[] = [];

  if (rules.matchOlderThanDays != null) {
    const ageDays = (now - new Date(match.matchDate).getTime()) / dayMs;
    if (ageDays > rules.matchOlderThanDays) {
      passed.push(`Matched ${Math.floor(ageDays)}d ago (>${rules.matchOlderThanDays}d)`);
    } else {
      failed.push(true);
    }
  }

  if (rules.inactiveDays != null) {
    const lastActivity = match.lastMessageTimestamp
      ? new Date(match.lastMessageTimestamp).getTime()
      : new Date(match.matchDate).getTime();
    const inactiveDays = (now - lastActivity) / dayMs;
    if (inactiveDays > rules.inactiveDays) {
      passed.push(`Inactive ${Math.floor(inactiveDays)}d (>${rules.inactiveDays}d)`);
    } else {
      failed.push(true);
    }
  }

  if (rules.noResponseDays != null) {
    if (match.lastMessageFromMe === true && match.lastMessageTimestamp) {
      const sinceDays =
        (now - new Date(match.lastMessageTimestamp).getTime()) / dayMs;
      if (sinceDays > rules.noResponseDays) {
        passed.push(`No reply ${Math.floor(sinceDays)}d (>${rules.noResponseDays}d)`);
      } else {
        failed.push(true);
      }
    } else if (match.lastMessageFromMe === true) {
      passed.push("No reply (no timestamp)");
    } else {
      failed.push(true);
    }
  }

  if (rules.empty) {
    if (match.messageCount === 0) {
      passed.push("Empty (0 messages)");
    } else {
      failed.push(true);
    }
  }

  if (rules.fartherThanKm != null) {
    // An unknown distance (or an emptied input field) must never select a match
    if (
      typeof distanceKm === "number" &&
      typeof rules.fartherThanKm === "number" &&
      distanceKm > rules.fartherThanKm
    ) {
      passed.push(`${distanceKm} km away (>${rules.fartherThanKm} km)`);
    } else {
      failed.push(true);
    }
  }

  if (passed.length === 0 || failed.length > 0) return [];
  return passed;
}

/** Does the match satisfy every enabled rule apart from the distance rule? */
function passesOtherRules(match: MatchData, rules: FilterRule): boolean {
  const others: FilterRule = { ...rules, fartherThanKm: null };
  const anyEnabled =
    others.matchOlderThanDays != null ||
    others.inactiveDays != null ||
    others.noResponseDays != null ||
    others.empty;
  return !anyEnabled || getMatchedRules(match, others, undefined).length > 0;
}

/** Matches the distance rule can't judge, split by the reason */
async function findUnknownDistances(rules: FilterRule) {
  const missing: MatchData[] = [];
  const hidden: MatchData[] = [];
  if (rules.fartherThanKm == null) return { missing, hidden };

  const distances = await getDistances();
  for (const m of Object.values(await getMatches())) {
    const km = getDistanceKm(m, distances);
    if (typeof km === "number" || !passesOtherRules(m, rules)) continue;
    if (km === undefined && m.personId) missing.push(m);
    else hidden.push(m);
  }
  return { missing, hidden };
}

async function evaluateRules(rules: FilterRule): Promise<PreviewMatch[]> {
  const stored = await getMatches();
  const distances = await getDistances();
  const allMatches = Object.values(stored);

  const results: PreviewMatch[] = [];
  for (const m of allMatches) {
    const distanceKm = getDistanceKm(m, distances);
    const matchedRules = getMatchedRules(m, rules, distanceKm);
    if (matchedRules.length > 0) {
      results.push({ ...m, matchedRules, distanceKm });
    }
  }

  // Sort by match date descending (newest first)
  results.sort(
    (a, b) => new Date(b.matchDate).getTime() - new Date(a.matchDate).getTime()
  );

  return results;
}

// ── Proxy command helpers ───────────────────────────────────────────────────

const PROXY_TIMEOUT_MS = 15_000;

function generateRequestId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function sendProxyCommand(command: ProxyCommand): Promise<ProxyResult> {
  return new Promise((resolve, reject) => {
    if (!tinderTabId) {
      reject(new Error("No Tinder tab detected — browse Tinder first"));
      return;
    }

    const timer = setTimeout(() => {
      reject(new Error(`Proxy command ${command.type} timed out after ${PROXY_TIMEOUT_MS / 1000}s`));
    }, PROXY_TIMEOUT_MS);

    const { type, ...payload } = command;
    chrome.tabs.sendMessage(
      tinderTabId,
      { type, payload },
      (response) => {
        clearTimeout(timer);
        if (chrome.runtime.lastError) {
          reject(new Error(`Proxy send failed: ${chrome.runtime.lastError.message}`));
          return;
        }
        resolve(response as ProxyResult);
      }
    );
  });
}

// ── Distance loader ─────────────────────────────────────────────────────────

const MAX_CONSECUTIVE_FAILURES = 3;

/**
 * Tinder's match list has no distance, only the single profile does. So look up
 * the profiles one by one, but only for matches the other rules would select.
 */
async function loadDistances(rules: FilterRule): Promise<void> {
  stopLoadingDistances();
  const run: DistanceLoadState = { running: true, done: 0, loaded: 0, total: 0, error: null };
  distanceLoad = run;

  const { missing } = await findUnknownDistances(rules);
  run.total = missing.length;
  let failures = 0;

  for (const match of missing) {
    if (run.done > 0) {
      await new Promise((resolve) => setTimeout(resolve, DISTANCE_DELAY_MS));
    }
    if (!run.running) return;

    let result: ProxyResult;
    try {
      result = await sendProxyCommand({
        type: "PROXY_PROFILE",
        requestId: generateRequestId(),
        personId: match.personId,
      });
    } catch (e: any) {
      result = { requestId: "", ok: false, error: e.message ?? String(e) };
    }

    // 404: account no longer exists, so there is no distance to wait for
    if (result.ok || result.status === 404) {
      failures = 0;
      await saveDistance(match.personId, result.distanceKm ?? null);
      run.loaded++;
    } else {
      failures++;
      const refused = [401, 403, 429].includes(result.status ?? 0);
      if (refused || failures >= MAX_CONSECUTIVE_FAILURES) {
        run.error = result.error ?? `Loading distances failed with status ${result.status}`;
        break;
      }
    }
    run.done++;
  }

  run.running = false;
}

function stopLoadingDistances() {
  distanceLoad.running = false;
}

// ── Unmatch executor ────────────────────────────────────────────────────────

async function browseMatch(matchId: string): Promise<void> {
  const result = await sendProxyCommand({
    type: "PROXY_BROWSE",
    requestId: generateRequestId(),
    matchId,
  });
  if (!result.ok) {
    throw new Error(result.error ?? `Browse failed with status ${result.status}`);
  }
}

function randomBrowseDelay(): Promise<void> {
  // Simulate a human scanning the conversation: 2-6 seconds
  const ms = (2 + Math.random() * 4) * 1000;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function executeUnmatch(matchId: string): Promise<void> {
  if (!tinderTabId) {
    throw new Error(
      "No Tinder tab detected — open Tinder and browse your matches first"
    );
  }

  // Simulate natural browsing: open conversation, read it, then unmatch
  await browseMatch(matchId);
  await randomBrowseDelay();

  const result = await sendProxyCommand({
    type: "PROXY_UNMATCH",
    requestId: generateRequestId(),
    matchId,
  });
  if (!result.ok) {
    throw new Error(result.error ?? `Unmatch failed with status ${result.status}`);
  }

  const stored = await getMatches();
  delete stored[matchId];
  await saveMatches(stored);
}

const MIN_SAFE_DELAY_SECONDS = 10;

function getRandomDelay(min: number, max: number): number {
  const safeMin = Math.max(min, MIN_SAFE_DELAY_SECONDS);
  const safeMax = Math.max(max, safeMin);
  return (safeMin + Math.random() * (safeMax - safeMin)) * 1000;
}

async function processQueue() {
  if (!session.running) return;

  const config = await getConfig();
  const nextIdx = session.queue.findIndex((item) => item.status === "pending");

  if (nextIdx === -1 || session.completedCount >= config.maxUnmatchesPerSession) {
    session.running = false;
    return;
  }

  const item = session.queue[nextIdx];
  item.status = "processing";

  try {
    await executeUnmatch(item.matchId);
    item.status = "done";
    item.completedAt = new Date().toISOString();
    session.completedCount++;
  } catch (e: any) {
    item.status = "failed";
    item.error = e.message ?? String(e);
  }

  // Check if there's anything left to process
  const hasMorePending = session.queue.some((q) => q.status === "pending");
  if (!session.running || !hasMorePending || session.completedCount >= config.maxUnmatchesPerSession) {
    session.running = false;
  } else {
    const delay = getRandomDelay(config.minDelaySeconds, config.maxDelaySeconds);
    unmatchTimer = setTimeout(processQueue, delay);
  }
}

interface MatchInfo {
  matchId: string;
  personName: string;
  personPhotoUrl: string;
}

function startUnmatchSession(matchInfo: MatchInfo[]) {
  session = {
    running: true,
    queue: matchInfo.map((m) => ({
      matchId: m.matchId,
      personName: m.personName || "Unknown",
      personPhotoUrl: m.personPhotoUrl || "",
      status: "pending",
    })),
    completedCount: 0,
    startedAt: new Date().toISOString(),
  };
  processQueue();
}

function stopUnmatchSession() {
  session.running = false;
  if (unmatchTimer) {
    clearTimeout(unmatchTimer);
    unmatchTimer = null;
  }
}

// ── Message handler ─────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener(
  (message: Message, sender, sendResponse) => {
    handleMessage(message, sender).then(sendResponse);
    return true;
  }
);

async function handleMessage(message: Message, sender?: chrome.runtime.MessageSender): Promise<any> {
  switch (message.type) {
    case "MATCH_DATA":
      enqueueIngestion(message.payload);
      return { ok: true };

    case "AUTH_TOKEN":
      return { ok: true };

    case "MATCH_DELETED": {
      const stored = await getMatches();
      delete stored[message.payload.matchId];
      await saveMatches(stored);
      return { ok: true };
    }

    case "PROFILE_DISTANCE":
      await saveDistance(message.payload.personId, message.payload.distanceKm);
      return { ok: true };

    case "CLEAR_MATCHES":
      stopLoadingDistances();
      await saveMatches({});
      session = {
        running: false,
        queue: [],
        completedCount: 0,
        startedAt: null,
      };
      if (unmatchTimer) {
        clearTimeout(unmatchTimer);
        unmatchTimer = null;
      }
      return { ok: true };

    case "CONTENT_SCRIPT_ALIVE":
      contentScriptAliveAt = Date.now();
      if (sender?.tab?.id) {
        tinderTabId = sender.tab.id;
      }
      return { ok: true };

    case "GET_STATUS": {
      const stored = await getMatches();
      return {
        type: "STATUS",
        payload: {
          matchCount: Object.keys(stored).length,
          contentScriptActive:
            contentScriptAliveAt != null &&
            Date.now() - contentScriptAliveAt < ALIVE_TIMEOUT_MS,
          session,
          distanceLoad,
        },
      };
    }

    case "GET_MATCHES": {
      const stored = await getMatches();
      return {
        type: "MATCHES_RESULT",
        payload: Object.values(stored),
      };
    }

    case "PREVIEW_RULES": {
      const results = await evaluateRules(message.payload);
      const { missing, hidden } = await findUnknownDistances(message.payload);
      return {
        type: "PREVIEW_RESULT",
        payload: results,
        missingDistance: missing.length,
        hiddenDistance: hidden.length,
      };
    }

    case "LOAD_DISTANCES":
      if (!tinderTabId) {
        return {
          error: "No Tinder tab detected — open Tinder and browse your matches first",
        };
      }
      loadDistances(message.payload);
      return { ok: true };

    case "STOP_LOAD_DISTANCES":
      stopLoadingDistances();
      return { ok: true };

    case "EXECUTE_UNMATCH": {
      if (!tinderTabId) {
        return {
          error: "No Tinder tab detected — open Tinder and browse your matches first",
        };
      }
      stopLoadingDistances();
      startUnmatchSession(message.payload.matchInfo ?? message.payload.matchIds.map(
        (id: string) => ({ matchId: id, personName: "Unknown", personPhotoUrl: "" })
      ));
      return { ok: true };
    }

    case "STOP_UNMATCH":
      stopUnmatchSession();
      return { ok: true };

    case "GET_CONFIG": {
      const config = await getConfig();
      return { type: "CONFIG_RESULT", payload: config };
    }

    case "SAVE_CONFIG": {
      await saveConfig(message.payload);
      return { ok: true };
    }

    case "GET_SESSION_LOG":
      return { type: "SESSION_LOG_RESULT", payload: session.queue };

    default:
      return { error: "Unknown message type" };
  }
}

// Only open side panel on tinder.com tabs
chrome.action.onClicked.addListener((tab) => {
  if (tab.id && tab.url?.match(/^https:\/\/(www\.)?tinder\.com\//)) {
    chrome.sidePanel.open({ tabId: tab.id });
  }
});
