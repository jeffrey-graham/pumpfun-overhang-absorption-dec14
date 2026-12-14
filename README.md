# pumpfun-overhang-absorption-dec14

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/jeffrey-graham/pumpfun-overhang-absorption-dec14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/jeffrey-graham/pumpfun-overhang-absorption-dec14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Deterministic, zero-dependency Node 22 TypeScript trading bot for the `pumpfun-replay/v2` (`agent-fun/replay/v2`) harness.

## Strategy Overview

1. **Exact Conservation-of-SOL Overhang Absorption:** Tracks active holder cost basis in O(1) per trade. Because `sum(CurrentHolderCostBasis) - real_quote_reserves` equals cumulative realized profit extracted by prior traders, requiring `costToReserve >= 1.35` on mature curves (`age >= 150` slots, `activeHolders >= 90`, `rq` in `[40, 70]` SOL, within 8% of peak reserve) isolates coins that absorbed genuine early profit-taking and attracted fresh demand rather than un-sold sybil bundles or zero-profit wash bots.
2. **Organic Two-Sided Order Flow & Fee Hygiene:** Filters out 195-bps high-fee curves (`protocolBps <= 125`), uncontested vertical spikes (`buyVolumeShare <= 0.85`), and whale/sniper clips (`avgBuy <= 0.75` SOL across at least 7 buys in the last 15 slots).
3. **Exact BigInt Curve Accounting & Risk Governance:** Mirrors the engine's reserve-offset math and sizes buys to `max_order_bps - 2` (`98 bps`) for zero rejections under both 1x and 2x fee schedules. Accumulates up to 3 tranches under a dynamic drawdown governor (`13%` single-position / `26%` portfolio equity caps), protects gains with a stepped profit ratchet (`+30% -> -5%`, `+45% -> +8%`, `-22%` hard stop), and lets confirmed winners ride through curve graduation (`CompleteEvent`).
4. **Guardrail Scout Sleeve:** Executes small `0.0102` SOL probes (max 1 open, stopping at 24 distinct mints) to guarantee the 20-distinct-mint round-trip guardrail even in sparse 6-hour sessions.

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
