// Server-only: risk-on / risk-off score for the Indonesian market. Same method as the global score
// (lib/risk.ts): each indicator z-scored against its own trailing year, signed so positive means
// risk-on, averaged and mapped to 0–100.
//
// Indicators (no free feed carries the Jakarta Composite itself, so EIDO — the iShares MSCI
// Indonesia ETF, in USD — stands in for Indonesian equities):
//   risk-on   EIDO, EEM (EM equities), CPER (copper — Indonesia's metal exports), S&P 500
//   risk-off  USD/IDR, Asia EM corporate spread (ICE BofA), US 10Y real yield, broad dollar
// Sources: Twelve Data (or Yahoo without a key) for EIDO/EEM/CPER/USD/IDR; FRED for the spread and
// real yield; the global risk inputs (lib/fred.ts) for SPY and the dollar, which Hyperliquid
// keeps live (lib/risk-live.ts). USD/IDR's latest value follows the terminal's FX quote.

import { asOf, fetchObservations, getFredRisk, type Obs } from "./fred";
import { getPolicy } from "./live";
import { dailyCloses, getQuotes, usSessionOpen } from "./prices";
import { scoreRisk, type RiskDef, type RiskInputs } from "./risk";
import { withLivePrices } from "./risk-live";
import { cached } from "./server-cache";
import type { RiskPillar, RiskSnapshot } from "./types";

type IdKey = "EIDO" | "EEM" | "CPER" | "SPX" | "IDR" | "ASIAOAS" | "REAL10" | "USD";

const ID_DEFS: (RiskDef & { key: IdKey })[] = [
  { key: "EIDO", label: "Indonesia (EIDO)", side: "ON", decimals: 2, unit: "", chgKind: "pct" },
  { key: "EEM", label: "EM equities (EEM)", side: "ON", decimals: 2, unit: "", chgKind: "pct" },
  { key: "CPER", label: "Copper (CPER)", side: "ON", decimals: 2, unit: "", chgKind: "pct" },
  { key: "SPX", label: "S&P 500 (SPY)", side: "ON", decimals: 0, unit: "", chgKind: "pct" },
  { key: "IDR", label: "USD/IDR", side: "OFF", decimals: 0, unit: "", chgKind: "pct" },
  { key: "ASIAOAS", label: "Asia EM credit", side: "OFF", decimals: 0, unit: "bp", chgKind: "abs" },
  { key: "REAL10", label: "US 10Y real", side: "OFF", decimals: 2, unit: "%", chgKind: "abs" },
  { key: "USD", label: "USD broad", side: "OFF", decimals: 2, unit: "", chgKind: "pct" },
];

const MIN = 60_000;
const DAY = 86400_000;
const DAYS = 650; // a year of scores, each with a year of look-back, plus holidays
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Twelve Data series: 4 credits per pull, so hourly in the US session and every 3h otherwise. */
const tdTtl = () => (usSessionOpen() ? 60 * MIN : 180 * MIN);
const pullMarkets = async () => {
  // Sequential: Twelve Data's per-minute budget is shared with the rest of the terminal.
  const out: Record<string, Obs[]> = {};
  for (const sym of ["EIDO", "EEM", "CPER", "USD/IDR"]) out[sym] = await dailyCloses(sym, DAYS);
  return out;
};
const markets = () => cached("risk:id:markets", tdTtl(), pullMarkets, 2 * MIN);

const pullFred = async () => {
  const now = Date.now();
  const start = isoDay(now - Math.round(2.45 * 365) * DAY);
  const [oas, real] = await Promise.all([fetchObservations("BAMLEMRACRPIASIAOAS", start, isoDay(now)), fetchObservations("DFII10", start, isoDay(now))]);
  return { oas, real };
};
const fredSeries = () => cached("risk:id:fred", 30 * MIN, pullFred);

async function buildInputs(): Promise<RiskInputs<IdKey> | null> {
  const [m, f, global] = await Promise.all([markets(), fredSeries(), getFredRisk()]);
  if (!m || !f || !global) return null;
  const grid = m.EIDO.map((o) => o.date);
  // Global inputs as observations, cut at each series' own last print.
  const fromGlobal = (k: "SPX" | "USD"): Obs[] => {
    const last = global.lastDates?.[k] ?? global.dates[global.dates.length - 1];
    return global.dates.map((date, i) => ({ date, value: global.series[k][i] })).filter((o) => o.date <= last);
  };
  const src: Record<IdKey, Obs[]> = {
    EIDO: m.EIDO,
    EEM: m.EEM,
    CPER: m.CPER,
    SPX: fromGlobal("SPX"),
    IDR: m["USD/IDR"],
    ASIAOAS: f.oas.map((o) => ({ date: o.date, value: o.value * 100 })), // percent → bp
    REAL10: f.real,
    USD: fromGlobal("USD"),
  };
  const keys = Object.keys(src) as IdKey[];
  const cols = Object.fromEntries(keys.map((k) => [k, asOf(src[k], grid)])) as Record<IdKey, (number | undefined)[]>;
  const first = grid.findIndex((_, i) => keys.every((k) => cols[k][i] !== undefined));
  if (first < 0 || grid.length - first < 300) throw new Error("Indonesia risk: history too short");
  return {
    dates: grid.slice(first),
    series: Object.fromEntries(keys.map((k) => [k, cols[k].slice(first) as number[]])) as Record<IdKey, number[]>,
    lastDates: Object.fromEntries(keys.map((k) => [k, src[k][src[k].length - 1].date])) as Record<IdKey, string>,
  };
}

