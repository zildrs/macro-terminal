"use client";

import { useMemo, useState } from "react";
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { PaneNotice, Panel, Segmented, SourceTag } from "@/components/ui/panel";
import { axisProps, ChartTip, cursorProps, GRID_STROKE, longDate, monthTick, SERIES, stepTicks } from "@/components/ui/chart";
import { useTerminal } from "@/lib/store";
import type { EconIndicator } from "@/lib/types";
import { cn, fmt, fmtSigned } from "@/lib/utils";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Reference period of a reading: "Oct '26", "Q3 '26", or "Dec 03" for weekly/daily data. */
function period(i: EconIndicator): string {
  const y = i.date.slice(2, 4);
  const m = Number(i.date.slice(5, 7));
  if (i.freq === "Q") return `Q${Math.ceil(m / 3)} '${y}`;
  if (i.freq === "M") return `${MONTHS[m - 1]} '${y}`;
  return `${MONTHS[m - 1]} ${i.date.slice(8, 10)}`;
}

/** A reading in its unit: "3.7%", "+165K", "−$105.1B", "0.22pp". */
function val(i: EconIndicator, v: number): string {
  if (i.unit === "$B") return `${v < 0 ? "−" : ""}$${fmt(Math.abs(v), i.decimals)}B`;
  if (i.key === "nfp") return `${fmtSigned(v, 0)}K`;
  return `${fmt(v, i.decimals)}${i.unit}`;
}

type Tone = "hawk" | "dove" | "flat";
const TONE: Record<Tone, string> = {
  hawk: "border-down/40 bg-down/10 text-down",
  dove: "border-up/40 bg-up/10 text-up",
  flat: "border-line-strong bg-raised text-ink-2",
};

/** Direction of the latest change for Fed policy: hotter data is hawkish (higher-for-longer, stronger dollar). */
function signal(i: EconIndicator): { label: string; tone: Tone } | null {
  if (i.prior === null || i.hawkishWhenUp === 0) return null;
  const d = (i.value - i.prior) * i.hawkishWhenUp;
  const eps = 10 ** -i.decimals / 2;
  if (Math.abs(i.value - i.prior) < eps) return { label: "UNCH", tone: "flat" };
  return d > 0 ? { label: "HOTTER", tone: "hawk" } : { label: "COOLER", tone: "dove" };
}

/** Where the latest reading sits in its 5-year range. */
function RangeBar({ i }: { i: EconIndicator }) {
  const span = i.max5y - i.min5y || 1;
  const at = ((i.value - i.min5y) / span) * 100;
  return (
    <div className="relative h-1.5 w-full min-w-[56px] rounded-full bg-line" title={`5Y range ${val(i, i.min5y)} – ${val(i, i.max5y)}; latest is above ${i.pct5y}% of readings`}>
      <span aria-hidden className="absolute top-1/2 h-2.5 w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-[1px] bg-ink" style={{ left: `${Math.min(100, Math.max(0, at))}%` }} />
    </div>
  );
}

export function UsDataTable() {
  const econ = useTerminal((s) => s.econ);
  const down = useTerminal((s) => !!s.down.econ);
  const sel = useTerminal((s) => s.econKey);
  const setSel = useTerminal((s) => s.setEconKey);

  if (!econ) {
    return (
      <Panel title="US Economic Data" tag="E1">
        <PaneNotice down={down} what="US economic data" />
      </Panel>
    );
  }
  const groups = [...new Set(econ.indicators.map((i) => i.group))];
  return (
    <Panel
      title="US Economic Data"
      tag="E1"
      right={<SourceTag source="FRED" title={`FRED, checked ${econ.fetchedAt.slice(0, 16).replace("T", " ")}Z; re-checked every 2 hours`} />}
      bodyClassName="overflow-auto p-0"
    >
      <table className="w-full border-collapse text-xs">
        <thead className="sticky top-0 z-10 bg-panel">
          <tr className="text-2xs uppercase tracking-wide text-ink-3 [&>th]:border-b [&>th]:border-line [&>th]:px-2 [&>th]:py-1 [&>th]:font-medium">
            <th className="text-left">Release</th>
            <th className="text-left">Period</th>
            <th className="text-right">Latest</th>
            <th className="text-right">Prior</th>
            <th className="text-right">1Y ago</th>
            <th className="hidden w-28 text-left md:table-cell">5Y range</th>
            <th className="text-right">Signal</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => (
            <GroupRows key={g} group={g} rows={econ.indicators.filter((i) => i.group === g)} sel={sel} onSelect={setSel} />
          ))}
        </tbody>
      </table>
      <p className="px-2 py-1.5 text-2xs text-ink-3">
        Click a row to chart it. Signal = the latest change for the Fed: hotter inflation, jobs or activity is hawkish (stronger dollar,
        higher global yields). Range marker = latest reading within its 5-year low–high.
      </p>
    </Panel>
  );
}

