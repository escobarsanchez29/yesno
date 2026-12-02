import Link from "next/link";
import { Logo } from "../../lib/Logo";

export default function About() {
  return (
    <main>
      <p>
        <Link href="/">← All markets</Link>
      </p>
      <Logo size={44} />
      <h1 style={{ fontSize: 30, lineHeight: 1.2 }}>How YesNo works</h1>

      <section className="card">
        <h2>The idea, in 30 seconds</h2>
        <p>
          A prediction market lets anyone put a price on a future event. If
          you think Bitcoin will pass $65,000, you buy YES. If the crowd
          disagrees, YES is cheap — and if you turn out right, each YES share
          pays 1 coin. The price <em>is</em> the probability: 62% means the
          crowd thinks there is a 62% chance.
        </p>
        <p>
          That is useful because prices aggregate what many people know.
          Polls ask what people say; markets ask what people will back with
          money — even play money.
        </p>
      </section>

      <section className="card">
        <h2>What makes YesNo different</h2>
        <p>
          <strong>Playing in seconds.</strong> No sign-up, no wallet to
          install, no real money. Your play wallet is made in your browser
          and starts with 1,000 free coins. Other prediction markets ask for
          an account, a wallet, sometimes ID — and real money.
        </p>
        <p>
          <strong>A price is always there.</strong> YesNo prices come from
          an automated market maker (the pm-AMM below), not an order book —
          so you never wait for someone to take the other side. The price is
          always available and moves with the crowd.
        </p>
        <p>
          <strong>Markets about everyday life, everywhere.</strong> Sports,
          crypto, tech and the economy — questions the global platforms
          don&apos;t ask, about things ordinary people actually follow.
        </p>
        <p>
          <strong>Lightning markets and a daily market.</strong> A whole
          market — trade, finish, claim — in 10 minutes, or a fresh crypto
          market every day at 12:00 UTC. No waiting weeks to see how it ends.
        </p>
      </section>

      <section className="card">
        <h2>Why Solana?</h2>
        <p>
          Trading a prediction needs to be cheap and fast, or nobody bothers
          for small questions. On Solana, a trade costs a fraction of a cent
          and confirms in under a second, so a 10-coin bet makes sense. The
          market itself — the money, the prices, the payouts — lives on-chain,
          so anyone can check it instead of trusting our word.
        </p>
      </section>

      <section className="card">
        <h2>Why the pm-AMM engine?</h2>
        <p>
          YesNo does not run its own market-making maths. Underneath it is the{" "}
          <a href="https://predict-pm-amm.dev" target="_blank" rel="noreferrer">
            PREDICT pm-AMM
          </a>
          , an on-chain program built on the pm-AMM design from Paradigm
          (Moallemi &amp; Robinson, 2024).
        </p>
        <p>
          The problem it solves: outcome tokens get more volatile as the price
          nears 50% and as the deadline approaches. A normal constant-product
          pool or LMSR gives liquidity that does not fit that shape — liquidity
          providers bleed unevenly and can lose almost everything by expiry.
          The pm-AMM is a &ldquo;uniform&rdquo; market maker: its expected loss
          to arbitrage is a constant fraction of the pool whatever the price
          is, and it pulls liquidity back as expiry nears, so providers end
          with about half their starting wealth instead of near zero. In the
          pm-AMM repo&apos;s own checks, that terminal wealth measured 0.518
          against a theory of 0.5.
        </p>
        <p>
          Practically, that means our markets can offer a price from the first
          minute, stay tradeable all the way to the deadline, and pay winners
          1 coin per winning share — with a 2% fee on the coin leg, split
          between the protocol and the market creator.
        </p>
      </section>

      <section className="card">
        <h2>What is real here, and what is not</h2>
        <p>
          <strong>Real:</strong> every market, trade, price move and payout is
          a real transaction on Solana devnet, through the pm-AMM program. You
          can open any transaction on Solscan and verify it.
        </p>
        <p>
          <strong>Play money:</strong> the coins are mock USDC on devnet,
          free from a faucet. They are worth nothing. Never send real money to
          a devnet market.
        </p>
        <p>
          <strong>Honest limit:</strong> markets are resolved by their
          creator (the YesNo team) using the source of truth stated on each
          market page. There is no price oracle or dispute process yet — that
          is the next thing to build, not something we pretend exists.
        </p>
      </section>

      <section className="card">
        <h2>Live numbers</h2>
        <p>
          The home page shows live on-chain numbers: how many markets are
          live and how many play coins sit in their pools. Prices refresh
          every 15 seconds, and every page shows when its numbers were last
          updated — if a refresh fails, it says so instead of quietly
          showing you old prices. Every trade pays the 2% fee, half of which
          goes to the market creator — that fee is the engine&apos;s real
          revenue line, and it is visible on-chain.
        </p>
        <p>
          <Link href="/">← Back to the markets</Link>
        </p>
      </section>
    </main>
  );
}
