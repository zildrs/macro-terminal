import { NextResponse } from "next/server";
import { getUsEconomy } from "@/lib/us-econ";

export const dynamic = "force-dynamic";

/** GET /api/useconomy — key US releases (CPI, payrolls, GDP, …) with five years of history. 503 when FRED is unreachable. */
export async function GET() {
  const data = await getUsEconomy();
  if (!data) return NextResponse.json({ error: "source unavailable" }, { status: 503 });
  return NextResponse.json(data, { headers: { "Cache-Control": "no-store" } });
}
