// Server-only: the US data releases that move global markets, five years back, from FRED.
//
// Each series is pulled with a year of extra history so year-over-year changes cover the full
// five years. Readings are refreshed every 2 hours (stale-while-revalidate, kept on disk), so a
// release shows up the day FRED publishes it — usually within an hour of the 08:30 ET print.

import type { EconIndicator, EconPayload } from "./types";
import { fetchObservations, type Obs } from "./fred";
import { cached } from "./server-cache";

type Transform = "level" | "yoy" | "mom" | "diff";

interface Def extends Omit<EconIndicator, "date" | "value" | "prior" | "yearAgo" | "min5y" | "max5y" | "pct5y" | "history" | "source"> {
  id: string;
  transform: Transform;
  /** Divides the raw value before the transform (e.g. persons → thousands). */
  scale?: number;
}

const DEFS: Def[] = [
  // Inflation — sets the Fed's path, so the dollar and global yields.
  { key: "cpi", label: "CPI", group: "Inflation", id: "CPIAUCSL", transform: "yoy", freq: "M", unit: "%", decimals: 1, hawkishWhenUp: 1,
    impact: "Headline inflation. A hot print pushes Fed cut odds out, lifting the dollar and global bond yields." },
  { key: "corecpi", label: "Core CPI", group: "Inflation", id: "CPILFESL", transform: "yoy", freq: "M", unit: "%", decimals: 1, hawkishWhenUp: 1,
    impact: "CPI ex food and energy — the trend the Fed watches most closely in the CPI report." },
  { key: "corepce", label: "Core PCE", group: "Inflation", id: "PCEPILFE", transform: "yoy", freq: "M", unit: "%", decimals: 1, hawkishWhenUp: 1,
    impact: "The Fed's own 2% target measure." },
  { key: "ppi", label: "PPI (final demand)", group: "Inflation", id: "PPIFIS", transform: "yoy", freq: "M", unit: "%", decimals: 1, hawkishWhenUp: 1,
    impact: "Producer prices — pipeline pressure that feeds into CPI and into US import demand." },
  // Labor — the other half of the Fed's mandate.
  { key: "nfp", label: "Nonfarm payrolls", group: "Labor", id: "PAYEMS", transform: "diff", freq: "M", unit: "K", decimals: 0, hawkishWhenUp: 1,
    impact: "Monthly job gains. The single biggest scheduled mover of the dollar, Treasuries and global equities." },
  { key: "unrate", label: "Unemployment rate", group: "Labor", id: "UNRATE", transform: "level", freq: "M", unit: "%", decimals: 1, hawkishWhenUp: -1,
    impact: "A rising rate brings Fed cuts forward (weaker dollar) but also recession fears (risk-off)." },
  { key: "ahe", label: "Avg hourly earnings", group: "Labor", id: "CES0500000003", transform: "yoy", freq: "M", unit: "%", decimals: 1, hawkishWhenUp: 1,
    impact: "Wage growth — whether inflation can stay sticky through services." },
  { key: "claims", label: "Initial jobless claims", group: "Labor", id: "ICSA", transform: "level", scale: 1000, freq: "W", unit: "K", decimals: 0, hawkishWhenUp: -1,
    impact: "Weekly layoffs — the earliest hard signal of a turning labor market." },
  { key: "jolts", label: "Job openings (JOLTS)", group: "Labor", id: "JTSJOL", transform: "level", scale: 1000, freq: "M", unit: "M", decimals: 2, hawkishWhenUp: 1,
    impact: "Labor demand. Falling openings cool wages without layoffs." },
  // Growth — US demand is the world's largest import market.
  { key: "gdp", label: "Real GDP (q/q ann.)", group: "Growth", id: "A191RL1Q225SBEA", transform: "level", freq: "Q", unit: "%", decimals: 1, hawkishWhenUp: 1,
    impact: "Overall US growth — drives global demand, earnings and commodity prices." },
  { key: "retail", label: "Retail sales (m/m)", group: "Growth", id: "RSAFS", transform: "mom", freq: "M", unit: "%", decimals: 1, hawkishWhenUp: 1,
    impact: "US consumer spending, about two-thirds of GDP and a key source of demand for Asian exporters." },
  { key: "indpro", label: "Industrial production", group: "Growth", id: "INDPRO", transform: "yoy", freq: "M", unit: "%", decimals: 1, hawkishWhenUp: 1,
    impact: "Factory output — tied to global manufacturing and industrial commodities." },
  // Consumer & housing.
  { key: "umich", label: "UMich sentiment", group: "Consumer & housing", id: "UMCSENT", transform: "level", freq: "M", unit: "", decimals: 1, hawkishWhenUp: 1,
    impact: "Consumer mood and inflation expectations; leads spending." },
  { key: "houst", label: "Housing starts", group: "Consumer & housing", id: "HOUST", transform: "level", freq: "M", unit: "K", decimals: 0, hawkishWhenUp: 1,
    impact: "Most rate-sensitive sector — shows how hard Fed policy is biting." },
  // Rates & trade.
  { key: "curve", label: "10Y − 2Y curve", group: "Rates & trade", id: "T10Y2Y", transform: "level", freq: "D", unit: "pp", decimals: 2, hawkishWhenUp: 0,
    impact: "Inversion (below 0) has preceded every US recession since the 1970s; re-steepening often comes as cuts near." },
  { key: "trade", label: "Trade balance", group: "Rates & trade", id: "BOPGSTB", transform: "level", scale: 1000, freq: "M", unit: "$B", decimals: 1, hawkishWhenUp: 0,
    impact: "Goods and services balance — the US deficit is the rest of the world's export surplus." },
];

