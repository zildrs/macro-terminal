import { NextResponse } from "next/server";
import { getIndonesiaRisk } from "@/lib/risk-id";

export const dynamic = "force-dynamic";

/** GET /api/risk/id — risk-on / risk-off score for the Indonesian market. 503 when its sources are unreachable. */
export async function GET() {
  const snap = await getIndonesiaRisk().catch((err: unknown) => {
    console.warn(`[risk:id] ${err instanceof Error ? err.message : err}`);
    return null;
  });
  if (!snap) return NextResponse.json({ error: "source unavailable" }, { status: 503 });
  return NextResponse.json(snap, { headers: { "Cache-Control": "no-store" } });
}
