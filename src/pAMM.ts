/**
 * Pandora pAMM — Core Math Primitives
 *
 * Implements the constant-product market maker (CPMM) specialized for
 * binary prediction markets. Four mechanisms from the pAMM design:
 *
 *   1. LP-Directed Pricing    — distributionHint seeds a custom initial price
 *   2. Fee Tier System        — configurable fee [0%, 5%] per market
 *   3. Circuit Breaker        — maxPriceImbalancePerHour limits price velocity
 *   4. Capital-Efficient Hedge — exposes delta for CLOB hedging (see hedging.ts)
 *
 * ─── CORE INVARIANT ──────────────────────────────────────────────────────────
 *
 *   r_yes × r_no = k        (constant product)
 *
 *   Price of YES:  p = r_no  / (r_yes + r_no)   ∈ (0, 1)
 *   Price of NO:   q = r_yes / (r_yes + r_no)   q = 1 − p
 *
 * ─── BUY YES (collateral → YES tokens) ───────────────────────────────────────
 *
 *   1. Collateral c mints c YES + c NO (conditional token split)
 *   2. The c NO are sold into the pool (fee applied):
 *        c_eff   = c · (1 − f)
 *        r_no'   = r_no + c_eff
 *        r_yes'  = k / r_no'
 *        Δyes    = r_yes − r_yes'         [YES released by pool]
 *   3. User receives: c + Δyes
 *
 *   Closed form: yesOut = c + r_yes − k / (r_no + c·(1−f))
 *
 * ─── SELL YES (YES tokens → collateral) ─────────────────────────────────────
 *
 *   User holds y YES, wants collateral back.
 *   Mechanism: sell (y − c_out) YES to pool → receive c_out NO → burn pair.
 *
 *   Self-referential equation:
 *     c_out = r_no − k / (r_yes + (y − c_out)·(1−f))
 *
 *   Rearranges to quadratic in c_out (let a = 1 − f):
 *     a·c² − (a·(r_no + y) + r_yes)·c + a·r_no·y = 0
 *
 *   Divide by a:
 *     c² − B·c + r_no·y = 0    where B = (r_no + y) + r_yes/a
 *
 *   Physical root (smaller, 0 < c < y):
 *     collOut = (B − √(B² − 4·r_no·y)) / 2
 *
 * ─── BUY NO / SELL NO ────────────────────────────────────────────────────────
 *
 *   Symmetric to BUY YES / SELL YES with r_yes ↔ r_no.
 *
 * ─── CIRCUIT BREAKER ─────────────────────────────────────────────────────────
 *
 *   Given a 1-hour price window [p_window], the circuit breaker limits the
 *   total price movement within that window to maxPriceImbalancePerHour (Δ_max).
 *
 *   For a BUY (price rises): target max price p_max = p_window + Δ_max
 *
 *     After buying, new price: p' = r_no' / (r_yes' + r_no')
 *
 *     Since r_no' = x and r_yes' = k/x:
 *       p' = x / (k/x + x) = x² / (k + x²)
 *
 *     Solve for target NO reserve x at p_max:
 *       p_max · (k + x²) = x²  →  x = √(p_max · k / (1 − p_max))
 *
 *     Max collateral: c_max = (x − r_no) / (1 − f)
 *
 *   For a SELL (price falls): target min price p_min = p_window − Δ_max
 *
 *     Selling YES increases r_yes and decreases r_no.
 *     Target YES reserve at p_min:
 *       y_max_eff = √((1−p_min) · k / p_min) − r_yes
 *       y_max = y_max_eff / (1 − f)
 */

import {
  Reserves,
  MarketConfig,
  TradeQuote,
  LiquidityResult,
} from './types';

const EPSILON = 1e-10;

// ─── INVARIANT & PRICE ────────────────────────────────────────────────────────

/**
 * Computes the constant-product invariant k = r_yes × r_no.
 */
export function computeInvariant(reserves: Reserves): number {
  return reserves.yes * reserves.no;
}

