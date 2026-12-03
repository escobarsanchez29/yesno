import { notFound } from "next/navigation";
import { CURATED_MARKETS, getMarket } from "../../../lib/markets";
import MarketClient from "./MarketClient";

/** Static export: one HTML page per curated market (Cloudflare Pages). */
export function generateStaticParams() {
  return CURATED_MARKETS.map((m) => ({ id: m.id }));
}

export default async function MarketPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  if (!getMarket(id)) notFound();
  return <MarketClient id={id} />;
}
