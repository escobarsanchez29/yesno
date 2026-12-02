# YesNo — Will it happen? Yes or No.

A dead-simple prediction market on Solana devnet. Pick YES or NO, watch the
odds move. Built for the Solana **Perps & Prediction Markets** hackathon
(submission due 9 Dec 2026, 21:00 UTC Dec 8).

**Live demo:** https://yesno-market.pages.dev
**Hackathon:** https://hackathons.solana.com/hackathons/perps-and-prediction-markets

## The product

Anyone can open YesNo and trade in seconds:

1. **You get 1,000 play coins, free.** A burner wallet is made in your
   browser — no sign-up, no wallet to install, no devnet setup.
2. **Tap YES or NO.** Big buttons, the chance shown as a percent. The price
   _is_ the crowd's chance: 60% means the crowd thinks it is 60% likely.
3. **If you are right, each share pays 1 coin.** Buy at 40% and win, and 10
   coins turn into about 25.

Every market, trade, price move and payout is a real transaction on Solana
devnet through the PREDICT pm-AMM program — verifiable on Solscan.

## Why Solana

A prediction only works if trading it is cheap and fast. On Solana a trade
costs a fraction of a cent and confirms in under a second, so a 10-coin bet
makes sense. The market state lives on-chain, so anyone can check it instead
of trusting us.

## Why the pm-AMM engine

YesNo runs entirely on the [PREDICT pm-AMM](https://predict-pm-amm.dev)
(`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`), an on-chain program built
on the pm-AMM design from Paradigm (Moallemi & Robinson, 2024). Outcome
tokens get more volatile as the price nears 50% and as the deadline nears;
a constant-product pool or LMSR gives liquidity that does not fit that
shape, and providers can lose almost everything by expiry. The pm-AMM is a
"uniform" market maker: expected loss to arbitrage is a constant fraction
of the pool whatever the price, and it pulls liquidity back as expiry nears
— providers end with about half their starting wealth instead of near
zero. The repo's own checks measured terminal LP wealth at 0.518 vs 0.5
theory.

No custom program was written: writing an AMM from scratch in 7 days only
to chase a tested, live engine would have been worse for users and would
have disqualified the entry from the PREDICT bounty, which requires pm-AMM
as the core of the product. Full decision record:
`../hidden_files/architecture-decision-2026-12-02.md` (in the goal
workspace, not in this repo).

## Honest limits

- **Devnet only, play money.** The coins are mock USDC, free from a faucet,
  worth nothing. Never send real money to a devnet market.
- **Resolution is manual.** Markets are resolved by their creator (the
  YesNo team) using the source of truth stated on each market page. There is
  no oracle or dispute process yet — that is the next thing to build, not
  something we pretend exists.

## Tech

- Next.js 16 (App Router) + React 19, plain CSS, mobile-first. Font: Inter.
- `@pm-amm/sdk` 0.2.0 + `@solana/web3.js` + `@anchor-lang/core` 1.x.
- `lib/burner.ts` + `lib/useBurnerWallet.ts` + `lib/pm-amm-helpers.ts` are
  copied from the official pm-AMM builder kit (MIT, sparkfun-labs/pm-amm)
  with attribution — exact swap quotes, batched market reads, burner
  wallets. Do not hand-roll quotes: stored reserves date from
  `lastAccrualTs`, and a naive quote over-promises 15–80% and fails with
  `SlippageExceeded`.
- Reads are batched (`fetchMarkets`, one RPC call) and poll every 15 s,
  paused when the tab is hidden — the public devnet RPC rate-limits hard.

## Run it

```bash
npm install
npm run dev        # http://localhost:3000
npm run build      # production build (webpack; see next.config.js)
```

No secrets needed to run the app: visitors get funded burner wallets from
the faucet automatically.

## Scripts (devnet, builder wallet)

```bash
node scripts/seed-markets.cjs   # seed the curated markets (needs SOL + mUSDC)
node scripts/e2e.cjs            # full cycle: create -> buy YES -> buy NO ->
                                # redeem pair -> expire -> resolve -> claim
```

Both scripts use the SDK's `ix.*` builders with manual
`sendRawTransaction` + HTTPS polling confirmation, because the sandbox
where they were written cannot hold a websocket (the SDK's `send.*`
confirms over wss and times out there even when the transaction lands).
In the browser, `send.*` works normally.

The builder wallet is Nozi's automation Solana wallet
(`FLj2hrK9YXj8XyWKZ6NX4Fk38tnFsNLq6dJMokvNewQw`); its key is loaded from
`~/workspace/user/wallets/wallets.json` and is never printed or committed.
`.gitignore` excludes all `*-wallet.json` files.

## Markets (seeded by `seed-markets.cjs`)

30 markets across Crypto, Sports, Economy, Forex, Stocks and Tech, plus a
15-minute BTC up/down round market (a fresh round every 15 minutes, resolved
from the BTC price at open vs close), a daily BTC market, and a demo market
("is 2 + 2 = 4?"). Every market ships with its own image in
`public/images/markets/`; a missing image falls back to a category ring, so
the cards never break.

## Status

See `../hidden_files/build-log-2026-12-02.md` for the full build log,
judging-criteria checklist, and the per-feature end-to-end test record.