/**
 * Returns the current YES probability from pool reserves.
 *
 *   p_yes = r_no / (r_yes + r_no)
 *
 * Note: price is implicitly "inverted" from spot AMMs — higher NO reserves
 * mean YES is more likely (priced higher). This ensures p_yes + p_no = 1.
 */
export function getPrice(reserves: Reserves): number {
  const total = reserves.yes + reserves.no;
  if (total < EPSILON) throw new Error('Empty reserves');
  return reserves.no / total;
}

// ─── LP-DIRECTED PRICING ─────────────────────────────────────────────────────

/**
 * Initializes pool reserves using an LP-directed distribution hint.
 *
 * This is the pAMM's solution to the "first LP loss" problem. Instead of
 * being forced to seed at 50/50, the LP sets their own initial price.
 *
 * Math:
 *   p_yes = h_yes / 100
 *   r_no  = L · (h_yes / 100)   →  p_yes = r_no/(r_yes+r_no) = h_yes/100 ✓
 *   r_yes = L · (h_no  / 100)
 *
 * Strategic use:
 *   - LP seeds at their own model price, avoiding immediate arbitrage loss.
 *   - Simultaneously hedges on a CLOB: sell YES at p_yes, delta-neutral from t=0.
 *
 * @param collateral  Total collateral deposited by the LP.
 * @param hint        [h_yes, h_no] — must sum to 100. Default [50, 50].
 */
export function initializeLiquidity(
  collateral: number,
  hint: [number, number] = [50, 50],
): LiquidityResult {
  const [hYes, hNo] = hint;

  if (Math.abs(hYes + hNo - 100) > EPSILON) {
    throw new Error(`distributionHint must sum to 100, got ${hYes + hNo}`);
  }
  if (hYes <= 0 || hNo <= 0) {
    throw new Error('distributionHint components must be strictly positive');
  }
  if (collateral <= 0) {
    throw new Error('Collateral must be positive');
  }

  const reserves: Reserves = {
    yes: collateral * (hNo / 100),   // = collateral · (1 − p_yes)
    no:  collateral * (hYes / 100),  // = collateral · p_yes
  };

  return {
    reserves,
    k: computeInvariant(reserves),
    initialPrice: getPrice(reserves),
  };
}

// ─── CIRCUIT BREAKER ─────────────────────────────────────────────────────────

/**
 * Computes the maximum trade input before the circuit breaker triggers.
 *
 * For BUY YES:
 *   x_target = √(p_max · k / (1 − p_max))   where p_max = p_window + Δ_max
 *   c_max = (x_target − r_no) / (1 − f)
 *
 * For SELL YES:
 *   x_target = √((1 − p_min) · k / p_min)   where p_min = p_window − Δ_max
 *   y_max = (x_target − r_yes) / (1 − f)
 *
 * For BUY/SELL NO: symmetric with r_yes ↔ r_no and p ↔ (1−p).
 *
 * @param reserves      Current pool state
 * @param config        Market config (feeTier, maxPriceImbalancePerHour)
 * @param windowPrice   YES probability at the start of the current hour window
 * @param isBuy         true = buying (price rises), false = selling (price falls)
 * @param isYes         true = YES side trade, false = NO side trade
 */