const signed = (n: number, d: number, suffix = "") => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(d)}${suffix}`;

/**
 * Regime pillars, fixed thresholds (judgement calls):
 *   Rupiah    USD/IDR 1-month change, ±1.5% dead band (a weaker rupiah is risk-off)
 *   Equities  EIDO vs its 200-day average, ±2% dead band
 *   EM credit Asia EM corporate spread: <150bp tight, 150–250bp normal, ≥250bp stressed
 *   Carry     BI rate − Fed upper bound: ≥2.5pp wide, 1.5–2.5pp thin, <1.5pp squeezed
 *   Real rate BI rate − Indonesian CPI: ≥2pp supportive, 0–2pp neutral, <0 negative
 *   US real   10Y TIPS yield: <1.5% easy, 1.5–2.5% neutral, ≥2.5% restrictive
 */
function pillars(x: RiskInputs<IdKey>, bi: { rate: number; cpi: number } | null, fedUpper: number | null): RiskPillar[] {
  const n = x.dates.length;
  const s = x.series;
  const idr1m = (s.IDR[n - 1] / s.IDR[Math.max(0, n - 22)] - 1) * 100;
  const ma = s.EIDO.slice(-Math.min(200, n)).reduce((a, v) => a + v, 0) / Math.min(200, n);
  const gap = (s.EIDO[n - 1] / ma - 1) * 100;
  const oas = s.ASIAOAS[n - 1];
  const real = s.REAL10[n - 1];
  const out: RiskPillar[] = [
    {
      key: "rupiah",
      label: "Rupiah",
      state: idr1m > 1.5 ? "Weakening" : idr1m < -1.5 ? "Firming" : "Stable",
      detail: `USD/IDR ${signed(idr1m, 1, "%")} 1m`,
      tone: idr1m > 1.5 ? "off" : idr1m < -1.5 ? "on" : "neutral",
    },
    {
      key: "equities",
      label: "Equities",
      state: gap > 2 ? "Uptrend" : gap < -2 ? "Downtrend" : "At 200d",
      detail: `EIDO ${signed(gap, 1, "%")} vs 200d`,
      tone: gap > 2 ? "on" : gap < -2 ? "off" : "neutral",
    },
    {
      key: "credit",
      label: "EM credit",
      state: oas < 150 ? "Tight" : oas < 250 ? "Normal" : "Stressed",
      detail: `Asia OAS ${oas.toFixed(0)}bp`,
      tone: oas < 150 ? "on" : oas < 250 ? "neutral" : "off",
    },
  ];
  if (bi && fedUpper !== null) {
    const carry = bi.rate - fedUpper;
    out.push({
      key: "carry",
      label: "Carry",
      state: carry >= 2.5 ? "Wide" : carry >= 1.5 ? "Thin" : "Squeezed",
      detail: `BI − Fed ${signed(carry, 2, "pp")}`,
      tone: carry >= 2.5 ? "on" : carry >= 1.5 ? "neutral" : "off",
    });
    const rr = bi.rate - bi.cpi;
    out.push({
      key: "realrate",
      label: "Real rate",
      state: rr >= 2 ? "Supportive" : rr >= 0 ? "Neutral" : "Negative",
      detail: `BI − CPI ${signed(rr, 2, "pp")}`,
      tone: rr >= 2 ? "on" : rr >= 0 ? "neutral" : "off",
    });
  }
  out.push({
    key: "usreal",
    label: "US real",
    state: real < 1.5 ? "Easy" : real < 2.5 ? "Neutral" : "Restrictive",
    detail: `10Y TIPS ${real.toFixed(2)}%`,
    tone: real < 1.5 ? "on" : real < 2.5 ? "neutral" : "off",
  });
  return out;
}

/** Indonesia risk snapshot, with live S&P 500 / dollar (Hyperliquid) and the latest USD/IDR quote. */
export async function getIndonesiaRisk(): Promise<RiskSnapshot | null> {
  const base = await buildInputs();
  if (!base) return null;
  const [live, quotes, policy] = await Promise.all([
    withLivePrices(base).catch(() => null),
    getQuotes().catch(() => null),
    getPolicy().catch(() => null),
  ]);
  const x = live?.inputs ?? base;
  const liveKeys: string[] = [...(live?.liveKeys ?? [])];

  // USD/IDR: the terminal's FX quote is fresher than the daily series' last bar.
  const idr = quotes?.quotes["USD/IDR"];
  if (idr && idr.time) {
    const n = x.dates.length;
    const last = x.series.IDR[n - 1];
    if (Math.abs(idr.price / last - 1) < 0.05) {
      x.series.IDR = [...x.series.IDR.slice(0, -1), idr.price];
      x.lastDates = { ...x.lastDates, IDR: x.dates[n - 1] };
      liveKeys.push("IDR");
    }
  }

  const biRow = policy?.banks.find((b) => b.code === "BI");
  const snap = scoreRisk(ID_DEFS, x, pillars(x, biRow ? { rate: biRow.rate, cpi: biRow.cpi } : null, policy?.fed.upper ?? null), "TWELVEDATA", new Date().toISOString());
  if (liveKeys.length) {
    snap.liveAt = new Date(live?.at ?? Date.now()).toISOString();
    for (const ind of snap.indicators) if (liveKeys.includes(ind.key)) ind.live = true;
  }
  return snap;
}
