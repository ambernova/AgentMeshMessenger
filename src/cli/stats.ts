import type { AnalyticsReport } from "../core/types.js";

function fmtDur(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return remHrs > 0 ? `${days}d ${remHrs}h` : `${days}d`;
}

function fmtPct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "-";
  return `${(rate * 100).toFixed(1)}%`;
}

function bar(count: number, max: number, width: number, char: string): string {
  if (count <= 0 || max <= 0) return "";
  const len = Math.max(1, Math.round((count / max) * width));
  return char.repeat(len);
}

function padR(text: string, width: number): string {
  return text.length >= width ? text.slice(0, width) : text.padEnd(width);
}

function padL(text: string, width: number): string {
  return text.length >= width ? text : text.padStart(width);
}

export function formatTerminalAnalytics(
  report: AnalyticsReport,
  periodLabel: string,
): string {
  const k = report.kpis;
  const rel = report.reliability;
  const gov = report.governance;
  const lines: string[] = [];

  const scope = report.filters.project ? `project=${report.filters.project}` : "all projects";
  const archTag = report.filters.include_archived ? "incl. archived" : "active only";
  lines.push(`AgentMeshMessenger analytics — ${periodLabel} (${scope}, ${archTag})`);
  lines.push("=".repeat(76));

  // Executive KPIs
  lines.push(
    `  Messages:           ${k.total_messages} (${rel.push_count} push, ${rel.passive_count} passive)`,
  );
  lines.push(
    `  Workflow Threads:   ${k.completed_threads}/${k.total_threads} completed (${fmtPct(k.completion_rate)}) | ${k.active_threads} open | ${k.archived_threads} archived`,
  );
  lines.push(
    `  Autonomy Rate:      ${fmtPct(k.autonomy_rate)} (completed without owner/hop gate)`,
  );
  lines.push(
    `  Time to Ack:        p50 ${fmtDur(k.ack_latency.median_ms)} | mean ${fmtDur(k.ack_latency.mean_ms)} | p95 ${fmtDur(k.ack_latency.p95_ms)} (${k.ack_latency.count} acked)`,
  );
  lines.push(
    `  Thread Completion:  p50 ${fmtDur(k.thread_completion_time.median_ms)} | mean ${fmtDur(k.thread_completion_time.mean_ms)} | avg hops ${k.avg_hops_to_resolution ?? "-"}`,
  );
  lines.push(
    `  Owner Gates:        ${k.total_held_events} held | mean wait ${fmtDur(k.owner_approval_wait.mean_ms)} | ${gov.owner_approvals} approved | ${gov.owner_dismissals} dismissed`,
  );

  // Sent vs Received by Project
  if (report.project_volumes.length > 0) {
    lines.push("");
    lines.push("Messages by Project (█ sent, ▓ received)");
    lines.push("-".repeat(76));
    const maxVol = Math.max(
      1,
      ...report.project_volumes.flatMap((v) => [v.sent, v.received]),
    );
    for (const v of report.project_volumes) {
      const name = padR(v.project, 18);
      const sentBar = bar(v.sent, maxVol, 22, "█");
      const recvBar = bar(v.received, maxVol, 22, "▓");
      lines.push(`  ${name} sent ${padL(String(v.sent), 4)} ${sentBar}`);
      lines.push(`  ${" ".repeat(18)} recv ${padL(String(v.received), 4)} ${recvBar}`);
    }
  }

  // Latency Breakdown by Project
  if (report.latency_by_project.length > 0) {
    lines.push("");
    lines.push("Workflow Latency by Project");
    lines.push("-".repeat(76));
    lines.push(
      `  ${padR("PROJECT", 16)} ${padL("MSGS", 4)} ${padL("OWNER", 9)} ${padL("QUEUE", 9)} ${padL("AGENT", 9)} ${padL("ACK p50", 9)} ${padL("RTT p50", 9)}`,
    );
    for (const l of report.latency_by_project) {
      lines.push(
        `  ${padR(l.project, 16)} ${padL(String(l.message_count), 4)} ${padL(fmtDur(l.owner_wait_mean_ms), 9)} ${padL(fmtDur(l.queue_wait_mean_ms), 9)} ${padL(fmtDur(l.agent_work_mean_ms), 9)} ${padL(fmtDur(l.end_to_end_ack.median_ms), 9)} ${padL(fmtDur(l.reply_turnaround.median_ms), 9)}`,
      );
    }
  }

  // Governance & Push Reliability
  lines.push("");
  lines.push("Governance, Hops & Push Reliability");
  lines.push("-".repeat(76));
  const hopsSummary = report.hop_distribution
    .map((h) => `${h.bucket}:${h.count}`)
    .join("  ");
  lines.push(`  Hops distribution:  ${hopsSummary}`);
  const holdParts = Object.entries(gov.holds_by_reason)
    .map(([reason, count]) => `${reason}=${count}`)
    .join(", ");
  lines.push(
    `  Governance events:  holds[${holdParts || "none"}] | policy_blocks=${gov.policy_blocks} | route_denies=${gov.route_denies} | undo=${gov.undo_cancellations}`,
  );
  lines.push(
    `  Push reliability:   first-attempt ${fmtPct(rel.first_attempt_rate)} (${rel.first_attempt_push}/${rel.dispatched_or_acked_push}) | retried=${rel.retried_push} | pending=${rel.pending_push} | failed=${rel.failed_count}`,
  );

  // Top 5 Slowest Threads
  if (report.slowest_threads.length > 0) {
    lines.push("");
    lines.push("Slowest Threads (top 5)");
    lines.push("-".repeat(76));
    for (const t of report.slowest_threads.slice(0, 5)) {
      const gate = t.had_owner_gate ? "GATE" : "AUTO";
      const openTag = t.completed ? "" : " (open)";
      lines.push(
        `  ${padL(fmtDur(t.duration_ms), 9)}${openTag}  [${padR(t.latest_status, 11)}] [${gate}] ${t.hop_count}/${t.max_hops}h  ${t.topic} (${t.participants.join(", ")})`,
      );
    }
  }

  return lines.join("\n");
}
