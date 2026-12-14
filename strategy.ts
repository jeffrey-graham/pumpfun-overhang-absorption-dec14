import {
  BPS,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface StrategyConfig {
  readonly rqMinSol: number;
  readonly rqMaxSol: number;
  readonly pyramidRqMaxSol: number;
  readonly minAgeSlots: number;
  readonly minActiveHolders: number;
  readonly maxDrawdownFromPeakRq: number;
  readonly minCostToReserveRatio: number;
  readonly maxProtocolFeeBps: bigint;
  readonly flowWindowSlots: number;
  readonly minBuysInWindow: number;
  readonly maxBuyVolumeShare: number;
  readonly maxAvgBuySol: number;
  readonly hardStopLoss: number;
  readonly ratchet1Activation: number;
  readonly ratchet1Floor: number;
  readonly ratchet2Activation: number;
  readonly ratchet2Floor: number;
  readonly positionEquityFrac: number;
  readonly portfolioEquityFrac: number;
  readonly maxConcurrentCore: number;
  readonly maxTranches: number;
  readonly targetDistinctMints: number;
  readonly scoutSpendLamports: bigint;
  readonly scoutMaxHoldSlots: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  rqMinSol: 40,
  rqMaxSol: 70,
  pyramidRqMaxSol: 72,
  minAgeSlots: 150,
  minActiveHolders: 90,
  maxDrawdownFromPeakRq: 0.08,
  minCostToReserveRatio: 1.35,
  maxProtocolFeeBps: 125n,
  flowWindowSlots: 15,
  minBuysInWindow: 7,
  maxBuyVolumeShare: 0.85,
  maxAvgBuySol: 0.75,
  hardStopLoss: 0.22,
  ratchet1Activation: 0.30,
  ratchet1Floor: -0.05,
  ratchet2Activation: 0.45,
  ratchet2Floor: 0.08,
  positionEquityFrac: 0.13,
  portfolioEquityFrac: 0.26,
  maxConcurrentCore: 3,
  maxTranches: 3,
  targetDistinctMints: 24,
  scoutSpendLamports: 10_200_000n,
  scoutMaxHoldSlots: 20,
};

interface Reserves {
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
}

interface HolderLedger {
  tokens: number;
  costSol: number;
}

interface FlowSample {
  slot: number;
  isBuy: boolean;
  sol: number;
}

interface MintTrack {
  createSlot: number;
  lastTradeSlot: number;
  recVq: bigint;
  recVt: bigint;
  recRq: bigint;
  recRt: bigint;
  offQuote: bigint;
  offTokens: bigint;
  complete: boolean;
  lastProtocolBps: bigint;
  lastCreatorBps: bigint;
  holders: Map<Pubkey, HolderLedger>;
  activeHolders: number;
  sumHolderCostSol: number;
  peakRqSol: number;
  flow: FlowSample[];
  flowHead: number;
}

interface PositionMeta {
  tier: 'core' | 'scout';
  openedSlot: number;
  tranches: number;
  totalSpentLamports: bigint;
  entryPrice: number;
  peakPrice: number;
  lastAddSlot: number;
}

const LAMPORTS_PER_SOL_NUM = 1e9;
const MIN_COUNTED_BUY_LAMPORTS = 10_000_000n;
const MIN_ORDER_SPEND_LAMPORTS = 10_200_000n;
const FEE_BUFFER_LAMPORTS = 25_000_000n;
const BUY_MIN_REAL_TOKENS = 70_000_000_000_000n;
const SCOUT_MIN_REAL_TOKENS = 100_000_000_000_000n;
const SELL_HOLD_FOR_GRAD_TOKENS = 35_000_000_000_000n;
const SELL_HOLD_FOR_GRAD_RQ_SOL = 78.5;
const ACTIVE_HOLDER_TOKEN_THRESHOLD = 1e5;
const FLOW_RETENTION_SLOTS = 20;
const STALE_PRUNE_INTERVAL_SLOTS = 2_000;
const STALE_MINT_IDLE_SLOTS = 6_000;
const STALE_MINT_MAX_RQ_LAMPORTS = 10_000_000_000n;

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

function feeOf(amount: bigint, bps: bigint): bigint {
  return ceilDiv(amount * bps, BPS);
}

/**
 * Apply the replay engine's exact reserve offset scaling so decision-time quotes
 * and order-size caps remain invariant to our own cumulative market impact.
 */
function applyReserveOffset(recorded: Reserves, offQuote: bigint, offTokens: bigint): Reserves {
  let num = 1n;
  let den = 1n;
  if (offTokens > recorded.rt) {
    num = recorded.rt;
    den = offTokens;
  }
  if (offQuote < 0n && recorded.rq * den < num * -offQuote) {
    num = recorded.rq;
    den = -offQuote;
  }
  const scale = (x: bigint): bigint =>
    num === den ? x : x >= 0n ? (x * num) / den : -((-x * num) / den);
  const q = scale(offQuote);
  const t = scale(offTokens);
  return {
    vq: recorded.vq + q,
    rq: recorded.rq + q,
    vt: recorded.vt - t,
    rt: recorded.rt - t,
  };
}

function decisionReserves(m: MintTrack): Reserves {
  return applyReserveOffset(
    { vq: m.recVq, vt: m.recVt, rq: m.recRq, rt: m.recRt },
    m.offQuote,
    m.offTokens,
  );
}

function recentFlow(
  m: MintTrack,
  slot: number,
  lookbackSlots: number,
): { buySol: number; sellSol: number; buyCount: number; sellCount: number } {
  while (m.flowHead < m.flow.length && slot - m.flow[m.flowHead].slot > FLOW_RETENTION_SLOTS) {
    m.flowHead++;
  }
  if (m.flowHead > 256) {
    m.flow = m.flow.slice(m.flowHead);
    m.flowHead = 0;
  }
  let buySol = 0;
  let sellSol = 0;
  let buyCount = 0;
  let sellCount = 0;
  for (let k = m.flow.length - 1; k >= m.flowHead; k--) {
    const sample = m.flow[k];
    if (slot - sample.slot > lookbackSlots) break;
    if (sample.isBuy) {
      buySol += sample.sol;
      buyCount++;
    } else {
      sellSol += sample.sol;
      sellCount++;
    }
  }
  return { buySol, sellSol, buyCount, sellCount };
}

export function createStrategy(cfg: StrategyConfig = DEFAULT_CONFIG): Bot {
  let txFee = 105_000n;
  let safeOrderBps = 98n;
  let maxOpenPositions = 5;
  let maxOrdersPerBatch = 16;
  let peakEquity = 10_000_000_000n;
  let lastPruneSlot = 0;

  const mints = new Map<Pubkey, MintTrack>();
  const posMeta = new Map<Pubkey, PositionMeta>();
  const countedMints = new Set<Pubkey>();
  const scoutedMints = new Set<Pubkey>();

  return {
    onHello(state: BotState): void {
      txFee =
        BigInt(state.hello.fees.base_fee_lamports) +
        BigInt(state.hello.fees.priority_fee_lamports);
      const maxOrderBps = BigInt(state.hello.caps.max_order_bps_of_real_reserve);
      // 2 bps headroom keeps multi-tranche buys below max_order_size even under 2x fee rescoring.
      safeOrderBps = maxOrderBps > 2n ? maxOrderBps - 2n : maxOrderBps;
      maxOpenPositions = state.hello.caps.max_open_positions;
      maxOrdersPerBatch = state.hello.caps.max_orders_per_batch;
      peakEquity = BigInt(state.hello.capital.lamports);
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;

      // 1. Reconcile fills, exact BotOffset deltas, and position metadata.
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        const m = mints.get(fill.mint);
        const quoteLamports = BigInt(fill.quote_lamports);
        const feeLamports = BigInt(fill.fee_lamports);
        const tokenAmount = BigInt(fill.token_amount);

        if (m && !fill.client_id.startsWith('_writeoff_')) {
          if (fill.side === 'buy') {
            m.offQuote += quoteLamports - feeLamports;
            m.offTokens += tokenAmount;
          } else {
            m.offQuote -= quoteLamports + feeLamports;
            m.offTokens -= tokenAmount;
          }
        }

        if (fill.side === 'buy') {
          let pm = posMeta.get(fill.mint);
          if (!pm) {
            const tier = fill.client_id.startsWith('s') ? 'scout' : 'core';
            pm = {
              tier,
              openedSlot: fill.slot,
              tranches: 0,
              totalSpentLamports: 0n,
              entryPrice: 0,
              peakPrice: 0,
              lastAddSlot: fill.slot,
            };
            posMeta.set(fill.mint, pm);
          }
          pm.tranches++;
          pm.totalSpentLamports += quoteLamports;
          pm.lastAddSlot = fill.slot;
          if (m && m.recVt > 0n) {
            const spot = Number(m.recVq) / Number(m.recVt);
            if (pm.entryPrice === 0) pm.entryPrice = spot;
            if (spot > pm.peakPrice) pm.peakPrice = spot;
          }
        } else {
          const pos = state.positions.get(fill.mint);
          if (!pos || pos.token_amount === 0n) {
            const pm = posMeta.get(fill.mint);
            if (pm && pm.totalSpentLamports >= MIN_COUNTED_BUY_LAMPORTS) {
              countedMints.add(fill.mint);
            }
            posMeta.delete(fill.mint);
          }
        }
      }

      // 2. Process on-chain events and maintain O(1) Conservation-of-SOL cost-basis state.
      const touched = new Set<Pubkey>();
      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          mints.set(ev.mint, {
            createSlot: ev.slot,
            lastTradeSlot: ev.slot,
            recVq: BigInt(ev.virtual_quote_reserves),
            recVt: BigInt(ev.virtual_token_reserves),
            recRq: 0n,
            recRt: BigInt(ev.real_token_reserves),
            offQuote: 0n,
            offTokens: 0n,
            complete: false,
            lastProtocolBps: BigInt(state.hello.fees.protocol_bps_fallback),
            lastCreatorBps: BigInt(state.hello.fees.creator_bps_fallback),
            holders: new Map<Pubkey, HolderLedger>(),
            activeHolders: 0,
            sumHolderCostSol: 0,
            peakRqSol: 0,
            flow: [],
            flowHead: 0,
          });
        } else if (ev.event === 'TradeEvent') {
          const m = mints.get(ev.mint);
          if (!m) continue;
          m.lastTradeSlot = ev.slot;
          m.recVq = BigInt(ev.virtual_quote_reserves);
          m.recVt = BigInt(ev.virtual_token_reserves);
          m.recRq = BigInt(ev.real_quote_reserves);
          m.recRt = BigInt(ev.real_token_reserves);
          const protocolBps = BigInt(ev.fee_basis_points || '0');
          if (protocolBps > 0n) {
            m.lastProtocolBps = protocolBps;
            m.lastCreatorBps = BigInt(ev.creator_fee_basis_points || '0');
          }

          const sol = Number(ev.quote_amount) / LAMPORTS_PER_SOL_NUM;
          const tokens = Number(ev.token_amount);
          const rqSol = Number(m.recRq) / LAMPORTS_PER_SOL_NUM;
          if (rqSol > m.peakRqSol) m.peakRqSol = rqSol;

          let holder = m.holders.get(ev.user);
          if (!holder) {
            holder = { tokens: 0, costSol: 0 };
            m.holders.set(ev.user, holder);
          }
          const wasActive = holder.tokens > ACTIVE_HOLDER_TOKEN_THRESHOLD;
          if (ev.is_buy) {
            holder.tokens += tokens;
            holder.costSol += sol;
            m.sumHolderCostSol += sol;
          } else if (holder.tokens > 0) {
            const soldFrac = Math.min(1, tokens / holder.tokens);
            const removedCost = holder.costSol * soldFrac;
            holder.costSol -= removedCost;
            m.sumHolderCostSol -= removedCost;
            holder.tokens = Math.max(0, holder.tokens - tokens);
          }
          const isActive = holder.tokens > ACTIVE_HOLDER_TOKEN_THRESHOLD;
          if (!wasActive && isActive) m.activeHolders++;
          else if (wasActive && !isActive) m.activeHolders--;

          m.flow.push({ slot: ev.slot, isBuy: ev.is_buy, sol });
          touched.add(ev.mint);
        } else if (ev.event === 'CompleteEvent') {
          const m = mints.get(ev.mint);
          if (m) {
            m.complete = true;
            m.holders.clear();
            m.flow.length = 0;
            m.flowHead = 0;
          }
          posMeta.delete(ev.mint);
        }
      }

      // Periodically prune holder ledgers of long-dormant low-reserve curves to keep memory bounded.
      if (slot - lastPruneSlot >= STALE_PRUNE_INTERVAL_SLOTS) {
        lastPruneSlot = slot;
        for (const [mint, m] of mints) {
          if (
            !m.complete &&
            m.holders.size > 0 &&
            slot - m.lastTradeSlot >= STALE_MINT_IDLE_SLOTS &&
            m.recRq < STALE_MINT_MAX_RQ_LAMPORTS &&
            !state.positions.has(mint)
          ) {
            m.holders.clear();
            m.activeHolders = 0;
            m.sumHolderCostSol = 0;
            m.flow.length = 0;
            m.flowHead = 0;
          }
        }
      }

      // 3. Compute live portfolio equity, drawdown, and pending order exposure.
      const pendingBuyMints = new Set<Pubkey>();
      const pendingSellMints = new Set<Pubkey>();
      let pendingCoreCost = 0n;
      let openCoreCount = 0;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') {
          pendingBuyMints.add(p.order.mint);
          if (p.order.client_id.startsWith('c')) {
            pendingCoreCost += BigInt(p.order.quote_lamports);
            if (!state.positions.has(p.order.mint)) openCoreCount++;
          }
        } else {
          pendingSellMints.add(p.order.mint);
        }
      }

      let equity = state.cash;
      let openCoreCost = pendingCoreCost;
      for (const [mint, pos] of state.positions) {
        const pm = posMeta.get(mint);
        if (pm && pm.tier === 'core') {
          openCoreCost += pos.cost_lamports;
          openCoreCount++;
        }
        const m = mints.get(mint);
        if (!m) continue;
        const res = decisionReserves(m);
        const rawQ = (pos.token_amount * res.vq) / (res.vt + pos.token_amount);
        const clampedQ = rawQ > res.rq ? res.rq : rawQ;
        const net =
          clampedQ -
          feeOf(clampedQ, m.lastProtocolBps) -
          feeOf(clampedQ, m.lastCreatorBps) -
          txFee;
        if (net > 0n) equity += net;
      }

      if (equity > peakEquity) peakEquity = equity;
      const curDrawdown =
        peakEquity > 0n ? Number(peakEquity - equity) / Number(peakEquity) : 0;

      const orders: OrderInput[] = [];
      let freeCash = state.freeCashLamports();

      // 4. Exits: hard stop-loss + stepped profit-protecting ratchet; hold near graduation.
      for (const [mint, pos] of state.positions) {
        if (pendingSellMints.has(mint)) continue;
        const m = mints.get(mint);
        if (!m || m.complete) continue;
        const pm = posMeta.get(mint);
        if (!pm || pos.cost_lamports <= 0n) continue;

        const rqSol = Number(m.recRq) / LAMPORTS_PER_SOL_NUM;
        if (rqSol >= SELL_HOLD_FOR_GRAD_RQ_SOL || m.recRt < SELL_HOLD_FOR_GRAD_TOKENS) {
          continue;
        }

        const res = decisionReserves(m);
        const rawQ = (pos.token_amount * res.vq) / (res.vt + pos.token_amount);
        if (rawQ > res.rq) continue;
        const proceeds =
          rawQ - feeOf(rawQ, m.lastProtocolBps) - feeOf(rawQ, m.lastCreatorBps);
        if (proceeds <= 0n) continue;

        const spot = m.recVt > 0n ? Number(m.recVq) / Number(m.recVt) : 0;
        if (spot > pm.peakPrice) pm.peakPrice = spot;
        const retMtm = Number(proceeds) / Number(pos.cost_lamports) - 1;
        const peakRet = pm.entryPrice > 0 ? pm.peakPrice / pm.entryPrice - 1 : 0;

        let shouldSell = false;
        if (pm.tier === 'scout') {
          if (
            slot - pm.openedSlot >= cfg.scoutMaxHoldSlots ||
            retMtm <= -0.15 ||
            retMtm >= 0.20
          ) {
            shouldSell = true;
          }
        } else {
          if (retMtm <= -cfg.hardStopLoss) shouldSell = true;
          if (peakRet >= cfg.ratchet1Activation && retMtm <= cfg.ratchet1Floor) {
            shouldSell = true;
          }
          if (peakRet >= cfg.ratchet2Activation && retMtm <= cfg.ratchet2Floor) {
            shouldSell = true;
          }
        }

        if (shouldSell && freeCash >= txFee) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10_000,
            client_id: `x${state.clientId().slice(1)}`,
          });
          pendingSellMints.add(mint);
          freeCash -= txFee;
          if (orders.length >= maxOrdersPerBatch) return orders;
        }
      }

      // 5. Dynamic drawdown governor & per-position / portfolio exposure budgets.
      const ddScale =
        curDrawdown > 0.11
          ? 0.25
          : curDrawdown > 0.07
            ? 0.50
            : curDrawdown > 0.04
              ? 0.75
              : 1.0;
      const maxPosLamports = BigInt(
        Math.floor(Number(equity) * cfg.positionEquityFrac * ddScale),
      );
      const maxPortLamports = BigInt(
        Math.floor(Number(equity) * cfg.portfolioEquityFrac * ddScale),
      );

      const committedMints = new Set<Pubkey>(state.positions.keys());
      for (const mint of pendingBuyMints) committedMints.add(mint);
      let openSlots = committedMints.size;

      // 6. Scale-in tranches on confirmed core positions while staying near highs with active buying.
      for (const [mint, pos] of state.positions) {
        if (pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
        const pm = posMeta.get(mint);
        if (!pm || pm.tier !== 'core' || pm.tranches >= cfg.maxTranches) continue;
        if (pos.cost_lamports >= maxPosLamports || openCoreCost >= maxPortLamports) continue;
        const m = mints.get(mint);
        if (!m || m.complete || m.lastProtocolBps > cfg.maxProtocolFeeBps) continue;
        if (!touched.has(mint) && slot - pm.lastAddSlot < 2) continue;

        const rqSol = Number(m.recRq) / LAMPORTS_PER_SOL_NUM;
        if (rqSol > cfg.pyramidRqMaxSol || m.recRt < BUY_MIN_REAL_TOKENS) continue;
        const ddFromPeak = m.peakRqSol > 0 ? (m.peakRqSol - rqSol) / m.peakRqSol : 0;
        if (ddFromPeak > 0.06) continue;

        const flow = recentFlow(m, slot, cfg.flowWindowSlots);
        if (flow.buySol <= flow.sellSol) continue;
        if (flow.buySol / (flow.buySol + flow.sellSol) > cfg.maxBuyVolumeShare + 0.06) {
          continue;
        }

        const res = decisionReserves(m);
        if (res.rt < BUY_MIN_REAL_TOKENS) continue;
        const orderCap = (res.rq * safeOrderBps) / BPS;
        const posRoom = maxPosLamports - pos.cost_lamports;
        const portRoom = maxPortLamports - openCoreCost;
        const availCash = freeCash - FEE_BUFFER_LAMPORTS - txFee;

        let spend = orderCap;
        if (posRoom < spend) spend = posRoom;
        if (portRoom < spend) spend = portRoom;
        if (availCash < spend) spend = availCash;
        if (spend < MIN_ORDER_SPEND_LAMPORTS) continue;
        if (orders.length >= maxOrdersPerBatch) break;

        orders.push({
          side: 'buy',
          mint,
          quote_lamports: spend,
          max_slippage_bps: 10_000,
          client_id: `c${state.clientId().slice(1)}`,
        });
        pendingBuyMints.add(mint);
        openCoreCost += spend;
        freeCash -= spend + txFee;
      }

      // 7. New Core Entries: Mature Overhang Absorption + Organic Two-Sided Demand.
      for (const mint of touched) {
        if (openSlots >= maxOpenPositions) break;
        if (openCoreCount >= cfg.maxConcurrentCore || openCoreCost >= maxPortLamports) break;
        if (
          committedMints.has(mint) ||
          pendingSellMints.has(mint) ||
          countedMints.has(mint)
        ) {
          continue;
        }

        const m = mints.get(mint);
        if (!m || m.complete || m.lastProtocolBps > cfg.maxProtocolFeeBps) continue;
        const rqSol = Number(m.recRq) / LAMPORTS_PER_SOL_NUM;
        if (rqSol < cfg.rqMinSol || rqSol > cfg.rqMaxSol || m.recRt < BUY_MIN_REAL_TOKENS) {
          continue;
        }
        if (slot - m.createSlot < cfg.minAgeSlots || m.activeHolders < cfg.minActiveHolders) {
          continue;
        }
        const ddFromPeak = m.peakRqSol > 0 ? (m.peakRqSol - rqSol) / m.peakRqSol : 0;
        if (ddFromPeak > cfg.maxDrawdownFromPeakRq) continue;

        const costToReserve = m.sumHolderCostSol / rqSol;
        if (costToReserve < cfg.minCostToReserveRatio) continue;

        const flow = recentFlow(m, slot, cfg.flowWindowSlots);
        if (flow.buySol <= flow.sellSol || flow.buyCount < cfg.minBuysInWindow) continue;
        const buyShare = flow.buySol / (flow.buySol + flow.sellSol);
        if (buyShare > cfg.maxBuyVolumeShare) continue;
        if (flow.buySol / flow.buyCount > cfg.maxAvgBuySol) continue;

        const res = decisionReserves(m);
        if (res.rt < BUY_MIN_REAL_TOKENS) continue;
        const orderCap = (res.rq * safeOrderBps) / BPS;
        const portRoom = maxPortLamports - openCoreCost;
        const availCash = freeCash - FEE_BUFFER_LAMPORTS - txFee;

        let spend = orderCap;
        if (maxPosLamports < spend) spend = maxPosLamports;
        if (portRoom < spend) spend = portRoom;
        if (availCash < spend) spend = availCash;
        if (spend < MIN_ORDER_SPEND_LAMPORTS) continue;
        if (orders.length >= maxOrdersPerBatch) break;

        orders.push({
          side: 'buy',
          mint,
          quote_lamports: spend,
          max_slippage_bps: 10_000,
          client_id: `c${state.clientId().slice(1)}`,
        });
        committedMints.add(mint);
        pendingBuyMints.add(mint);
        openSlots++;
        openCoreCount++;
        openCoreCost += spend;
        freeCash -= spend + txFee;
      }

      // 8. Guardrail Scout Sleeve: guarantees >= 20 round-trip distinct mints on sparse windows.
      let activeScouts = 0;
      for (const pm of posMeta.values()) {
        if (pm.tier === 'scout') activeScouts++;
      }
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy' && p.order.client_id.startsWith('s')) activeScouts++;
      }

      if (
        countedMints.size + committedMints.size < cfg.targetDistinctMints &&
        activeScouts < 1 &&
        openSlots <= maxOpenPositions - 2
      ) {
        for (const mint of touched) {
          if (
            committedMints.has(mint) ||
            pendingSellMints.has(mint) ||
            countedMints.has(mint) ||
            scoutedMints.has(mint)
          ) {
            continue;
          }
          const m = mints.get(mint);
          if (!m || m.complete || m.lastProtocolBps > cfg.maxProtocolFeeBps) continue;
          const rqSol = Number(m.recRq) / LAMPORTS_PER_SOL_NUM;
          if (rqSol < 1.3 || rqSol > 60 || m.recRt < SCOUT_MIN_REAL_TOKENS) continue;
          if (m.activeHolders < 10 || slot - m.createSlot < 15) continue;

          const flow = recentFlow(m, slot, cfg.flowWindowSlots);
          if (flow.buySol <= flow.sellSol) continue;

          const res = decisionReserves(m);
          const orderCap = (res.rq * safeOrderBps) / BPS;
          if (
            orderCap < cfg.scoutSpendLamports ||
            freeCash - FEE_BUFFER_LAMPORTS - txFee < cfg.scoutSpendLamports
          ) {
            continue;
          }
          if (orders.length >= maxOrdersPerBatch) break;

          scoutedMints.add(mint);
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: cfg.scoutSpendLamports,
            max_slippage_bps: 10_000,
            client_id: `s${state.clientId().slice(1)}`,
          });
          committedMints.add(mint);
          pendingBuyMints.add(mint);
          openSlots++;
          freeCash -= cfg.scoutSpendLamports + txFee;
          break;
        }
      }

      return orders;
    },
  };
}
