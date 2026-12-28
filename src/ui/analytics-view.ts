import type {
  AnalyticsReport,
  MessageStatus,
  ThreadPerformanceRow,
} from "../core/types.js";

export type AnalyticsDatePreset =
  | "TODAY"
  | "THIS_WEEK"
  | "THIS_MONTH"
  | "CUSTOM"
  | "ALL";

export type AnalyticsThreadSort = "duration" | "hops";

export interface AnalyticsViewOptions {
  report: AnalyticsReport | null;
  loading: boolean;
  datePreset: AnalyticsDatePreset;
  customDateFrom: string;
  customDateTo: string;
  projectFilter: string;
  includeArchived: boolean;
  threadSort: AnalyticsThreadSort;
  projects: string[];
  lastExport: { file_path: string; filename: string; format: "csv" | "json" } | null;
}

const STATUS_COLORS: Record<MessageStatus, string> = {
  OPEN: "#38bdf8",
  PROPOSED: "#818cf8",
  AGREED: "#3fb950",
  "NEEDS-OWNER": "#d29922",
  CLOSED: "#8b949e",
};

const STATUS_ORDER: MessageStatus[] = [
  "AGREED",
  "OPEN",
  "PROPOSED",
  "NEEDS-OWNER",
  "CLOSED",
];

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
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

export function formatPct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

function renderVolumeOverTimeChart(report: AnalyticsReport): string {
  const { buckets, granularity } = report.volume_over_time;
  if (buckets.length === 0 || report.kpis.total_messages === 0) {
    return `<div class="chart-empty">No messages in the selected period.</div>`;
  }

  const width = 560;
  const height = 210;
  const padLeft = 36;
  const padRight = 12;
  const padTop = 14;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const maxTotal = Math.max(1, ...buckets.map((b) => b.total));
  const yTicks = maxTotal <= 4 ? maxTotal : 4;
  const stepVal = Math.ceil(maxTotal / yTicks);
  const yMax = stepVal * yTicks;

  const gridLines: string[] = [];
  for (let i = 0; i <= yTicks; i++) {
    const val = i * stepVal;
    const y = padTop + plotH - (val / yMax) * plotH;
    gridLines.push(
      `<line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${width - padRight}" y2="${y.toFixed(1)}" stroke="var(--border-2)" stroke-dasharray="${i === 0 ? "none" : "3,3"}" />` +
        `<text x="${padLeft - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="var(--fg-3)">${val}</text>`,
    );
  }

  const barStep = plotW / buckets.length;
  const barW = Math.max(4, Math.min(28, barStep * 0.7));
  const labelInterval = Math.max(1, Math.ceil(buckets.length / 8));

  const bars: string[] = [];
  const xLabels: string[] = [];

  buckets.forEach((bucket, idx) => {
    const cx = padLeft + idx * barStep + barStep / 2;
    const x = cx - barW / 2;
    let currentY = padTop + plotH;

    const statusSummary = STATUS_ORDER.filter((s) => (bucket.by_status[s] ?? 0) > 0)
      .map((s) => `${s}: ${bucket.by_status[s]}`)
      .join(", ");
    const tip = `${bucket.label} (${bucket.total} msg${bucket.total === 1 ? "" : "s"}${statusSummary ? ` — ${statusSummary}` : ""})`;

    for (const st of STATUS_ORDER) {
      const count = bucket.by_status[st] ?? 0;
      if (count <= 0) continue;
      const segH = (count / yMax) * plotH;
      currentY -= segH;
      bars.push(
        `<rect x="${x.toFixed(1)}" y="${currentY.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, segH).toFixed(1)}" rx="1.5" fill="${STATUS_COLORS[st]}"><title>${esc(tip)}</title></rect>`,
      );
    }

    if (idx % labelInterval === 0 || idx === buckets.length - 1) {
      xLabels.push(
        `<text x="${cx.toFixed(1)}" y="${height - 10}" text-anchor="middle" font-size="10" fill="var(--fg-3)">${esc(bucket.label)}</text>`,
      );
    }
  });

  const legend = STATUS_ORDER.map(
    (st) =>
      `<span class="legend-item"><span class="legend-swatch" style="background:${STATUS_COLORS[st]}"></span>${st}</span>`,
  ).join("");

  return `
    <div class="chart-sub">${granularity === "hour" ? "Hourly" : "Daily"} message cadence stacked by status</div>
    <svg class="svg-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Message volume over time">
      ${gridLines.join("")}
      ${bars.join("")}
      ${xLabels.join("")}
    </svg>
    <div class="chart-legend">${legend}</div>
  `;
}