const TRANSFORM_LABEL: Record<Transform, string> = { level: "level", yoy: "YoY %", mom: "m/m %", diff: "monthly change" };
const DAY = 86400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const r = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;

function transform(obs: Obs[], t: Transform): Obs[] {
  if (t === "level") return obs;
  if (t === "yoy") {
    const by = new Map(obs.map((o) => [o.date, o.value]));
    return obs.flatMap((o) => {
      const prev = by.get(`${Number(o.date.slice(0, 4)) - 1}${o.date.slice(4)}`);
      return prev ? [{ date: o.date, value: (o.value / prev - 1) * 100 }] : [];
    });
  }
  return obs.slice(1).map((o, i) => ({ date: o.date, value: t === "mom" ? (o.value / obs[i].value - 1) * 100 : o.value - obs[i].value }));
}

/** Daily data → the last reading of each week (Friday-ending), to keep five years light. */
function weekly(obs: Obs[]): Obs[] {
  const out: Obs[] = [];
  for (const o of obs) {
    const wk = Math.floor((Date.parse(o.date) + 3 * DAY) / (7 * DAY));
    const last = out[out.length - 1];
    if (last && Math.floor((Date.parse(last.date) + 3 * DAY) / (7 * DAY)) === wk) out[out.length - 1] = o;
    else out.push(o);
  }
  return out;
}

function build(def: Def, raw: Obs[], now: number): EconIndicator {
  const scaled = def.scale ? raw.map((o) => ({ date: o.date, value: o.value / def.scale! })) : raw;
  let obs = transform(scaled, def.transform);
  const cutoff = isoDay(now - Math.round(5 * 365.25) * DAY);
  obs = obs.filter((o) => o.date >= cutoff);
  if (!obs.length) throw new Error(`US data ${def.id}: no readings in the last 5 years`);
  const hist = def.freq === "D" ? weekly(obs) : obs;
  const last = obs[obs.length - 1];
  // "Prior" is the previous release: the day before for daily data would be noise, so use a week.
  const priorObs = def.freq === "D" ? obs.filter((o) => Date.parse(o.date) <= Date.parse(last.date) - 7 * DAY).pop() : obs[obs.length - 2];
  const yearAgoObs = obs.filter((o) => Date.parse(o.date) <= Date.parse(last.date) - 365 * DAY).pop();
  const vals = obs.map((o) => o.value);
  const d = def.decimals + 1;
  const { id, transform: t, scale: _s, ...meta } = def;
  return {
    ...meta,
    source: `FRED ${id}, ${TRANSFORM_LABEL[t]}`,
    date: last.date,
    value: r(last.value, d),
    prior: priorObs ? r(priorObs.value, d) : null,
    yearAgo: yearAgoObs ? r(yearAgoObs.value, d) : null,
    min5y: r(Math.min(...vals), d),
    max5y: r(Math.max(...vals), d),
    pct5y: Math.round((vals.filter((v) => v <= last.value).length / vals.length) * 100),
    history: hist.map((o) => ({ date: o.date, value: r(o.value, d) })),
  };
}

async function pull(): Promise<EconPayload> {
  const now = Date.now();
  const start = isoDay(now - Math.round(6.3 * 365) * DAY); // 5 years + a year for YoY + a quarter
  const end = isoDay(now);
  const results = await Promise.allSettled(DEFS.map((d) => fetchObservations(d.id, start, end)));
  const indicators: EconIndicator[] = [];
  results.forEach((res, i) => {
    if (res.status === "fulfilled") {
      try {
        indicators.push(build(DEFS[i], res.value, now));
      } catch (err) {
        console.warn(`[us-econ] ${err instanceof Error ? err.message : err}`);
      }
    } else console.warn(`[us-econ] ${res.reason instanceof Error ? res.reason.message : res.reason}`);
  });
  // A partial pull would overwrite a complete cached one; only accept it if most series came back.
  if (indicators.length < DEFS.length * 0.75) throw new Error(`US data: only ${indicators.length}/${DEFS.length} series answered`);
  return { indicators, fetchedAt: new Date(now).toISOString() };
}

/** Key US releases with five years of history. Null when FRED is unreachable and nothing is cached. */
export const getUsEconomy = () => cached("fred:useconomy", 2 * 3600_000, pull);
