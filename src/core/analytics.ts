import { existsSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type {
  AnalyticsQuery,
  AnalyticsReport,
  AuditEvent,
  LatencySummary,
  MessageStatus,
  PairwiseFlowCell,
  ProjectLatencyStat,
  ProjectVolumeStat,
  ThreadPerformanceRow,
  TimeBucketStat,
} from "./types.js";

interface AnalyticsMsgRow {
  m_seq: number;
  m_id: string;
  m_thread_id: string;
  m_ref_id: string | null;
  m_from_project: string;
  m_to_project: string;
  m_topic: string;
  m_status: MessageStatus;
  m_hop_count: number;
  m_created_at: string;
  t_topic: string;
  t_created_by_project: string;
  t_hop_count: number;
  t_max_hops: number;
  t_created_at: string;
  t_updated_at: string;
  t_archived_at: string | null;
  d_effective_mode: "passive" | "push";
  d_state: "pending" | "held_owner" | "dispatched" | "acked" | "failed";
  d_hold_reason: string | null;
  d_attempts: number;
  d_dispatched_at: string | null;
  d_acked_at: string | null;
  d_approved_at: string | null;
  d_cancelled_at: string | null;
}

const ALL_STATUSES: MessageStatus[] = [
  "OPEN",
  "PROPOSED",
  "AGREED",
  "NEEDS-OWNER",
  "CLOSED",
];

function emptyStatusCounts(): Record<MessageStatus, number> {
  return {
    OPEN: 0,
    PROPOSED: 0,
    AGREED: 0,
    "NEEDS-OWNER": 0,
    CLOSED: 0,
  };
}

export function summarizeLatencies(values: number[]): LatencySummary {
  const valid = values
    .filter((v) => Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) {
    return {
      count: 0,
      mean_ms: null,
      median_ms: null,
      p95_ms: null,
      min_ms: null,
      max_ms: null,
    };
  }
  const sum = valid.reduce((acc, v) => acc + v, 0);
  const mean = Math.round(sum / valid.length);
  const mid = Math.floor(valid.length / 2);
  const median =
    valid.length % 2 === 1
      ? Math.round(valid[mid]!)
      : Math.round((valid[mid - 1]! + valid[mid]!) / 2);
  const p95Idx = Math.min(valid.length - 1, Math.ceil(valid.length * 0.95) - 1);
  const p95 = Math.round(valid[p95Idx]!);
  return {
    count: valid.length,
    mean_ms: mean,
    median_ms: median,
    p95_ms: p95,
    min_ms: Math.round(valid[0]!),
    max_ms: Math.round(valid[valid.length - 1]!),
  };
}

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/**
 * Shift a UTC epoch timestamp by the browser's `getTimezoneOffset()` (minutes
 * behind UTC; e.g., IST +05:30 is -330) so bucket keys align with local wall clock.
 */
function toShiftedDate(utcMs: number, tzOffsetMinutes: number): Date {
  return new Date(utcMs - tzOffsetMinutes * 60_000);
}

function formatBucketKey(
  utcMs: number,
  granularity: "hour" | "day",
  tzOffsetMinutes: number,
): { key: string; label: string } {
  const d = toShiftedDate(utcMs, tzOffsetMinutes);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = d.getUTCDate();
  const hr = d.getUTCHours();
  if (granularity === "hour") {
    return {
      key: `${y}-${pad2(m + 1)}-${pad2(day)}T${pad2(hr)}:00`,
      label: `${pad2(hr)}:00`,
    };
  }
  return {
    key: `${y}-${pad2(m + 1)}-${pad2(day)}`,
    label: `${SHORT_MONTHS[m]} ${day}`,
  };
}

function readAuditEventsInRange(
  auditLogPath: string,
  sinceMs: number | null,
  untilMs: number | null,
  projectFilter: string | null,
): AuditEvent[] {
  if (!existsSync(auditLogPath)) return [];
  try {
    const raw = readFileSync(auditLogPath, "utf8");
    const out: AuditEvent[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line) as AuditEvent;
        const ts = parseMs(ev.timestamp);
        if (ts !== null) {
          if (sinceMs !== null && ts < sinceMs) continue;
          if (untilMs !== null && ts > untilMs) continue;
        }
        if (projectFilter) {
          const matchesProj =
            ev.from_project === projectFilter ||
            ev.to_project === projectFilter ||
            ev.project_alias === projectFilter;
          if (!matchesProj) continue;
        }
        out.push(ev);
      } catch {
        // Skip malformed lines
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function computeAnalyticsReport(
  db: DatabaseSync,
  auditLogPath: string,
  query: AnalyticsQuery = {},
): AnalyticsReport {
  const includeArchived = query.include_archived !== false;
  const projectFilter = query.project && query.project !== "ALL" ? query.project : null;
  const sinceIso = query.since ?? null;
  const untilIso = query.until ?? null;
  const sinceMs = parseMs(sinceIso);
  const untilMs = parseMs(untilIso);
  const tzOffsetMinutes = Number.isFinite(query.tz_offset_minutes)
    ? Math.max(-840, Math.min(840, Math.trunc(query.tz_offset_minutes!)))
    : 0;

  // Fetch all messages joined with threads & deliveries so thread-level and ref_id
  // calculations remain exact even when parent messages fall just before `since`.
  const allRows = db
    .prepare(
      `SELECT
         m.seq AS m_seq,
         m.id AS m_id,
         m.thread_id AS m_thread_id,
         m.ref_id AS m_ref_id,
         m.from_project AS m_from_project,
         m.to_project AS m_to_project,
         m.topic AS m_topic,
         m.status AS m_status,
         m.hop_count AS m_hop_count,
         m.created_at AS m_created_at,
         t.topic AS t_topic,
         t.created_by_project AS t_created_by_project,
         t.hop_count AS t_hop_count,
         t.max_hops AS t_max_hops,
         t.created_at AS t_created_at,
         t.updated_at AS t_updated_at,
         t.archived_at AS t_archived_at,
         d.effective_mode AS d_effective_mode,
         d.state AS d_state,
         d.hold_reason AS d_hold_reason,
         d.attempts AS d_attempts,
         d.dispatched_at AS d_dispatched_at,
         d.acked_at AS d_acked_at,
         d.approved_at AS d_approved_at,
         d.cancelled_at AS d_cancelled_at
       FROM messages m
       JOIN threads t ON t.thread_id = m.thread_id
       JOIN deliveries d ON d.message_id = m.id
       ORDER BY m.seq ASC`,
    )
    .all() as unknown as AnalyticsMsgRow[];

  const msgById = new Map<string, AnalyticsMsgRow>();
  const allRowsByThread = new Map<string, AnalyticsMsgRow[]>();
  for (const r of allRows) {
    msgById.set(r.m_id, r);
    const list = allRowsByThread.get(r.m_thread_id);
    if (list) list.push(r);
    else allRowsByThread.set(r.m_thread_id, [r]);
  }

  // Filter messages matching the user's period, archive preference, and project filter
  const rows = allRows.filter((r) => {
    if (!includeArchived && r.t_archived_at !== null) return false;
    if (
      projectFilter &&
      r.m_from_project !== projectFilter &&
      r.m_to_project !== projectFilter
    ) {
      return false;
    }
    const ms = parseMs(r.m_created_at);
    if (ms !== null) {
      if (sinceMs !== null && ms < sinceMs) return false;
      if (untilMs !== null && ms > untilMs) return false;
    }
    return true;
  });

  // Distinct threads touched by filtered messages
  const touchedThreadIds = new Set<string>(rows.map((r) => r.m_thread_id));

  // Project volumes
  const projMap = new Map<string, ProjectVolumeStat>();
  const ensureProj = (alias: string): ProjectVolumeStat => {
    let entry = projMap.get(alias);
    if (!entry) {
      entry = {
        project: alias,
        sent: 0,
        received: 0,
        total: 0,
        acked_received: 0,
        pending_received: 0,
        held_received: 0,
      };
      projMap.set(alias, entry);
    }
    return entry;
  };

  // Latency collectors
  const allAckLatencies: number[] = [];
  const allOwnerWaits: number[] = [];
  const allReplyTurnarounds: number[] = [];

  interface ProjLatencyAcc {
    count: number;
    ownerWaits: number[];
    queueWaits: number[];
    agentWorks: number[];
    e2eAcks: number[];
    replyTurnarounds: number[];
  }
  const projLatencyMap = new Map<string, ProjLatencyAcc>();
  const ensureProjLat = (alias: string): ProjLatencyAcc => {
    let acc = projLatencyMap.get(alias);
    if (!acc) {
      acc = {
        count: 0,
        ownerWaits: [],
        queueWaits: [],
        agentWorks: [],
        e2eAcks: [],
        replyTurnarounds: [],
      };
      projLatencyMap.set(alias, acc);
    }
    return acc;
  };

  // Pairwise flow accumulator
  const pairMap = new Map<
    string,
    { from: string; to: string; msgCount: number; threads: Set<string> }
  >();

  // Governance & reliability accumulators
  const holdsByReason: Record<string, number> = {};
  let totalHeldEvents = 0;
  let ownerApprovals = 0;
  let undoCancellations = 0;

  let pushCount = 0;
  let passiveCount = 0;
  let dispatchedOrAckedPush = 0;
  let firstAttemptPush = 0;
  let retriedPush = 0;
  let failedCount = 0;
  let pendingPush = 0;

  // Time span for bucketing granularity
  let minMsgMs: number | null = null;
  let maxMsgMs: number | null = null;

  for (const r of rows) {
    const createdMs = parseMs(r.m_created_at);
    if (createdMs !== null) {
      if (minMsgMs === null || createdMs < minMsgMs) minMsgMs = createdMs;
      if (maxMsgMs === null || createdMs > maxMsgMs) maxMsgMs = createdMs;
    }

    // Volume stats
    const fromStat = ensureProj(r.m_from_project);
    fromStat.sent++;
    fromStat.total++;

    const toStat = ensureProj(r.m_to_project);
    toStat.received++;
    toStat.total++;
    if (r.d_state === "acked") toStat.acked_received++;
    else if (r.d_state === "held_owner") toStat.held_received++;
    else if (r.d_state === "pending" || r.d_state === "dispatched") {
      toStat.pending_received++;
    }

    // Pairwise flow
    const pairKey = `${r.m_from_project}\u0000${r.m_to_project}`;
    let pair = pairMap.get(pairKey);
    if (!pair) {
      pair = {
        from: r.m_from_project,
        to: r.m_to_project,
        msgCount: 0,
        threads: new Set<string>(),
      };
      pairMap.set(pairKey, pair);
    }
    pair.msgCount++;
    pair.threads.add(r.m_thread_id);

    // Governance
    if (r.d_hold_reason) {
      holdsByReason[r.d_hold_reason] = (holdsByReason[r.d_hold_reason] ?? 0) + 1;
      totalHeldEvents++;
    } else if (r.d_state === "held_owner" || r.m_status === "NEEDS-OWNER") {
      holdsByReason["NEEDS-OWNER"] = (holdsByReason["NEEDS-OWNER"] ?? 0) + 1;
      totalHeldEvents++;
    } else if (r.d_approved_at) {
      holdsByReason["OWNER_GATE"] = (holdsByReason["OWNER_GATE"] ?? 0) + 1;
      totalHeldEvents++;
    }
    if (r.d_approved_at) ownerApprovals++;
    if (r.d_cancelled_at) undoCancellations++;

    // Push reliability
    if (r.d_effective_mode === "push") {
      pushCount++;
      if (r.d_dispatched_at !== null || (r.d_state === "acked" && r.d_attempts > 0)) {
        dispatchedOrAckedPush++;
        if (r.d_attempts <= 1) firstAttemptPush++;
        else retriedPush++;
      } else if (r.d_state === "pending") {
        pendingPush++;
      }
    } else {
      passiveCount++;
    }
    if (r.d_state === "failed" && !r.d_cancelled_at) {
      failedCount++;
    }

    // Lifecycle latency decomposition (exclude cancelled messages)
    if (!r.d_cancelled_at && createdMs !== null) {
      const acc = ensureProjLat(r.m_to_project);
      acc.count++;

      const approvedMs = parseMs(r.d_approved_at);
      const dispatchedMs = parseMs(r.d_dispatched_at);
      const ackedMs = parseMs(r.d_acked_at);

      if (approvedMs !== null) {
        const wait = Math.max(0, approvedMs - createdMs);
        allOwnerWaits.push(wait);
        acc.ownerWaits.push(wait);
      }
      if (dispatchedMs !== null) {
        const base = approvedMs ?? createdMs;
        const qWait = Math.max(0, dispatchedMs - base);
        acc.queueWaits.push(qWait);
      }
      if (ackedMs !== null) {
        const workBase = dispatchedMs ?? approvedMs ?? createdMs;
        const workMs = Math.max(0, ackedMs - workBase);
        acc.agentWorks.push(workMs);

        const e2eMs = Math.max(0, ackedMs - createdMs);
        allAckLatencies.push(e2eMs);
        acc.e2eAcks.push(e2eMs);
      }

      // Reply round-trip via ref_id (cross-project replies)
      if (r.m_ref_id) {
        const parent = msgById.get(r.m_ref_id);
        const parentMs = parseMs(parent?.m_created_at);
        if (
          parent &&
          parentMs !== null &&
          r.m_from_project !== parent.m_from_project
        ) {
          const rtt = Math.max(0, createdMs - parentMs);
          allReplyTurnarounds.push(rtt);
          ensureProjLat(r.m_from_project).replyTurnarounds.push(rtt);
        }
      }
    }
  }

  // Time-series volume bucketing
  const spanStart = sinceMs ?? minMsgMs;
  const spanEnd = untilMs ?? maxMsgMs ?? Date.now();
  const spanMs =
    spanStart !== null ? Math.max(0, spanEnd - spanStart) : 0;
  const granularity: "hour" | "day" = spanMs <= 48 * 3_600_000 ? "hour" : "day";

  const bucketMap = new Map<string, TimeBucketStat>();
  const tzShiftMs = tzOffsetMinutes * 60_000;
  // Pre-seed hourly/daily timeline aligned to the caller's local timezone boundaries
  if (granularity === "hour" && sinceMs !== null) {
    const endCap = Math.min(spanEnd, sinceMs + 48 * 3_600_000);
    const startHour =
      Math.floor((sinceMs - tzShiftMs) / 3_600_000) * 3_600_000 + tzShiftMs;
    for (let t = startHour; t <= endCap; t += 3_600_000) {
      const { key, label } = formatBucketKey(t, "hour", tzOffsetMinutes);
      if (!bucketMap.has(key)) {
        bucketMap.set(key, {
          bucket_key: key,
          label,
          total: 0,
          by_status: emptyStatusCounts(),
        });
      }
    }
  } else if (granularity === "day" && sinceMs !== null && spanMs <= 62 * 86_400_000) {
    const startDay =
      Math.floor((sinceMs - tzShiftMs) / 86_400_000) * 86_400_000 + tzShiftMs;
    for (let t = startDay; t <= spanEnd; t += 86_400_000) {
      const { key, label } = formatBucketKey(t, "day", tzOffsetMinutes);
      if (!bucketMap.has(key)) {
        bucketMap.set(key, {
          bucket_key: key,
          label,
          total: 0,
          by_status: emptyStatusCounts(),
        });
      }
    }
  }

  for (const r of rows) {
    const ms = parseMs(r.m_created_at);
    if (ms === null) continue;
    const { key, label } = formatBucketKey(ms, granularity, tzOffsetMinutes);
    let b = bucketMap.get(key);
    if (!b) {
      b = {
        bucket_key: key,
        label,
        total: 0,
        by_status: emptyStatusCounts(),
      };
      bucketMap.set(key, b);
    }
    b.total++;
    b.by_status[r.m_status] = (b.by_status[r.m_status] ?? 0) + 1;
  }

  const buckets = Array.from(bucketMap.values()).sort((a, b) =>
    a.bucket_key.localeCompare(b.bucket_key),
  );

  // Thread-level completion, autonomy, hops & drill-down rows
  const threadCompletionDurations: number[] = [];
  const completedThreadHops: number[] = [];
  const completedThreadIds = new Set<string>();
  let completedWithoutGate = 0;
  let activeThreads = 0;
  let archivedThreads = 0;

  const hopBuckets: Record<string, number> = {
    "0": 0,
    "1": 0,
    "2": 0,
    "3": 0,
    "4+": 0,
  };

  const threadPerfRows: ThreadPerformanceRow[] = [];

  for (const tid of touchedThreadIds) {
    const threadMsgs = allRowsByThread.get(tid) ?? [];
    if (threadMsgs.length === 0) continue;
    const first = threadMsgs[0]!;
    const last = threadMsgs[threadMsgs.length - 1]!;

    const participants = new Set<string>();
    let lastDone: AnalyticsMsgRow | null = null;
    let hadOwnerGate = false;

    for (const m of threadMsgs) {
      participants.add(m.m_from_project);
      participants.add(m.m_to_project);
      if (m.m_status === "AGREED" || m.m_status === "CLOSED") {
        lastDone = m;
      }
      if (
        m.m_status === "NEEDS-OWNER" ||
        m.d_hold_reason !== null ||
        m.d_approved_at !== null
      ) {
        hadOwnerGate = true;
      }
    }

    const completed = lastDone !== null;
    const archived = first.t_archived_at !== null;
    if (archived) archivedThreads++;
    if (completed) {
      completedThreadIds.add(tid);
      if (!hadOwnerGate) completedWithoutGate++;
    } else if (!archived) {
      activeThreads++;
    }

    const startMs = parseMs(first.t_created_at) ?? parseMs(first.m_created_at);
    // Use latest AGREED/CLOSED message (or its ack timestamp if the thread opened
    // with a single AGREED broadcast) so multi-message threads aren't reported as 0ms.
    let doneIso: string | null = null;
    if (lastDone) {
      doneIso =
        lastDone.m_id === first.m_id && lastDone.d_acked_at
          ? lastDone.d_acked_at
          : lastDone.m_created_at;
    }
    const doneMs = parseMs(doneIso);
    const openEndMs =
      threadMsgs.length === 1 && last.d_acked_at
        ? parseMs(last.d_acked_at)
        : parseMs(last.m_created_at);
    const endMs = doneMs ?? openEndMs;
    const durationMs =
      startMs !== null && endMs !== null ? Math.max(0, endMs - startMs) : null;

    if (completed && durationMs !== null) {
      threadCompletionDurations.push(durationMs);
      completedThreadHops.push(first.t_hop_count);
    }

    const hopKey = first.t_hop_count >= 4 ? "4+" : String(Math.max(0, first.t_hop_count));
    hopBuckets[hopKey] = (hopBuckets[hopKey] ?? 0) + 1;

    threadPerfRows.push({
      thread_id: tid,
      topic: first.t_topic,
      created_by_project: first.t_created_by_project,
      participants: Array.from(participants).sort(),
      message_count: threadMsgs.length,
      hop_count: first.t_hop_count,
      max_hops: first.t_max_hops,
      latest_status: last.m_status,
      completed,
      had_owner_gate: hadOwnerGate,
      archived,
      created_at: first.t_created_at,
      completed_at: doneIso,
      duration_ms: durationMs,
    });
  }

  // Sort drill-down threads by duration descending (then hop_count descending)
  threadPerfRows.sort((a, b) => {
    const durDiff = (b.duration_ms ?? -1) - (a.duration_ms ?? -1);
    if (durDiff !== 0) return durDiff;
    return b.hop_count - a.hop_count;
  });

  // Pairwise matrix cells with thread completion rate
  const matrixProjectsSet = new Set<string>();
  const flowCells: PairwiseFlowCell[] = [];
  for (const pair of pairMap.values()) {
    matrixProjectsSet.add(pair.from);
    matrixProjectsSet.add(pair.to);
    let agreedCount = 0;
    for (const tid of pair.threads) {
      if (completedThreadIds.has(tid)) agreedCount++;
    }
    const tCount = pair.threads.size;
    flowCells.push({
      from_project: pair.from,
      to_project: pair.to,
      message_count: pair.msgCount,
      thread_count: tCount,
      agreed_thread_count: agreedCount,
      completion_rate: tCount > 0 ? agreedCount / tCount : null,
    });
  }
  flowCells.sort((a, b) => b.message_count - a.message_count);

  // Latency by project
  const latencyByProject: ProjectLatencyStat[] = Array.from(projLatencyMap.entries())
    .map(([project, acc]) => ({
      project,
      message_count: acc.count,
      owner_wait_mean_ms: summarizeLatencies(acc.ownerWaits).mean_ms,
      queue_wait_mean_ms: summarizeLatencies(acc.queueWaits).mean_ms,
      agent_work_mean_ms: summarizeLatencies(acc.agentWorks).mean_ms,
      end_to_end_ack: summarizeLatencies(acc.e2eAcks),
      reply_turnaround: summarizeLatencies(acc.replyTurnarounds),
    }))
    .sort((a, b) => {
      const aMed = a.end_to_end_ack.median_ms ?? -1;
      const bMed = b.end_to_end_ack.median_ms ?? -1;
      if (bMed !== aMed) return bMed - aMed;
      return b.message_count - a.message_count;
    });

  // Audit log governance signals (policy blocks, route denies, owner dismissals)
  const auditEvents = readAuditEventsInRange(
    auditLogPath,
    sinceMs,
    untilMs,
    projectFilter,
  );
  let policyBlocks = 0;
  let routeDenies = 0;
  let ownerDismissals = 0;
  for (const ev of auditEvents) {
    if (ev.event === "policy_blocked") {
      if (ev.reason === "route_policy_deny") routeDenies++;
      else policyBlocks++;
    } else if (ev.event === "route_denied") {
      routeDenies++;
    } else if (ev.event === "held_message_dismissed" || ev.event === "message_dismissed") {
      ownerDismissals++;
    }
  }

  const totalThreads = touchedThreadIds.size;
  const completedThreads = completedThreadIds.size;
  const avgHops =
    completedThreadHops.length > 0
      ? Number(
          (
            completedThreadHops.reduce((s, h) => s + h, 0) /
            completedThreadHops.length
          ).toFixed(2),
        )
      : null;

  const projectVolumes = Array.from(projMap.values()).sort(
    (a, b) => b.total - a.total || a.project.localeCompare(b.project),
  );

  return {
    generated_at: new Date().toISOString(),
    filters: {
      since: sinceIso,
      until: untilIso,
      project: projectFilter,
      include_archived: includeArchived,
    },
    kpis: {
      total_messages: rows.length,
      total_threads: totalThreads,
      active_threads: activeThreads,
      completed_threads: completedThreads,
      archived_threads: archivedThreads,
      completion_rate: totalThreads > 0 ? completedThreads / totalThreads : null,
      autonomy_rate:
        completedThreads > 0 ? completedWithoutGate / completedThreads : null,
      ack_latency: summarizeLatencies(allAckLatencies),
      thread_completion_time: summarizeLatencies(threadCompletionDurations),
      owner_approval_wait: summarizeLatencies(allOwnerWaits),
      reply_turnaround: summarizeLatencies(allReplyTurnarounds),
      avg_hops_to_resolution: avgHops,
      total_held_events: totalHeldEvents,
    },
    project_volumes: projectVolumes,
    volume_over_time: {
      granularity,
      buckets,
    },
    flow_matrix: {
      projects: Array.from(matrixProjectsSet).sort(),
      cells: flowCells,
    },
    latency_by_project: latencyByProject,
    hop_distribution: ["0", "1", "2", "3", "4+"].map((bucket) => ({
      bucket,
      count: hopBuckets[bucket] ?? 0,
    })),
    governance: {
      holds_by_reason: holdsByReason,
      policy_blocks: policyBlocks,
      route_denies: routeDenies,
      owner_approvals: ownerApprovals,
      owner_dismissals: ownerDismissals,
      undo_cancellations: undoCancellations,
    },
    reliability: {
      push_count: pushCount,
      passive_count: passiveCount,
      dispatched_or_acked_push: dispatchedOrAckedPush,
      first_attempt_push: firstAttemptPush,
      retried_push: retriedPush,
      failed_count: failedCount,
      pending_push: pendingPush,
      first_attempt_rate:
        dispatchedOrAckedPush > 0
          ? firstAttemptPush / dispatchedOrAckedPush
          : null,
    },
    slowest_threads: threadPerfRows.slice(0, 50),
  };
}

function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function csvRow(cells: unknown[]): string {
  return cells.map(csvCell).join(",");
}

export function formatAnalyticsCsv(report: AnalyticsReport): string {
  const lines: string[] = [];

  lines.push("# Summary KPIs");
  lines.push(csvRow(["metric", "value"]));
  lines.push(csvRow(["generated_at", report.generated_at]));
  lines.push(csvRow(["filter_since", report.filters.since ?? ""]));
  lines.push(csvRow(["filter_until", report.filters.until ?? ""]));
  lines.push(csvRow(["filter_project", report.filters.project ?? "ALL"]));
  lines.push(csvRow(["include_archived", report.filters.include_archived]));
  lines.push(csvRow(["total_messages", report.kpis.total_messages]));
  lines.push(csvRow(["total_threads", report.kpis.total_threads]));
  lines.push(csvRow(["completed_threads", report.kpis.completed_threads]));
  lines.push(csvRow(["active_threads", report.kpis.active_threads]));
  lines.push(csvRow(["archived_threads", report.kpis.archived_threads]));
  lines.push(
    csvRow([
      "completion_rate_pct",
      report.kpis.completion_rate !== null
        ? (report.kpis.completion_rate * 100).toFixed(1)
        : "",
    ]),
  );
  lines.push(
    csvRow([
      "autonomy_rate_pct",
      report.kpis.autonomy_rate !== null
        ? (report.kpis.autonomy_rate * 100).toFixed(1)
        : "",
    ]),
  );
  lines.push(csvRow(["ack_latency_median_ms", report.kpis.ack_latency.median_ms ?? ""]));
  lines.push(csvRow(["ack_latency_mean_ms", report.kpis.ack_latency.mean_ms ?? ""]));
  lines.push(csvRow(["ack_latency_p95_ms", report.kpis.ack_latency.p95_ms ?? ""]));
  lines.push(
    csvRow([
      "thread_completion_median_ms",
      report.kpis.thread_completion_time.median_ms ?? "",
    ]),
  );
  lines.push(
    csvRow([
      "thread_completion_mean_ms",
      report.kpis.thread_completion_time.mean_ms ?? "",
    ]),
  );
  lines.push(
    csvRow([
      "reply_turnaround_median_ms",
      report.kpis.reply_turnaround.median_ms ?? "",
    ]),
  );
  lines.push(
    csvRow([
      "owner_approval_wait_mean_ms",
      report.kpis.owner_approval_wait.mean_ms ?? "",
    ]),
  );
  lines.push(csvRow(["avg_hops_to_resolution", report.kpis.avg_hops_to_resolution ?? ""]));
  lines.push(csvRow(["total_held_events", report.kpis.total_held_events]));
  lines.push("");

  lines.push("# Project Volumes");
  lines.push(
    csvRow([
      "project",
      "sent",
      "received",
      "total",
      "acked_received",
      "pending_received",
      "held_received",
    ]),
  );
  for (const p of report.project_volumes) {
    lines.push(
      csvRow([
        p.project,
        p.sent,
        p.received,
        p.total,
        p.acked_received,
        p.pending_received,
        p.held_received,
      ]),
    );
  }
  lines.push("");

  lines.push("# Project Latency (ms)");
  lines.push(
    csvRow([
      "project",
      "messages",
      "owner_wait_mean_ms",
      "queue_wait_mean_ms",
      "agent_work_mean_ms",
      "ack_median_ms",
      "ack_mean_ms",
      "ack_p95_ms",
      "reply_rtt_median_ms",
      "reply_rtt_mean_ms",
    ]),
  );
  for (const l of report.latency_by_project) {
    lines.push(
      csvRow([
        l.project,
        l.message_count,
        l.owner_wait_mean_ms ?? "",
        l.queue_wait_mean_ms ?? "",
        l.agent_work_mean_ms ?? "",
        l.end_to_end_ack.median_ms ?? "",
        l.end_to_end_ack.mean_ms ?? "",
        l.end_to_end_ack.p95_ms ?? "",
        l.reply_turnaround.median_ms ?? "",
        l.reply_turnaround.mean_ms ?? "",
      ]),
    );
  }
  lines.push("");

  lines.push("# Pairwise Flow Matrix");
  lines.push(
    csvRow([
      "from_project",
      "to_project",
      "messages",
      "threads",
      "completed_threads",
      "completion_rate_pct",
    ]),
  );
  for (const c of report.flow_matrix.cells) {
    lines.push(
      csvRow([
        c.from_project,
        c.to_project,
        c.message_count,
        c.thread_count,
        c.agreed_thread_count,
        c.completion_rate !== null ? (c.completion_rate * 100).toFixed(1) : "",
      ]),
    );
  }
  lines.push("");

  lines.push(`# Volume Over Time (${report.volume_over_time.granularity})`);
  lines.push(
    csvRow(["bucket", "label", "total", ...ALL_STATUSES]),
  );
  for (const b of report.volume_over_time.buckets) {
    lines.push(
      csvRow([
        b.bucket_key,
        b.label,
        b.total,
        ...ALL_STATUSES.map((s) => b.by_status[s] ?? 0),
      ]),
    );
  }
  lines.push("");

  lines.push("# Thread Performance");
  lines.push(
    csvRow([
      "thread_id",
      "topic",
      "created_by",
      "participants",
      "messages",
      "hops",
      "max_hops",
      "latest_status",
      "completed",
      "had_owner_gate",
      "archived",
      "duration_ms",
      "created_at",
      "completed_at",
    ]),
  );
  for (const t of report.slowest_threads) {
    lines.push(
      csvRow([
        t.thread_id,
        t.topic,
        t.created_by_project,
        t.participants.join(";"),
        t.message_count,
        t.hop_count,
        t.max_hops,
        t.latest_status,
        t.completed,
        t.had_owner_gate,
        t.archived,
        t.duration_ms ?? "",
        t.created_at,
        t.completed_at ?? "",
      ]),
    );
  }

  return lines.join("\n") + "\n";
}