function renderProjectVolumeChart(report: AnalyticsReport): string {
  const vols = report.project_volumes;
  if (vols.length === 0) {
    return `<div class="chart-empty">No project activity in the selected period.</div>`;
  }

  const maxVal = Math.max(1, ...vols.flatMap((v) => [v.sent, v.received]));
  const rowH = 38;
  const padTop = 6;
  const padBottom = 10;
  const padLeft = 112;
  const padRight = 38;
  const width = 540;
  const height = padTop + vols.length * rowH + padBottom;
  const plotW = width - padLeft - padRight;

  const rowsSvg = vols
    .map((v, idx) => {
      const y = padTop + idx * rowH;
      const sentW = (v.sent / maxVal) * plotW;
      const recvW = (v.received / maxVal) * plotW;
      const label = v.project.length > 14 ? `${v.project.slice(0, 13)}…` : v.project;
      const tip = `${v.project}: ${v.sent} sent, ${v.received} received (${v.acked_received} acked, ${v.pending_received} pending, ${v.held_received} held)`;
      return `
        <g>
          <title>${esc(tip)}</title>
          <text x="${padLeft - 8}" y="${y + 18}" text-anchor="end" font-size="11.5" font-weight="600" fill="var(--fg-1)">${esc(label)}</text>
          <rect x="${padLeft}" y="${y + 5}" width="${Math.max(v.sent > 0 ? 3 : 0, sentW).toFixed(1)}" height="10" rx="3" fill="#38bdf8" />
          <text x="${(padLeft + sentW + 6).toFixed(1)}" y="${y + 13.5}" font-size="10" fill="var(--fg-2)">${v.sent}</text>
          <rect x="${padLeft}" y="${y + 19}" width="${Math.max(v.received > 0 ? 3 : 0, recvW).toFixed(1)}" height="10" rx="3" fill="#818cf8" />
          <text x="${(padLeft + recvW + 6).toFixed(1)}" y="${y + 27.5}" font-size="10" fill="var(--fg-2)">${v.received}</text>
        </g>
      `;
    })
    .join("");

  return `
    <div class="chart-sub">Outbound (sent) vs. inbound (received) messages per project</div>
    <svg class="svg-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Sent vs received messages by project">
      ${rowsSvg}
    </svg>
    <div class="chart-legend">
      <span class="legend-item"><span class="legend-swatch" style="background:#38bdf8"></span>Sent</span>
      <span class="legend-item"><span class="legend-swatch" style="background:#818cf8"></span>Received</span>
    </div>
  `;
}

