// Server-only: brings the risk inputs up to the minute with Hyperliquid prices.
//
// The z-scores still run on a year of official daily closes (lib/fred.ts). For the indicators that
// Hyperliquid tracks, the latest value is "nowcast": the last official close moved by the
// Hyperliquid market's change since that close —
//     live = close × (Hyperliquid price now ÷ Hyperliquid price at the close time)
// — so the level stays on the official series' scale while moving tick by tick.
//
//   S&P 500 (SPY close, 16:00 New York)   ← xyz:SP500
//   Nasdaq (FRED close, 16:00 New York)   ← xyz:XYZ100
//   Bitcoin (Coinbase daily, 00:00 UTC)   ← BTC
//   USD broad (FRED, ~12:00 New York)     ← EUR, JPY and GBP vs USD (xyz), ICE DXY weights renormalised
//
// VIX has no live Hyperliquid market (xyz:VIX exists but does not trade) and Cboe's own feed refuses
// servers, so it comes straight from CNBC's public quote feed, which carries Cboe's global trading
// hours: the level is the real VIX, not a nowcast. High-yield spreads, AUD/JPY and the stress index
// stay on their daily prints.

import { hlMarks, hlPriceAt } from "./hyperliquid";
import type { RiskInputs, RiskKey } from "./risk";
import { cached } from "./server-cache";

interface VixQuote {
  last: number;
  prevClose: number | null;
  at: number;
}

async function pullVix(): Promise<VixQuote> {
  const url =
    "https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=.VIX&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json";
  const res = await fetch(url, { headers: { "User-Agent": "macro-terminal/0.1" }, cache: "no-store", signal: AbortSignal.timeout(6_000) });
  if (!res.ok) throw new Error(`VIX quote: HTTP ${res.status}`);
  const q = ((await res.json()) as { FormattedQuoteResult?: { FormattedQuote?: Record<string, string>[] } }).FormattedQuoteResult?.FormattedQuote?.[0];
  const last = Number(q?.last?.replace(/,/g, ""));
  // "2026-11-24T03:48:16.000-0500" → add the colon some parsers need in the offset.
  const at = Date.parse((q?.last_time ?? "").replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  if (!(last > 0) || !Number.isFinite(at)) throw new Error("VIX quote: unexpected response");
  const prev = Number(q?.previous_day_closing?.replace(/,/g, ""));
  return { last, prevClose: prev > 0 ? prev : null, at };
}

/** Live VIX, refreshed at most every 15 seconds. */
const vixQuote = () => cached("live:vix", 15_000, pullVix, 15_000, { live: true });

export const LIVE_KEYS = ["SPX", "NDX", "BTC", "USD"] as const;
type LiveKey = (typeof LIVE_KEYS)[number];

/** UTC ms of hh:mm New York time on an ISO date (DST-aware). */
function nyTime(date: string, hh: number, mm = 0): number {
  const [y, m, d] = date.split("-").map(Number);
  let guess = Date.UTC(y, m - 1, d, hh + 5, mm); // EST first guess
  for (let i = 0; i < 2; i++) {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(guess);
    const h = Number(parts.find((p) => p.type === "hour")?.value);
    const mi = Number(parts.find((p) => p.type === "minute")?.value);
    guess -= ((h - hh) * 60 + (mi - mm)) * 60_000;
  }
  return guess;
}

/** Today's date in New York and whether it is a weekday. */
function nyToday(now: number): { date: string; weekday: boolean } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, weekday: !["Sat", "Sun"].includes(get("weekday")) };
}

const closeTime = (key: LiveKey, date: string): number =>
  key === "BTC" ? Date.parse(`${date}T00:00:00Z`) + 86400_000 : key === "USD" ? nyTime(date, 12) : nyTime(date, 16);

// ICE DXY weights for the three currencies Hyperliquid quotes; sign = USD strength when the pair rises.
const USD_LEGS = [
  { coin: "xyz:EUR", w: 0.576, sign: -1 }, // EUR/USD
  { coin: "xyz:JPY", w: 0.136, sign: 1 }, // USD/JPY
  { coin: "xyz:GBP", w: 0.119, sign: -1 }, // GBP/USD
];
const LEG_SUM = USD_LEGS.reduce((s, l) => s + l.w, 0);

