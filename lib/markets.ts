/**
 * Curated YesNo markets.
 *
 * The on-chain market (pm-AMM) only stores a short name + expiry + price.
 * Everything a newcomer needs to understand the question — the plain-English
 * question, what "YES" means, how the market is decided and who decides it —
 * lives here, next to the market's on-chain address (PDA).
 *
 * `pda` is filled in by scripts/seed-markets.cjs. A market with `pda: null`
 * is announced but not live yet — the UI shows it as "coming soon".
 *
 * Resolution is manual: the market creator (builder wallet) resolves after
 * expiry, using the stated source of truth. That is how pm-AMM works today
 * (no oracle); we say so on every market page instead of pretending
 * otherwise.
 *
 * NOTE (2 Dec 2026): the first seed's three crypto price markets (BTC $95k,
 * SOL $150, ETH $3,500) were created with levels far above the live spot
 * prices that day (BTC ~$60.5k, SOL ~$73.50, ETH ~$1,700 — verified live
 * on CoinGecko). They stay on-chain (they will resolve NO after Dec 9 and
 * their liquidity will be reclaimed) but are NOT listed here, so the app
 * never shows a market whose level is nonsense. They are replaced below by
 * btc-65k, eth-1800, sol-80 and xrp-1, set near the money.
 *
 * HIDDEN FROM THE UI (2 Dec 2026, global-audience decision — the app is for
 * the world, not one country): rain-samarinda (103270278218970), rain-jakarta
 * (16156518021203), rain-bandung (273254520360483), rain-surabaya
 * (95471145918427), rain-balikpapan (259566054163695), ihsg-5500
 * (152341779158685), usdidr-18500 (36377881732929). They stay ON-CHAIN
 * (resolve + reclaim per schedule) but are not listed here, so the UI never
 * shows a country-specific market — same pattern as btc-95k above.
 */

export interface CuratedMarket {
  /** URL slug, e.g. "btc-65k". */
  id: string;
  /** The question, in plain words. */
  question: string;
  /** What YES means, in one sentence. */
  yesMeans: string;
  /** What NO means, in one sentence. */
  noMeans: string;
  /** Category shown as a tag. */
  category: "Crypto" | "Sports" | "Economy" | "Forex" | "Stocks" | "Tech" | "Fun" | "Demo";
  /** How the market is decided — the source of truth. */
  decidedBy: string;
  /** Unix seconds when trading stops (matches the on-chain endTs). */
  endsAt: number;
  /** On-chain market PDA (base58), or null if not seeded yet. */
  pda: string | null;
  /** On-chain numeric marketId, or null if not seeded yet. */
  marketId: number | null;
  /** Seed price in bps (5000 = 50%). */
  seedPriceBps: number;
  /** Liquidity seeded at creation, in mUSDC. */
  seedUsdc: number;
  /** Seconds the on-chain market lives (durationSecs at creation). */
  durationSecs: number;
}