function renderLatencyBreakdown(report: AnalyticsReport): string {
  const stats = report.latency_by_project;
  if (stats.length === 0) {
    return `<div class="chart-empty">No latency samples in the selected period.</div>`;
  }

  const maxStageSum = Math.max(
    1,
    ...stats.map(
      (s) =>
        (s.owner_wait_mean_ms ?? 0) +
        (s.queue_wait_mean_ms ?? 0) +
        (s.agent_work_mean_ms ?? 0),
    ),
  );

  const stageBars = stats
    .map((s) => {
      const ownerMs = s.owner_wait_mean_ms ?? 0;
      const queueMs = s.queue_wait_mean_ms ?? 0;
      const workMs = s.agent_work_mean_ms ?? 0;
      const sum = ownerMs + queueMs + workMs;
      const ownerPct = sum > 0 ? (ownerMs / maxStageSum) * 100 : 0;
      const queuePct = sum > 0 ? (queueMs / maxStageSum) * 100 : 0;
      const workPct = sum > 0 ? (workMs / maxStageSum) * 100 : 0;
      const tip = `${s.project}: Owner wait ${formatDuration(s.owner_wait_mean_ms)}, Push queue ${formatDuration(s.queue_wait_mean_ms)}, Agent handling ${formatDuration(s.agent_work_mean_ms)}`;
      return `
        <div class="stage-row" title="${esc(tip)}">
          <div class="stage-label">${esc(s.project)}</div>
          <div class="stage-track">
            ${ownerPct > 0 ? `<div class="stage-seg seg-owner" style="width:${Math.max(1.5, ownerPct).toFixed(1)}%"></div>` : ""}
            ${queuePct > 0 ? `<div class="stage-seg seg-queue" style="width:${Math.max(1.5, queuePct).toFixed(1)}%"></div>` : ""}
            ${workPct > 0 ? `<div class="stage-seg seg-agent" style="width:${Math.max(1.5, workPct).toFixed(1)}%"></div>` : ""}
          </div>
          <div class="stage-total mono">${formatDuration(s.end_to_end_ack.median_ms)} p50</div>
        </div>
      `;
    })
    .join("");

  const tableRows = stats
    .map(
      (s) => `
      <tr>
        <td><b>${esc(s.project)}</b></td>
        <td class="mono">${s.message_count}</td>
        <td class="mono">${formatDuration(s.owner_wait_mean_ms)}</td>
        <td class="mono">${formatDuration(s.queue_wait_mean_ms)}</td>
        <td class="mono">${formatDuration(s.agent_work_mean_ms)}</td>
        <td class="mono"><b>${formatDuration(s.end_to_end_ack.median_ms)}</b></td>
        <td class="mono">${formatDuration(s.end_to_end_ack.mean_ms)}</td>
        <td class="mono">${formatDuration(s.end_to_end_ack.p95_ms)}</td>
        <td class="mono">${formatDuration(s.reply_turnaround.median_ms)} / ${formatDuration(s.reply_turnaround.mean_ms)}</td>
      </tr>
    `,
    )
    .join("");

  return `
    <div class="chart-sub">Mean stage duration per receiving project (Owner Hold &rarr; Push Queue &rarr; Agent Handling) plus p50 / Mean / p95 Ack &amp; Reply Round-Trip</div>
    <div class="stage-bars">${stageBars}</div>
    <div class="chart-legend" style="margin-bottom:10px">
      <span class="legend-item"><span class="legend-swatch" style="background:var(--warn-fg)"></span>Owner Approval Wait</span>
      <span class="legend-item"><span class="legend-swatch" style="background:#38bdf8"></span>Push Queue / Busy Wait</span>
      <span class="legend-item"><span class="legend-swatch" style="background:var(--success-fg)"></span>Agent Handling Time</span>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Project</th>
            <th>Msgs</th>
            <th>Owner Wait (Mean)</th>
            <th>Queue Wait (Mean)</th>
            <th>Agent Work (Mean)</th>
            <th>Ack p50</th>
            <th>Ack Mean</th>
            <th>Ack p95</th>
            <th>Reply RTT (p50 / Mean)</th>
          </tr>
        </thead>
        <tbody>${tableRows}</tbody>
      </table>
    </div>
  `;
}

