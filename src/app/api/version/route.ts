import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/version
 * Lightweight, uncached deploy-version probe so installed Android & iOS PWAs
 * automatically detect new CI/CD deploys even when sw.js itself did not change.
 */
export function GET() {
  const version = process.env.NEXT_PUBLIC_APP_VERSION || "unknown";
  return NextResponse.json(
    { version },
    {
      status: 200,
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate",
      },
    }
  );
}