export function calcMaxAllowedInput(
  reserves: Reserves,
  config: MarketConfig,
  windowPrice: number,
  isBuy: boolean,
  isYes: boolean = true,
): number {
  const k = computeInvariant(reserves);
  const f = config.feeTier;
  const maxDelta = config.maxPriceImbalancePerHour;

  if (isYes) {
    if (isBuy) {
      // Buying YES → price rises toward p_max
      const pMax = Math.min(windowPrice + maxDelta, 1 - EPSILON);
      const xTarget = Math.sqrt((pMax * k) / (1 - pMax)); // target r_no
      const net = xTarget - reserves.no;
      return net > 0 ? net / (1 - f) : 0;
    } else {
      // Selling YES → price falls toward p_min
      const pMin = Math.max(windowPrice - maxDelta, EPSILON);
      const xTarget = Math.sqrt(((1 - pMin) * k) / pMin); // target r_yes
      const net = xTarget - reserves.yes;
      return net > 0 ? net / (1 - f) : 0;
    }
  } else {
    // NO side: symmetric — swap YES↔NO and p↔(1−p)
    const pNo = 1 - windowPrice;
    if (isBuy) {
      // Buying NO → NO price rises = YES price falls → p_no_max = pNo + maxDelta
      const pMax = Math.min(pNo + maxDelta, 1 - EPSILON);
      const xTarget = Math.sqrt((pMax * k) / (1 - pMax)); // target r_yes (NO pool's "no")
      const net = xTarget - reserves.yes;
      return net > 0 ? net / (1 - f) : 0;
    } else {
      // Selling NO → NO price falls = YES price rises → p_no_min
      const pMin = Math.max(pNo - maxDelta, EPSILON);
      const xTarget = Math.sqrt(((1 - pMin) * k) / pMin); // target r_no
      const net = xTarget - reserves.no;
      return net > 0 ? net / (1 - f) : 0;
    }
  }
}

// ─── TRADE PRIMITIVES ─────────────────────────────────────────────────────────

/**
 * Quote for buying YES tokens with collateral.
 *
 *   yesOut = c + r_yes − k / (r_no + c·(1−f))
 *
 * @param reserves      Current pool state
 * @param collateralIn  Collateral to spend
 * @param config        Market config
 * @param windowPrice   YES price at start of current hour (for circuit breaker)
 */
export function calcBuyYes(
  reserves: Reserves,
  collateralIn: number,
  config: MarketConfig,
  windowPrice: number,
): TradeQuote {
  if (collateralIn <= 0) throw new Error('collateralIn must be positive');

  const k = computeInvariant(reserves);
  const f = config.feeTier;

  const maxAllowedInput = calcMaxAllowedInput(reserves, config, windowPrice, true, true);

  // If input exceeds circuit breaker, cap it (contract would revert; we quote the limit)
  const c = Math.min(collateralIn, maxAllowedInput);

  const fee = c * f;
  const cEff = c * (1 - f);

  const rNoNew = reserves.no + cEff;
  const rYesNew = k / rNoNew;
  const yesFromPool = reserves.yes - rYesNew;
  const yesOut = c + yesFromPool; // minted YES + YES from pool

  const newReserves: Reserves = { yes: rYesNew, no: rNoNew };

  return {
    tokensOut: yesOut,
    newReserves,
    newPrice: getPrice(newReserves),
    maxAllowedInput,
    fee,
  };
}

/**
 * Quote for selling YES tokens for collateral.
 *
 * The user sells y YES → collateral via this mechanism:
 *   - Sell (y − c_out) YES into pool → receive c_out NO from pool
 *   - Burn (c_out YES + c_out NO) → c_out collateral
 *
 * Self-referential equation solved as a quadratic (let a = 1 − f):
 *   c² − B·c + r_no·y = 0    where B = (r_no + y) + r_yes/a
 *   collOut = (B − √(B² − 4·r_no·y)) / 2
 *
 * @param reserves      Current pool state
 * @param yesIn         YES tokens to sell
 * @param config        Market config
 * @param windowPrice   YES price at start of current hour (for circuit breaker)
 */
export function calcSellYes(
  reserves: Reserves,
  yesIn: number,
  config: MarketConfig,
  windowPrice: number,
): TradeQuote {
  if (yesIn <= 0) throw new Error('yesIn must be positive');

  const f = config.feeTier;
  const a = 1 - f;

  const maxAllowedInput = calcMaxAllowedInput(reserves, config, windowPrice, false, true);
  const y = Math.min(yesIn, maxAllowedInput);

  // Quadratic: c² − B·c + r_no·y = 0
  const B = (reserves.no + y) + reserves.yes / a;
  const discriminant = B * B - 4 * reserves.no * y;

  if (discriminant < 0) throw new Error('Discriminant negative — check inputs');

  const collOut = (B - Math.sqrt(discriminant)) / 2;

  // Reconstruct updated reserves:
  //   y_sell = y - collOut  (YES tokens sold to pool)
  //   y_sell_eff = y_sell * (1 - f)
  const ySell = y - collOut;
  const ySellEff = ySell * a;
  const rYesNew = reserves.yes + ySellEff;
  const rNoNew = reserves.no - collOut; // = k / rYesNew

  const fee = ySell * f;
  const newReserves: Reserves = { yes: rYesNew, no: rNoNew };

  return {
    tokensOut: collOut,
    newReserves,
    newPrice: getPrice(newReserves),
    maxAllowedInput,
    fee,
  };
}