function renderFlowMatrix(report: AnalyticsReport): string {
  const { projects, cells } = report.flow_matrix;
  if (projects.length === 0 || cells.length === 0) {
    return `<div class="chart-empty">No cross-project message flows in the selected period.</div>`;
  }

  const cellMap = new Map(cells.map((c) => [`${c.from_project}\u0000${c.to_project}`, c]));
  const maxCount = Math.max(1, ...cells.map((c) => c.message_count));

  const headerCells = projects
    .map((p) => `<th class="matrix-th">${esc(p)}</th>`)
    .join("");

  const bodyRows = projects
    .map((from) => {
      const cols = projects
        .map((to) => {
          const cell = cellMap.get(`${from}\u0000${to}`);
          if (!cell || cell.message_count === 0) {
            return `<td class="matrix-cell empty-cell">&middot;</td>`;
          }
          const intensity = 0.14 + (cell.message_count / maxCount) * 0.48;
          const pctText =
            cell.completion_rate !== null
              ? `${Math.round(cell.completion_rate * 100)}%`
              : "—";
          const tip = `${from} → ${to}: ${cell.message_count} msg(s) across ${cell.thread_count} thread(s), ${cell.agreed_thread_count} completed (${pctText})`;
          return `
            <td class="matrix-cell" style="background:rgba(56, 189, 248, ${intensity.toFixed(2)})" title="${esc(tip)}">
              <div class="matrix-count">${cell.message_count}</div>
              <div class="matrix-sub">${pctText}</div>
            </td>
          `;
        })
        .join("");
      return `<tr><th class="matrix-row-head">${esc(from)}</th>${cols}</tr>`;
    })
    .join("");

  return `
    <div class="chart-sub">Pairwise message volume (<code>from &rarr; to</code>) with thread completion rate beneath each count</div>
    <div class="table-wrap">
      <table class="matrix-table">
        <thead>
          <tr>
            <th class="matrix-corner">From &darr; / To &rarr;</th>
            ${headerCells}
          </tr>
        </thead>
        <tbody>${bodyRows}</tbody>
      </table>
    </div>
  `;
}

function renderHopHistogram(report: AnalyticsReport): string {
  const hops = report.hop_distribution;
  const totalThreads = hops.reduce((s, h) => s + h.count, 0);
  if (totalThreads === 0) {
    return `<div class="chart-empty">No threads in the selected period.</div>`;
  }

  const width = 280;
  const height = 165;
  const padLeft = 24;
  const padRight = 12;
  const padTop = 22;
  const padBottom = 26;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const maxC = Math.max(1, ...hops.map((h) => h.count));
  const step = plotW / hops.length;
  const barW = Math.min(34, step * 0.62);

  const bars = hops
    .map((h, i) => {
      const cx = padLeft + i * step + step / 2;
      const x = cx - barW / 2;
      const bh = (h.count / maxC) * plotH;
      const y = padTop + plotH - bh;
      const fill = h.bucket === "4+" ? "#d29922" : "#38bdf8";
      return `
        <g>
          <title>${h.bucket} hop(s): ${h.count} thread(s)</title>
          <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(h.count > 0 ? 2 : 0, bh).toFixed(1)}" rx="3" fill="${fill}" />
          <text x="${cx.toFixed(1)}" y="${(y - 5).toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="600" fill="var(--fg-1)">${h.count}</text>
          <text x="${cx.toFixed(1)}" y="${height - 8}" text-anchor="middle" font-size="10.5" fill="var(--fg-2)">${esc(h.bucket)}</text>
        </g>
      `;
    })
    .join("");

  return `
    <div class="chart-sub">Threads by hop count (4+ highlights potential ping-pong)</div>
    <svg class="svg-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Hop count distribution">
      <line x1="${padLeft}" y1="${padTop + plotH}" x2="${width - padRight}" y2="${padTop + plotH}" stroke="var(--border-1)" />
      ${bars}
    </svg>
  `;
}

