import type { Metadata } from "next";
import { Inter, Sora } from "next/font/google";
import Link from "next/link";
import "./globals.css";
import { Logo } from "../lib/Logo";
import { HeaderWallet } from "../lib/HeaderWallet";
import { WalletAdapterMount } from "../lib/WalletAdapterMount";

/**
 * Typography: Inter for body (clear, neutral, mobile-legible) + Sora for
 * display (logo + big headings — modern, bold, still easy to read).
 * Loaded via next/font (self-hosted at build, no runtime Google Fonts
 * dependency).
 */
const inter = Inter({
  subsets: ["latin"],
  display: "swap",
  weight: ["400", "500", "600", "700", "800"],
});

const sora = Sora({
  subsets: ["latin"],
  display: "swap",
  weight: ["600", "700", "800"],
  variable: "--font-display",
});

export const metadata: Metadata = {
  title: "YesNo — Will it happen? Yes or No.",
  description:
    "A dead-simple prediction market on Solana devnet. Pick YES or NO, watch the odds move. Play money only — 1,000 free coins when you open the app.",
  icons: { icon: "/favicon.svg" },
};

export const viewport = { width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className={`${inter.className} ${sora.variable}`}>
        {/* §34 — the wallet-adapter providers (Phantom / Solflare) mount
            client-only, outside the page content, so the static export's
            server render never touches wallet code. */}
        <WalletAdapterMount />
        <div className="wrap">
          <header className="top">
            <Link className="logo-link" href="/" aria-label="YesNo — home">
              <Logo size={30} />
            </Link>
            <nav className="topnav">
              <Link href="/positions">My positions</Link>
              <Link href="/settings">Settings</Link>
              <HeaderWallet />
            </nav>
          </header>
          {children}
          <footer className="foot small">
            <div className="foot-brand">
              <Logo size={24} />
              <span>YesNo — prediction markets for everyone.</span>
            </div>
            <p>
              YesNo runs on the{" "}
              <a href="https://predict-pm-amm.dev" target="_blank" rel="noreferrer">
                PREDICT pm-AMM
              </a>{" "}
              — a prediction-market engine on Solana. Prices move with real
              trading, not votes. Resolution is by the YesNo team using the
              source stated on each market.{" "}
              <Link href="/#how-it-works">How it works →</Link>
            </p>
            <p>
              Devnet only. The coins here are play money with no real value.
              Never send real money to a devnet market.
            </p>
          </footer>
        </div>
      </body>
    </html>
  );
}