/**
 * Quote for buying NO tokens with collateral.
 *
 * Symmetric to calcBuyYes with r_yes ↔ r_no:
 *   noOut = c + r_no − k / (r_yes + c·(1−f))
 */
export function calcBuyNo(
  reserves: Reserves,
  collateralIn: number,
  config: MarketConfig,
  windowPrice: number,
): TradeQuote {
  if (collateralIn <= 0) throw new Error('collateralIn must be positive');

  const k = computeInvariant(reserves);
  const f = config.feeTier;

  const maxAllowedInput = calcMaxAllowedInput(reserves, config, windowPrice, true, false);
  const c = Math.min(collateralIn, maxAllowedInput);

  const fee = c * f;
  const cEff = c * (1 - f);

  const rYesNew = reserves.yes + cEff;
  const rNoNew = k / rYesNew;
  const noFromPool = reserves.no - rNoNew;
  const noOut = c + noFromPool;

  const newReserves: Reserves = { yes: rYesNew, no: rNoNew };

  return {
    tokensOut: noOut,
    newReserves,
    newPrice: getPrice(newReserves),
    maxAllowedInput,
    fee,
  };
}

/**
 * Quote for selling NO tokens for collateral.
 *
 * Symmetric to calcSellYes with r_yes ↔ r_no:
 *   c² − B·c + r_yes·y = 0    where B = (r_yes + y) + r_no/a
 *   collOut = (B − √(B² − 4·r_yes·y)) / 2
 */
export function calcSellNo(
  reserves: Reserves,
  noIn: number,
  config: MarketConfig,
  windowPrice: number,
): TradeQuote {
  if (noIn <= 0) throw new Error('noIn must be positive');

  const f = config.feeTier;
  const a = 1 - f;

  const maxAllowedInput = calcMaxAllowedInput(reserves, config, windowPrice, false, false);
  const y = Math.min(noIn, maxAllowedInput);

  const B = (reserves.yes + y) + reserves.no / a;
  const discriminant = B * B - 4 * reserves.yes * y;

  if (discriminant < 0) throw new Error('Discriminant negative — check inputs');

  const collOut = (B - Math.sqrt(discriminant)) / 2;

  const noSell = y - collOut;
  const noSellEff = noSell * a;
  const rNoNew = reserves.no + noSellEff;
  const rYesNew = reserves.yes - collOut;

  const fee = noSell * f;
  const newReserves: Reserves = { yes: rYesNew, no: rNoNew };

  return {
    tokensOut: collOut,
    newReserves,
    newPrice: getPrice(newReserves),
    maxAllowedInput,
    fee,
  };
}

// ─── PRICE IMPACT HELPERS ────────────────────────────────────────────────────

/**
 * Computes the price impact of a trade as an absolute probability change.
 *   priceImpact = |p_new − p_old|
 */
export function priceImpact(
  oldReserves: Reserves,
  newReserves: Reserves,
): number {
  return Math.abs(getPrice(newReserves) - getPrice(oldReserves));
}

/**
 * Computes the effective price (collateral per token) for a buy.
 * Useful for slippage estimation.
 *   effectivePrice = collateralIn / tokensOut
 */
export function effectiveBuyPrice(collateralIn: number, tokensOut: number): number {
  if (tokensOut <= 0) throw new Error('No tokens out');
  return collateralIn / tokensOut;
}