function renderGovernanceDonut(report: AnalyticsReport): string {
  const g = report.governance;
  const segments: Array<{ label: string; count: number; color: string }> = [
    {
      label: "NEEDS-OWNER",
      count: g.holds_by_reason["NEEDS-OWNER"] ?? 0,
      color: "#d29922",
    },
    {
      label: "MAX_HOPS",
      count: g.holds_by_reason["MAX_HOPS_EXCEEDED"] ?? 0,
      color: "#f85149",
    },
    {
      label: "Route Ask",
      count: g.holds_by_reason["ROUTE_POLICY_ASK"] ?? 0,
      color: "#a855f7",
    },
    {
      label: "Policy / Route Deny",
      count: g.policy_blocks + g.route_denies,
      color: "#fb7185",
    },
    {
      label: "Undo Cancelled",
      count: g.undo_cancellations,
      color: "#8b949e",
    },
  ];
  // Include any other custom hold reasons
  for (const [reason, count] of Object.entries(g.holds_by_reason)) {
    if (
      reason !== "NEEDS-OWNER" &&
      reason !== "MAX_HOPS_EXCEEDED" &&
      reason !== "ROUTE_POLICY_ASK" &&
      reason !== "DISMISSED_BY_OWNER"
    ) {
      segments.push({ label: reason, count, color: "#38bdf8" });
    }
  }

  const totalEvents = segments.reduce((s, seg) => s + seg.count, 0);
  const r = 42;
  const cx = 56;
  const cy = 56;
  const circ = 2 * Math.PI * r;
  let offset = 0;

  const rings =
    totalEvents === 0
      ? `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--border-1)" stroke-width="14" />`
      : segments
          .filter((s) => s.count > 0)
          .map((seg) => {
            const len = (seg.count / totalEvents) * circ;
            const el = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${seg.color}" stroke-width="14" stroke-dasharray="${len.toFixed(2)} ${(circ - len).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 ${cx} ${cy})"><title>${esc(seg.label)}: ${seg.count}</title></circle>`;
            offset += len;
            return el;
          })
          .join("");

  const listItems = segments
    .map(
      (s) => `
      <div class="stat-kv">
        <span><span class="legend-swatch" style="background:${s.color}"></span>${esc(s.label)}</span>
        <span class="mono"><b>${s.count}</b></span>
      </div>
    `,
    )
    .join("");

  return `
    <div class="chart-sub">Safety holds, policy blocks &amp; owner interventions</div>
    <div class="donut-layout">
      <svg width="112" height="112" viewBox="0 0 112 112" role="img" aria-label="Governance events donut">
        ${rings}
        <text x="${cx}" y="${cy - 2}" text-anchor="middle" font-size="16" font-weight="700" fill="var(--fg-1)">${totalEvents}</text>
        <text x="${cx}" y="${cy + 12}" text-anchor="middle" font-size="9.5" fill="var(--fg-3)">events</text>
      </svg>
      <div class="donut-list">
        ${listItems}
        <div class="stat-kv" style="border-top:1px solid var(--border-2);padding-top:4px;margin-top:4px">
          <span>Approved / Dismissed</span>
          <span class="mono">${g.owner_approvals} / ${g.owner_dismissals}</span>
        </div>
      </div>
    </div>
  `;
}

function renderReliabilityCard(report: AnalyticsReport): string {
  const rel = report.reliability;
  const pct =
    rel.first_attempt_rate !== null
      ? Math.round(rel.first_attempt_rate * 100)
      : null;

  return `
    <div class="chart-sub">Active sidecar push vs. passive hook delivery</div>
    <div class="rel-headline">
      <div class="rel-big">${pct !== null ? `${pct}%` : "—"}</div>
      <div class="rel-cap">First-attempt push delivery rate</div>
    </div>
    <div class="rel-bar-track">
      <div class="rel-bar-fill" style="width:${pct ?? 0}%"></div>
    </div>
    <div class="donut-list" style="margin-top:10px">
      <div class="stat-kv"><span>Push / Passive Mode</span><span class="mono"><b>${rel.push_count}</b> / ${rel.passive_count}</span></div>
      <div class="stat-kv"><span>First-Attempt Dispatched</span><span class="mono" style="color:var(--success-fg)"><b>${rel.first_attempt_push}</b></span></div>
      <div class="stat-kv"><span>Retried (&gt;1 attempt)</span><span class="mono" style="color:var(--warn-fg)">${rel.retried_push}</span></div>
      <div class="stat-kv"><span>Pending Queue</span><span class="mono">${rel.pending_push}</span></div>
      <div class="stat-kv"><span>Failed Deliveries</span><span class="mono" style="color:${rel.failed_count > 0 ? "var(--danger-fg)" : "var(--fg-2)"}">${rel.failed_count}</span></div>
    </div>
  `;
}