function GroupRows({ group, rows, sel, onSelect }: { group: string; rows: EconIndicator[]; sel: string; onSelect: (k: string) => void }) {
  return (
    <>
      <tr>
        <td colSpan={7} className="bg-base/40 px-2 pb-0.5 pt-1.5 text-2xs font-semibold uppercase tracking-[0.08em] text-ink-3">
          {group}
        </td>
      </tr>
      {rows.map((i) => {
        const sig = signal(i);
        const active = i.key === sel;
        return (
          <tr
            key={i.key}
            onClick={() => onSelect(i.key)}
            onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onSelect(i.key))}
            tabIndex={0}
            aria-selected={active}
            title={i.impact}
            className={cn(
              "cursor-pointer border-b border-line/60 outline-none hover:bg-raised/60 focus-visible:bg-raised [&>td]:px-2 [&>td]:py-[3px]",
              active && "bg-raised",
            )}
          >
            <td className={cn("truncate", active ? "text-ink" : "text-ink-2")}>
              <span aria-hidden className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full" style={{ background: active ? SERIES.s1 : "transparent" }} />
              {i.label}
            </td>
            <td className="num text-ink-3">{period(i)}</td>
            <td className="num text-right font-semibold text-ink">{val(i, i.value)}</td>
            <td className="num text-right text-ink-2">{i.prior === null ? "—" : val(i, i.prior)}</td>
            <td className="num text-right text-ink-3">{i.yearAgo === null ? "—" : val(i, i.yearAgo)}</td>
            <td className="hidden md:table-cell">
              <RangeBar i={i} />
            </td>
            <td className="text-right">
              {sig ? (
                <span className={cn("num inline-block whitespace-nowrap rounded-sm border px-1 text-2xs font-semibold leading-[14px]", TONE[sig.tone])}>{sig.label}</span>
              ) : (
                <span className="text-ink-3">—</span>
              )}
            </td>
          </tr>
        );
      })}
    </>
  );
}

type Range = "1Y" | "2Y" | "5Y";
const YEARS: Record<Range, number> = { "1Y": 1, "2Y": 2, "5Y": 5 };