// Dates are relative to seeding day (2 Dec 2026). Durations are what the
// chain enforces; endsAt is updated by the seed script to the real endTs.
// The three 9-day markets are LAST: 9-day duration is untested on-chain, so
// if it fails the seed script stops there and the other 30 still go live.
export const CURATED_MARKETS: CuratedMarket[] = [
  {
    id: "btc-etf-inflow",
    question: "Will US Bitcoin ETFs see a positive inflow day tomorrow?",
    yesMeans: "YES wins if the total net inflow into US spot Bitcoin ETFs is above $0 for the next full day.",
    noMeans: "NO wins if the total net flow is zero or negative.",
    category: "Crypto",
    decidedBy: "Farside Investors US Bitcoin ETF flow data. Resolver: YesNo team.",
    endsAt: 1796317646,
    pda: "126pdsVPi6KyisJ4W3VffFoSdBaGeAzodyaVPeetwtza",
    marketId: 72494482995772,
    seedPriceBps: 5000,
    seedUsdc: 50,
    durationSecs: 2 * 24 * 3600,
  },
  {
    id: "demo-2plus2",
    question: "Demo: is 2 + 2 = 4?",
    yesMeans: "YES wins. (This is the practice market — it ends in 10 minutes so you can see a full market: trade, finish, claim.)",
    noMeans: "NO wins if 2 + 2 is somehow not 4. It is 4.",
    category: "Demo",
    decidedBy: "Basic maths. Resolver: YesNo team.",
    endsAt: 1796145455,
    pda: "BVqwai6Jj7LPwYymvmSPAnDX8jh7SMe6cSTu9ikGYoh1",
    marketId: 177703830113207,
    seedPriceBps: 5000,
    seedUsdc: 50,
    durationSecs: 600,
  },
  // ---- Crypto (corrected levels — spot 2 Dec 2026: BTC ~$60.5k, ETH ~$1,700, SOL ~$73.50, XRP ~$0.95) ----
  {
    id: "btc-65k",
    question: "Will Bitcoin trade above $65,000 before Dec 9?",
    yesMeans: "YES wins if BTC trades at $65,000 or higher even once before the market ends.",
    noMeans: "NO wins if BTC stays below $65,000 the whole time.",
    category: "Crypto",
    decidedBy: "Bitcoin price on CoinGecko. Resolver: YesNo team.",
    endsAt: 1796750886,
    pda: "2wsvBcMcQHMSucCh4qvGg5WjZhMH7PCAPmoQ74jhVNfZ",
    marketId: 243853875248630,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 7 * 24 * 3600,
  },
  {
    id: "eth-1800",
    question: "Will Ethereum trade above $1,800 before Dec 9?",
    yesMeans: "YES wins if ETH trades at $1,800 or higher even once before the market ends.",
    noMeans: "NO wins if ETH stays below $1,800 the whole time.",
    category: "Crypto",
    decidedBy: "Ethereum price on CoinGecko. Resolver: YesNo team.",
    endsAt: 1796750891,
    pda: "8o4aaMBBHHExCDF7xbKH6MwSeh88Y8WJqpN8wyua6yd9",
    marketId: 108253992908585,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 7 * 24 * 3600,
  },
  {
    id: "sol-80",
    question: "Will Solana (SOL) trade above $80 before Dec 9?",
    yesMeans: "YES wins if SOL trades at $80 or higher even once before the market ends.",
    noMeans: "NO wins if SOL stays below $80 the whole time.",
    category: "Crypto",
    decidedBy: "Solana price on CoinGecko. Resolver: YesNo team.",
    endsAt: 1796750895,
    pda: "6phcKEzqDWHhto3BZb43EjQ6rGZjqvTZfH9cpsX7Ytg9",
    marketId: 234521729473924,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 7 * 24 * 3600,
  },
  {
    id: "xrp-1",
    question: "Will XRP trade above $1.00 before Dec 9?",
    yesMeans: "YES wins if XRP trades at $1.00 or higher even once before the market ends.",
    noMeans: "NO wins if XRP stays below $1.00 the whole time.",
    category: "Crypto",
    decidedBy: "XRP price on CoinGecko. Resolver: YesNo team.",
    endsAt: 1796750900,
    pda: "7NZShkoPsBJzJ1s3MGhzimwPH37WCcFYaYxLCBuKegZb",
    marketId: 54518669284821,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 7 * 24 * 3600,
  },
  // ---- Sports ----
  {
    id: "madrid-sociedad",
    question: "Will Real Madrid beat Real Sociedad on Dec 2?",
    yesMeans: "YES wins if Real Madrid win the match in normal time.",
    noMeans: "NO wins if Real Sociedad win or the match is a draw.",
    category: "Sports",
    decidedBy: "Official LaLiga match result. Resolver: YesNo team.",
    endsAt: 1796254104,
    pda: "7wzG47ipjNwfr4K1yXcNwViKfJ8NN73UFjwzJRrMRsH9",
    marketId: 112264133439333,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 30 * 3600,
  },
  {
    id: "madrid-bilbao",
    question: "Will Real Madrid beat Athletic Bilbao on Dec 6?",
    yesMeans: "YES wins if Real Madrid win the match in normal time.",
    noMeans: "NO wins if Athletic Bilbao win or the match is a draw.",
    category: "Sports",
    decidedBy: "Official LaLiga match result. Resolver: YesNo team.",
    endsAt: 1796578109,
    pda: "5xaNC6QqYEEXyRtE8JNYRqPbhdx99KBsRQS6NzzDGPKx",
    marketId: 280616501518310,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  {
    id: "arsenal-tottenham",
    question: "Will Arsenal beat Tottenham on Dec 6?",
    yesMeans: "YES wins if Arsenal win the match in normal time.",
    noMeans: "NO wins if Tottenham win or the match is a draw.",
    category: "Sports",
    decidedBy: "Official Premier League match result. Resolver: YesNo team.",
    endsAt: 1796578113,
    pda: "4P3RWCuh7s9rwWiYjuKmfLThDqpPZP4SuSAGBcXdkTrZ",
    marketId: 196944181008035,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  {
    id: "liverpool-chelsea",
    question: "Will Liverpool beat Chelsea on Dec 5?",
    yesMeans: "YES wins if Liverpool win the match in normal time.",
    noMeans: "NO wins if Chelsea win or the match is a draw.",
    category: "Sports",
    decidedBy: "Official Premier League match result. Resolver: YesNo team.",
    endsAt: 1796578118,
    pda: "9f3pjMNkMmMCxFGcySvUL6HPQci7myGmZ7PxsCRJS1pT",
    marketId: 134103168722685,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  {
    id: "f1-pole-wins",
    question: "Will the pole-sitter win the Abu Dhabi Grand Prix on Dec 6?",
    yesMeans: "YES wins if the driver who starts from pole position wins the race.",
    noMeans: "NO wins if any other driver wins the race.",
    category: "Sports",
    decidedBy: "Official Formula 1 race result. Resolver: YesNo team.",
    endsAt: 1796578122,
    pda: "FiARnAwt8i4jQNDmq89deuEYESECHcQLRAq6uPdDzNZ1",
    marketId: 44242418783663,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  // ---- Economy ----
  {
    id: "jobs-up",
    question: "Will US unemployment come in above 4.1% in the November jobs report?",
    yesMeans: "YES wins if the November unemployment rate released Dec 4 is above 4.1%.",
    noMeans: "NO wins if it is 4.1% or lower.",
    category: "Economy",
    decidedBy: "US Bureau of Labor Statistics (BLS) jobs report, Dec 4. Resolver: YesNo team.",
    endsAt: 1796491745,
    pda: "USaPD3BTUPfj8zmPkd74hvGFDKdMtaDK34fXmG9xsNw",
    marketId: 176256636155084,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 4 * 24 * 3600,
  },
  {
    id: "gold-3700",
    question: "Will gold trade above $3,700 at Friday's close?",
    yesMeans: "YES wins if the gold spot price is above $3,700 at the close on Friday Dec 5.",
    noMeans: "NO wins if gold closes at $3,700 or below.",
    category: "Economy",
    decidedBy: "LBMA gold spot price. Resolver: YesNo team.",
    endsAt: 1796578154,
    pda: "HysiMSfE8gYnDKYQQSXNSLsevyQtnkbLjecC4pquEk4R",
    marketId: 8919021948528,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  // ---- Forex (all Friday Dec 5 close) ----
  {
    id: "eurusd-110",
    question: "Will EUR/USD be above 1.10 at Friday's close?",
    yesMeans: "YES wins if EUR/USD is above 1.10 at the close on Friday Dec 5.",
    noMeans: "NO wins if it is 1.10 or below.",
    category: "Forex",
    decidedBy: "ECB euro foreign exchange reference rates. Resolver: YesNo team.",
    endsAt: 1796578158,
    pda: "DXcEUS7MpqQxFUXM1KWziQEcLg3fWFck9ZEqrnvqZsbV",
    marketId: 67425365883569,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  {
    id: "gbpusd-131",
    question: "Will GBP/USD be above 1.31 at Friday's close?",
    yesMeans: "YES wins if GBP/USD is above 1.31 at the close on Friday Dec 5.",
    noMeans: "NO wins if it is 1.31 or below.",
    category: "Forex",
    decidedBy: "ECB / Federal Reserve H.10 reference rates. Resolver: YesNo team.",
    endsAt: 1796578167,
    pda: "51TZFgWCUX9kfAj5V4NB1UHShRPptkWYbPv93pniTeDg",
    marketId: 8697583178022,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  {
    id: "usdjpy-160",
    question: "Will USD/JPY be BELOW 160 at Friday's close?",
    yesMeans: "YES wins if USD/JPY is below 160 at the close on Friday Dec 5.",
    noMeans: "NO wins if it is 160 or above.",
    category: "Forex",
    decidedBy: "ECB / Federal Reserve H.10 reference rates. Resolver: YesNo team.",
    endsAt: 1796578172,
    pda: "99Sp36d3s2G2v9JCZtzU9CvFbEHEaCHthwXetHZKNuck",
    marketId: 56234406426467,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  {
    id: "audusd-067",
    question: "Will AUD/USD be above 0.67 at Friday's close?",
    yesMeans: "YES wins if AUD/USD is above 0.67 at the close on Friday Dec 5.",
    noMeans: "NO wins if it is 0.67 or below.",
    category: "Forex",
    decidedBy: "ECB / Federal Reserve H.10 reference rates. Resolver: YesNo team.",
    endsAt: 1796578176,
    pda: "48AZwYgeCCbaz7X8YPBsyW87UBA4F7qDDHc1W6zZeidd",
    marketId: 11495484961022,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  // ---- US Stocks (all Friday Dec 5 close, Nasdaq official close) ----
  {
    id: "nvda-155",
    question: "Will NVIDIA stock close above $155 on Friday?",
    yesMeans: "YES wins if NVDA closes above $155 on Friday Dec 5.",
    noMeans: "NO wins if it closes at $155 or below.",
    category: "Stocks",
    decidedBy: "Official Nasdaq closing price for NVDA. Resolver: YesNo team.",
    endsAt: 1796578181,
    pda: "xDC1Yawx3ZkfK2XSDkCdrg2ukpfb97wJi8cU9LGViaY",
    marketId: 88522802410592,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  {
    id: "aapl-360",
    question: "Will Apple stock close above $360 on Friday?",
    yesMeans: "YES wins if AAPL closes above $360 on Friday Dec 5.",
    noMeans: "NO wins if it closes at $360 or below.",
    category: "Stocks",
    decidedBy: "Official Nasdaq closing price for AAPL. Resolver: YesNo team.",
    endsAt: 1796578185,
    pda: "2ifsZshEoiBLZqVgrmjpBBSSKkRvcFnjJPRdQiMttjNH",
    marketId: 47501428744758,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  {
    id: "msft-500",
    question: "Will Microsoft stock close above $500 on Friday?",
    yesMeans: "YES wins if MSFT closes above $500 on Friday Dec 5.",
    noMeans: "NO wins if it closes at $500 or below.",
    category: "Stocks",
    decidedBy: "Official Nasdaq closing price for MSFT. Resolver: YesNo team.",
    endsAt: 1796578190,
    pda: "2SF79iNmMME68ppPLyCYQWwKus65sy92QtVQXfCTzgcr",
    marketId: 99102847884526,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  {
    id: "tsla-425",
    question: "Will Tesla stock close above $425 on Friday?",
    yesMeans: "YES wins if TSLA closes above $425 on Friday Dec 5.",
    noMeans: "NO wins if it closes at $425 or below.",
    category: "Stocks",
    decidedBy: "Official Nasdaq closing price for TSLA. Resolver: YesNo team.",
    endsAt: 1796578194,
    pda: "8EfigtzPS57KBhd1ZBpAHFE9QGPTF36KxMTRXiqhLQrX",
    marketId: 182627264090017,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  {
    id: "googl-300",
    question: "Will Alphabet (Google) stock close above $300 on Friday?",
    yesMeans: "YES wins if GOOGL closes above $300 on Friday Dec 5.",
    noMeans: "NO wins if it closes at $300 or below.",
    category: "Stocks",
    decidedBy: "Official Nasdaq closing price for GOOGL. Resolver: YesNo team.",
    endsAt: 1796578199,
    pda: "BUVsb7yXLkqzNsBCh5vS3y3QjBWURExFnUzTUX3SgXvc",
    marketId: 46074179168286,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  // ---- Tech ----
  {
    id: "googl-35t",
    question: "Will Alphabet be worth more than $3.5 trillion at Friday's close?",
    yesMeans: "YES wins if Alphabet's market capitalisation is above $3.5 trillion at the close on Friday Dec 5.",
    noMeans: "NO wins if it is $3.5 trillion or below.",
    category: "Tech",
    decidedBy: "Alphabet market capitalisation from Nasdaq official data. Resolver: YesNo team.",
    endsAt: 1796578203,
    pda: "4btEXHtWdyoXPAFcGo7EgN9gUzBqZQw1M2dKns96hRzj",
    marketId: 71572228523626,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  {
    id: "spacex-2launches",
    question: "Will SpaceX launch two Falcon 9 rockets this week?",
    yesMeans: "YES wins if both NROL-132 and CHORUS launch before the market ends.",
    noMeans: "NO wins if either launch does not happen in time.",
    category: "Tech",
    decidedBy: "SpaceX official launch log. Resolver: YesNo team.",
    endsAt: 1796578208,
    pda: "27FM9zRpAGJCRfQbCLCfHT129yPv4yZ7dWeedrkj3eBb",
    marketId: 151606655658476,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  {
    id: "msft-second",
    question: "Will Microsoft still be the world's #2 most valuable company at Friday's close?",
    yesMeans: "YES wins if Microsoft is still ranked #2 by market capitalisation at the close on Friday Dec 5.",
    noMeans: "NO wins if any other company overtakes Microsoft for the #2 spot.",
    category: "Tech",
    decidedBy: "Company market capitalisations from Nasdaq official data. Resolver: YesNo team.",
    endsAt: 1796578212,
    pda: "BHXwbbcLcj8TqeXRuR9nCvJAM5wjy9wP5KjouxBBRQ8b",
    marketId: 1452717237095,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 5 * 24 * 3600,
  },
  {
    id: "ios-262",
    question: "Will Apple release iOS 26.2 before Dec 9?",
    yesMeans: "YES wins if Apple ships iOS 26.2 to the public before the market ends.",
    noMeans: "NO wins if iOS 26.2 is not released by then.",
    category: "Tech",
    decidedBy: "Apple Support release notes. Resolver: YesNo team.",
    endsAt: 1796751017,
    pda: "58Bnid8insFVAQrNZe2AAzE44wf7WjjfdcvkxEjg22RB",
    marketId: 190285635906409,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 7 * 24 * 3600,
  },
  // ---- 9-day markets (LAST — duration untested on-chain) ----
  {
    id: "fed-hike",
    question: "Will the US Federal Reserve RAISE interest rates at its Dec 9 meeting?",
    yesMeans: "YES wins if the Fed raises its target rate at the Dec 9 FOMC meeting.",
    noMeans: "NO wins if the Fed holds rates steady or cuts them.",
    category: "Economy",
    decidedBy: "Federal Reserve FOMC statement, Dec 9. Resolver: YesNo team.",
    endsAt: 1796923821,
    pda: "vDW61oDRyL8EaFcRAmGoc3fu9BFGyzB41Z1n6F3wqxt",
    marketId: 84743305393249,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 9 * 24 * 3600,
  },
  {
    id: "cpi-37",
    question: "Will US inflation (November CPI) come in above 3.7%?",
    yesMeans: "YES wins if the November CPI year-on-year figure released Dec 10 is above 3.7%.",
    noMeans: "NO wins if it is 3.7% or lower.",
    category: "Economy",
    decidedBy: "US Bureau of Labor Statistics (BLS) CPI release, Dec 10. Resolver: YesNo team.",
    endsAt: 1796923826,
    pda: "3wUjsm8pogYonymPs9RTyV1YFdd4ZSrg2tmaKmyGgPdJ",
    marketId: 111771910762185,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 9 * 24 * 3600,
  },
  {
    id: "avgo-earnings",
    question: "Will Broadcom beat Wall Street expectations in its Dec 9 earnings?",
    yesMeans: "YES wins if Broadcom's Dec 9 earnings beat the Wall Street consensus.",
    noMeans: "NO wins if earnings meet or miss expectations.",
    category: "Tech",
    decidedBy: "Broadcom earnings release, Dec 9 (after market close). Resolver: YesNo team.",
    endsAt: 1796923830,
    pda: "49TNiqrub8axqgcPA7ca95vncd29kmKWfbEzTQ1SwqmZ",
    marketId: 163149457763408,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 9 * 24 * 3600,
  },
  // ---- Daily market (F7 — the "Pasar Harian" pattern) ----
  // One crypto market a day, same shape every day: BTC above a level near
  // spot at 12:00 UTC. Level set from the live spot when created (BTC
  // $60,532 at 09:37 UTC, 2 Dec 2026 — $61,000 is ~0.8% above spot).
  // Deliberately LAST in this array: it was created last, so the home
  // page's "New" strip (last live markets in array order) picks it up.
  {
    id: "btc-daily-61000",
    question: "Will Bitcoin be above $61,000 at 12:00 UTC today?",
    yesMeans: "YES wins if the Bitcoin price on CoinGecko is $61,000 or higher at 12:00 UTC today (Dec 2).",
    noMeans: "NO wins if it is below $61,000 at 12:00 UTC today.",
    category: "Crypto",
    decidedBy: "Bitcoin price on CoinGecko at 12:00 UTC, Dec 2. Resolver: YesNo team.",
    endsAt: 1796212824,
    pda: "5DKvWxZca69HbT6vBM9kc3BjLn8XmX3UvTtSBVHt3Je9",
    marketId: 91986811779662,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 66157,
  },
  // ---- BTC up/down 15-minute rounds (§21 item 5) ----
  // DYNAMIC market: a new pm-AMM round is created every ~15 minutes by
  // scripts/btc-rounds.cjs and published to the yesno-rounds Worker + KV.
  // pda / marketId / endsAt are NULL here on purpose — the app reads the
  // live round from the Worker at runtime (lib/useBtcRound), so a new
  // round never needs a redeploy. The entry exists so the static export
  // generates /market/btc-updown-15m and the market flows through the
  // same data path as every other market. It is EXCLUDED from the home
  // list + strips (shown only in the Live strip while a round is active).
  {
    id: "btc-updown-15m",
    question: "Will Bitcoin be UP or DOWN in the next 15 minutes?",
    yesMeans: "YES wins if Bitcoin is higher at the end of the round than at the start.",
    noMeans: "NO wins if Bitcoin is the same or lower at the end of the round.",
    category: "Crypto",
    decidedBy: "Bitcoin price on CoinGecko at the start and end of the 15-minute round. Resolver: YesNo team.",
    endsAt: 0,
    pda: null,
    marketId: null,
    seedPriceBps: 5000,
    seedUsdc: 20,
    durationSecs: 900,
  },
];

export function getMarket(id: string): CuratedMarket | undefined {
  return CURATED_MARKETS.find((m) => m.id === id);
}