function renderSlowestThreadsTable(
  threads: ThreadPerformanceRow[],
  sortBy: AnalyticsThreadSort,
): string {
  if (threads.length === 0) {
    return `<div class="chart-empty">No threads in the selected period.</div>`;
  }

  const sorted = [...threads].sort((a, b) => {
    if (sortBy === "hops") {
      if (b.hop_count !== a.hop_count) return b.hop_count - a.hop_count;
      return (b.duration_ms ?? -1) - (a.duration_ms ?? -1);
    }
    const durDiff = (b.duration_ms ?? -1) - (a.duration_ms ?? -1);
    if (durDiff !== 0) return durDiff;
    return b.hop_count - a.hop_count;
  });

  const rows = sorted
    .slice(0, 20)
    .map(
      (t) => `
      <tr class="drill-row" data-drill-thread="${esc(t.thread_id)}" data-drill-archived="${t.archived ? "true" : "false"}" title="Click to inspect thread in Inbox">
        <td>
          <div style="font-weight:600">${esc(t.topic)}</div>
          <div class="mono" style="color:var(--fg-3)">${esc(t.thread_id)}${t.archived ? " · archived" : ""}</div>
        </td>
        <td class="mono">${esc(t.participants.join(", "))}</td>
        <td><span class="badge status-${esc(t.latest_status)}">${esc(t.latest_status)}</span></td>
        <td class="mono">${t.message_count}</td>
        <td class="mono">${t.hop_count}/${t.max_hops}</td>
        <td>
          ${
            t.had_owner_gate
              ? `<span class="badge state-held_owner">Owner Gate</span>`
              : `<span class="badge state-acked">Autonomous</span>`
          }
        </td>
        <td class="mono">
          <b>${formatDuration(t.duration_ms)}</b>${t.completed ? "" : ` <span style="color:var(--fg-3)">(open)</span>`}
        </td>
      </tr>
    `,
    )
    .join("");

  return `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Thread</th>
            <th>Participants</th>
            <th>Status</th>
            <th>Msgs</th>
            <th>Hops</th>
            <th>Autonomy</th>
            <th>Duration</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

export function renderAnalyticsTab(opts: AnalyticsViewOptions): string {
  const presets: Array<{ id: AnalyticsDatePreset; label: string }> = [
    { id: "TODAY", label: "Today" },
    { id: "THIS_WEEK", label: "This Week" },
    { id: "THIS_MONTH", label: "This Month" },
    { id: "CUSTOM", label: "Custom" },
    { id: "ALL", label: "All Time" },
  ];

  const filterBar = `
    <div class="analytics-toolbar">
      <div class="analytics-toolbar-group">
        <div class="filter-pills">
          ${presets
            .map(
              (p) =>
                `<button class="pill ${opts.datePreset === p.id ? "active" : ""}" data-analytics-preset="${p.id}">${p.label}</button>`,
            )
            .join("")}
        </div>
        ${
          opts.datePreset === "CUSTOM"
            ? `<div class="analytics-custom-dates">
                 <input type="date" id="analytics-date-from" value="${esc(opts.customDateFrom)}" aria-label="Analytics from date" />
                 <span style="color:var(--fg-2)">&ndash;</span>
                 <input type="date" id="analytics-date-to" value="${esc(opts.customDateTo)}" aria-label="Analytics to date" />
               </div>`
            : ""
        }
      </div>
      <div class="analytics-toolbar-group">
        <select id="analytics-project-filter" aria-label="Filter analytics by project" style="width:auto;min-width:140px">
          <option value="ALL" ${opts.projectFilter === "ALL" ? "selected" : ""}>All Projects</option>
          ${opts.projects
            .map(
              (p) =>
                `<option value="${esc(p)}" ${opts.projectFilter === p ? "selected" : ""}>${esc(p)}</option>`,
            )
            .join("")}
        </select>
        <label class="check-label">
          <input type="checkbox" id="analytics-include-archived" ${opts.includeArchived ? "checked" : ""} />
          Include archived
        </label>
        <button class="btn btn-sm" id="btn-export-analytics-csv" ${opts.loading ? "disabled" : ""}>Export CSV</button>
        <button class="btn btn-sm" id="btn-export-analytics-json" ${opts.loading ? "disabled" : ""}>Export JSON</button>
      </div>
    </div>
  `;

  if (!opts.report) {
    return `
      <div class="section-scroll">
        ${filterBar}
        <div class="empty">${opts.loading ? "Computing workflow analytics..." : "Click Refresh to load analytics."}</div>
      </div>
    `;
  }

  const r = opts.report;
  const k = r.kpis;

  const exportBanner = opts.lastExport
    ? `
      <div class="export-banner">
        <span>Exported <b>${esc(opts.lastExport.filename)}</b> to <code class="md-code">${esc(opts.lastExport.file_path)}</code></span>
        <div style="display:flex;gap:6px">
          <button class="btn btn-sm" data-open-file="${esc(opts.lastExport.file_path)}">Open File</button>
          <button class="btn btn-sm" data-copy="${esc(opts.lastExport.file_path)}">Copy Path</button>
        </div>
      </div>
    `
    : "";

  return `
    <div class="section-scroll">
      ${filterBar}
      ${exportBanner}

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">Messages</div>
          <div class="kpi-val">${k.total_messages}</div>
          <div class="kpi-sub">${r.reliability.push_count} push &middot; ${r.reliability.passive_count} passive</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Workflow Completion</div>
          <div class="kpi-val">${formatPct(k.completion_rate)}</div>
          <div class="kpi-sub">${k.completed_threads}/${k.total_threads} threads &middot; ${k.active_threads} open</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Autonomy Rate</div>
          <div class="kpi-val">${formatPct(k.autonomy_rate)}</div>
          <div class="kpi-sub">Completed without human gate</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Time to Ack (p50)</div>
          <div class="kpi-val">${formatDuration(k.ack_latency.median_ms)}</div>
          <div class="kpi-sub">Mean ${formatDuration(k.ack_latency.mean_ms)} &middot; p95 ${formatDuration(k.ack_latency.p95_ms)}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Thread Completion (p50)</div>
          <div class="kpi-val">${formatDuration(k.thread_completion_time.median_ms)}</div>
          <div class="kpi-sub">Mean ${formatDuration(k.thread_completion_time.mean_ms)} &middot; Avg ${k.avg_hops_to_resolution ?? "—"} hops</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Owner Gates</div>
          <div class="kpi-val">${k.total_held_events}</div>
          <div class="kpi-sub">Avg wait ${formatDuration(k.owner_approval_wait.mean_ms)} &middot; ${r.governance.owner_approvals} approved</div>
        </div>
      </div>

      <div class="analytics-grid-2">
        <div class="analytics-card">
          <div class="analytics-card-title">Message Volume Over Time</div>
          ${renderVolumeOverTimeChart(r)}
        </div>
        <div class="analytics-card">
          <div class="analytics-card-title">Sent vs. Received by Project</div>
          ${renderProjectVolumeChart(r)}
        </div>
      </div>

      <div class="analytics-card">
        <div class="analytics-card-title">Workflow Latency &amp; Bottleneck Decomposition</div>
        ${renderLatencyBreakdown(r)}
      </div>

      <div class="analytics-card">
        <div class="analytics-card-title">Project-to-Project Flow Matrix</div>
        ${renderFlowMatrix(r)}
      </div>

      <div class="analytics-grid-3">
        <div class="analytics-card">
          <div class="analytics-card-title">Hop Count Distribution</div>
          ${renderHopHistogram(r)}
        </div>
        <div class="analytics-card">
          <div class="analytics-card-title">Governance &amp; Policy Breakdown</div>
          ${renderGovernanceDonut(r)}
        </div>
        <div class="analytics-card">
          <div class="analytics-card-title">Push Router Reliability</div>
          ${renderReliabilityCard(r)}
        </div>
      </div>

      <div class="analytics-card">
        <div class="analytics-card-head">
          <div>
            <div class="analytics-card-title" style="margin:0">Slowest &amp; Longest Threads</div>
            <div class="chart-sub" style="margin:2px 0 0">Click any row to open that thread in the Inbox</div>
          </div>
          <div class="filter-pills">
            <button class="pill ${opts.threadSort === "duration" ? "active" : ""}" data-analytics-sort="duration">By Duration</button>
            <button class="pill ${opts.threadSort === "hops" ? "active" : ""}" data-analytics-sort="hops">By Hops</button>
          </div>
        </div>
        ${renderSlowestThreadsTable(r.slowest_threads, opts.threadSort)}
      </div>
    </div>
  `;
}