export function UsDataChart() {
  const econ = useTerminal((s) => s.econ);
  const down = useTerminal((s) => !!s.down.econ);
  const sel = useTerminal((s) => s.econKey);
  const nonce = useTerminal((s) => s.cursorNonce);
  const [range, setRange] = useState<Range>("5Y");
  const ind = econ?.indicators.find((i) => i.key === sel) ?? econ?.indicators[0];

  const data = useMemo(() => {
    if (!ind) return [];
    const last = Date.parse(ind.history[ind.history.length - 1].date);
    const from = new Date(last - YEARS[range] * 365.25 * 86400_000 - 15 * 86400_000).toISOString().slice(0, 10);
    return ind.history.filter((p) => p.date >= from);
  }, [ind, range]);
  const ticks = useMemo(() => {
    if (!data.length || !ind) return [0, 1];
    const vals = data.map((p) => p.value);
    const spread = Math.max(...vals) - Math.min(...vals) || Math.abs(vals[0]) || 1;
    const step = 10 ** Math.floor(Math.log10(spread / 4));
    return stepTicks(ind.group === "Inflation" ? [...vals, 2] : vals, step);
  }, [data, ind]);

  if (!econ || !ind) {
    return (
      <Panel title="US Data History" tag="E2">
        <PaneNotice down={down} what="US economic data" />
      </Panel>
    );
  }
  const first = data[0];
  const chg = first ? ind.value - first.value : null;
  const zero = ticks[0] < 0 && ticks[ticks.length - 1] > 0;
  const dec = Math.max(0, ind.decimals);
  return (
    <Panel
      title={`${ind.label} — history`}
      tag="E2"
      right={<Segmented label="Chart range" value={range} options={["1Y", "2Y", "5Y"] as const} onChange={setRange} />}
      bodyClassName="gap-1.5"
    >
      <div className="flex shrink-0 flex-wrap items-baseline gap-x-4 gap-y-1">
        <div>
          <div className="num text-2xs text-ink-3">LATEST · {period(ind)}</div>
          <div className="num text-xl font-semibold leading-6 text-ink">{val(ind, ind.value)}</div>
        </div>
        <div>
          <div className="num text-2xs text-ink-3">{range} CHANGE</div>
          <div className="num text-sm text-ink-2">{chg === null ? "—" : `${fmtSigned(chg, dec)}${ind.unit === "%" || ind.unit === "pp" ? "pp" : ind.unit === "$B" ? "B" : ind.unit}`}</div>
        </div>
        <div>
          <div className="num text-2xs text-ink-3">5Y LOW – HIGH</div>
          <div className="num text-sm text-ink-2">
            {val(ind, ind.min5y)} – {val(ind, ind.max5y)}
          </div>
        </div>
        <div>
          <div className="num text-2xs text-ink-3">5Y PERCENTILE</div>
          <div className="num text-sm text-ink-2">{ind.pct5y}</div>
        </div>
      </div>
      <div className="min-h-[140px] flex-1">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart key={`${nonce}-${ind.key}`} data={data} margin={{ top: 6, right: 0, bottom: 0, left: 4 }}>
            <CartesianGrid stroke={GRID_STROKE} vertical={false} />
            <XAxis dataKey="date" {...axisProps} tickFormatter={monthTick} minTickGap={48} />
            <YAxis
              {...axisProps}
              orientation="right"
              width={44}
              domain={[ticks[0], ticks[ticks.length - 1]]}
              ticks={ticks}
              tickFormatter={(v: number) => fmt(v, ticks.some((t) => !Number.isInteger(t)) ? Math.min(2, dec || 1) : 0)}
            />
            {zero && <ReferenceLine y={0} stroke="#52525b" />}
            {ind.group === "Inflation" && <ReferenceLine y={2} stroke={SERIES.up} strokeOpacity={0.6} strokeDasharray="3 3" label={{ value: "Fed 2%", position: "insideTopLeft", fill: "#71717a", fontSize: 10 }} />}
            <Tooltip cursor={cursorProps} isAnimationActive={false} content={<ChartTip labelFormat={longDate} valueFormat={(v) => val(ind, v)} />} />
            <Line dataKey="value" name={ind.label} stroke={SERIES.s1} strokeWidth={2} dot={false} activeDot={{ r: 4, stroke: "#18181b", strokeWidth: 2 }} isAnimationActive={false} type={ind.freq === "Q" ? "linear" : "monotone"} />
          </LineChart>
        </ResponsiveContainer>
      </div>
      <div className="shrink-0 space-y-0.5 border-t border-line pt-1.5 text-2xs">
        <p className="text-ink-2">
          <span className="font-semibold text-ink-3">WHY IT MATTERS · </span>
          {ind.impact}
        </p>
        <p className="num text-ink-3">{ind.source} · {ind.freq === "D" ? "daily, charted weekly" : ind.freq === "W" ? "weekly" : ind.freq === "M" ? "monthly" : "quarterly"}</p>
      </div>
    </Panel>
  );
}