/** Ratio (now ÷ at close) for one live indicator, or null if Hyperliquid can't price it. */
async function liveRatio(key: LiveKey, at: number, px: Record<string, number>): Promise<number | null> {
  if (key === "USD") {
    let logChg = 0;
    for (const leg of USD_LEGS) {
      const then = await hlPriceAt(leg.coin, at);
      const now = px[leg.coin];
      if (!then || !now) return null;
      logChg += (leg.sign * leg.w * Math.log(now / then)) / LEG_SUM;
    }
    return Math.exp(logChg);
  }
  const coin = key === "SPX" ? "xyz:SP500" : key === "NDX" ? "xyz:XYZ100" : "BTC";
  const then = await hlPriceAt(coin, at);
  const now = px[coin];
  return then && now ? now / then : null;
}

export interface LiveRisk<K extends string = RiskKey> {
  inputs: RiskInputs<K>;
  /** Indicators that carry a live value. */
  liveKeys: K[];
  /** When the Hyperliquid prices were taken. */
  at: number;
}

/**
 * The inputs with a live final row. On a New York weekday after the last official date a new row
 * is appended (slower series carry forward); otherwise the latest row is updated in place.
 * Returns null when no live price can be had, so the caller falls back to the daily data.
 */
export async function withLivePrices<K extends string>(x: RiskInputs<K>, now = Date.now()): Promise<LiveRisk<K> | null> {
  const marks = (await hlMarks()) ?? { px: {}, at: now };
  const n = x.dates.length;
  const lastDate = x.dates[n - 1];
  const today = nyToday(now);
  const append = today.weekday && today.date > lastDate;

  const values: Partial<Record<K, number>> = {};
  const present = LIVE_KEYS.filter((k) => k in x.series) as (LiveKey & K)[];
  const results = await Promise.allSettled(
    present.map(async (key) => {
      const own = x.lastDates?.[key] ?? lastDate;
      let j = n - 1;
      while (j > 0 && x.dates[j] > own) j--;
      const at = closeTime(key, x.dates[j]);
      if (at > now) return; // the official close is still in the future: nothing to nowcast yet
      const ratio = await liveRatio(key, at, marks.px);
      if (ratio && Number.isFinite(ratio)) values[key] = x.series[key][j] * ratio;
    }),
  );
  for (const r of results) if (r.status === "rejected") console.warn(`[risk:live] ${r.reason instanceof Error ? r.reason.message : r.reason}`);

  // VIX: the quoted level itself, when the quote is from the last four days.
  let vixPrev: number | null = null;
  if ("VIX" in x.series) {
    const q = await vixQuote();
    if (q && now - q.at < 4 * 86400_000) {
      values["VIX" as K] = q.last;
      vixPrev = q.prevClose;
    }
  }
  const liveKeys = Object.keys(values) as K[];
  if (!liveKeys.length) return null;

  const rowDate = append ? today.date : lastDate;
  const series = Object.fromEntries(
    (Object.keys(x.series) as K[]).map((k) => {
      const arr = append ? [...x.series[k], x.series[k][n - 1]] : [...x.series[k]];
      if (values[k] !== undefined) arr[arr.length - 1] = values[k] as number;
      return [k, arr];
    }),
  ) as Record<K, number[]>;
  const lastDates: Partial<Record<K, string>> = { ...x.lastDates };
  // A carried-forward value must keep its own date, or its 1D change would read as zero.
  if (append) for (const k of Object.keys(x.series) as K[]) lastDates[k] ??= lastDate;
  for (const k of liveKeys) lastDates[k] = rowDate;
  // FRED prints the VIX close a day late: if the row before the live one only carries an older
  // close forward, put the previous session's close there so the 1D change matches the quote.
  const vixOwn = x.lastDates?.["VIX" as K] ?? lastDate;
  const dates = append ? [...x.dates, today.date] : x.dates;
  const m = dates.length;
  if (vixPrev !== null && m >= 2 && dates[m - 2] > vixOwn) series["VIX" as K][m - 2] = vixPrev;

  return { inputs: { dates, series, lastDates }, liveKeys, at: marks.at };
}
