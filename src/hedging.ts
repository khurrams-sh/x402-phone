/**
 * Pandora pAMM — Delta-Neutral Hedging Framework
 *
 * This module implements the capital-efficient hedging strategy described
 * in the pAMM article. It provides:
 *
 *   1. LP position Greeks (Value, Delta, Gamma)
 *   2. CLOB hedge sizing and rebalancing logic
 *   3. LVR (Loss-Versus-Rebalancing) estimation with circuit breaker reduction
 *   4. Net P&L projection: fee income − LVR cost
 *
 * ─── LP VALUE FUNCTION ───────────────────────────────────────────────────────
 *
 *   V(p) = 2 · √(k · p · (1 − p))
 *
 *   This is derived from the CPMM reserve equations:
 *     r_yes(p) = √k · √((1−p)/p)   [YES reserves at price p]
 *     r_no(p)  = √k · √(p/(1−p))   [NO reserves at price p]
 *
 *   LP value = r_yes · p + r_no · (1−p)
 *            = √k · √((1−p)/p) · p + √k · √(p/(1−p)) · (1−p)
 *            = √k · (√(p(1−p)) + √(p(1−p)))
 *            = 2 · √(k · p · (1 − p))
 *
 * ─── DELTA ───────────────────────────────────────────────────────────────────
 *
 *   Δ(p) = dV/dp = 2 · √k · d/dp [√(p·(1−p))]
 *         = 2 · √k · (1 − 2p) / (2√(p·(1−p)))
 *         = √k · (1 − 2p) / √(p·(1−p))
 *
 *   Properties:
 *     Δ(0.5) = 0   — delta-neutral at center (symmetric pool)
 *     Δ(p>0.5) < 0 — LP is short YES above 50% (long NO)
 *     Δ(p<0.5) > 0 — LP is long YES below 50%
 *
 *   To hedge: short Δ YES on CLOB (or buy -Δ NO) to stay delta-neutral.
 *
 * ─── GAMMA ───────────────────────────────────────────────────────────────────
 *
 *   Γ(p) = d²V/dp² = √k · d/dp [(1−2p)/√(p(1−p))]
 *
 *   Using quotient rule with u = (1−2p), v = √(p(1−p)):
 *     du/dp = −2
 *     dv/dp = (1−2p) / (2√(p(1−p)))
 *
 *   Γ = √k · (−2·√(p(1−p)) − (1−2p)²/(2√(p(1−p)))) / (p(1−p))
 *     = √k · (−2·p(1−p)·2 − (1−2p)²) / (2·(p(1−p))^(3/2))
 *     = √k · (−4p(1−p) − (1 − 4p + 4p²)) / (2·(p(1−p))^(3/2))
 *     = √k · (−4p + 4p² − 1 + 4p − 4p²) / (2·(p(1−p))^(3/2))
 *     = √k · (−1) / (2·(p(1−p))^(3/2))
 *     = −√k / (2·(p(1−p))^(3/2))
 *
 *   Always negative — LPs are always short gamma.
 *   Gamma loss is the source of impermanent/permanent loss.
 *
 * ─── LVR (Loss-Versus-Rebalancing) ──────────────────────────────────────────
 *
 *   LVR measures the rate at which arbitrageurs extract value from LPs.
 *   For a CPMM, the instantaneous LVR rate is:
 *
 *     LVR_rate = −(1/2) · Γ · σ²
 *              = (√k · σ²) / (4 · (p(1−p))^(3/2))
 *
 *   Where σ² is the instantaneous variance of the true probability process.
 *
 *   Over time horizon T with constant σ:
 *     Total LVR = LVR_rate · T
 *
 *   With circuit breaker (maxPriceImbalancePerHour = Δ_max):
 *     σ_eff ≤ Δ_max per hour
 *     Effective LVR is bounded: Total LVR ≤ LVR_rate(σ = Δ_max) · T
 *
 * ─── FEE INCOME ──────────────────────────────────────────────────────────────
 *
 *   Fees are earned proportionally to trading volume.
 *   Volume is approximately proportional to σ (more vol → more arb trades).
 *
 *   Rough model: feeIncome ≈ f · V · σ · (2/π)^(1/2) · T
 *   (assuming a Gaussian price process and continuous rebalancing)
 *
 *   Net P&L = feeIncome − LVR
 *
 *   Breakeven: f · C · σ · √(2/π) = (√k · σ²) / (4 · (p(1−p))^(3/2))
 *   → profitable when: f > σ · √π/2 · √k / (4 · C · (p(1−p))^(3/2))
 */

import { Reserves, LPPosition, HedgeRecommendation, PnLEstimate } from './types';
import { computeInvariant, getPrice } from './pAMM';

const EPSILON = 1e-10;

// ─── GREEKS ──────────────────────────────────────────────────────────────────

/**
 * Computes all LP position metrics at the current price.
 *
 * @param reserves  Current pool reserves
 */
export function getLPPosition(reserves: Reserves): LPPosition {
  const k = computeInvariant(reserves);
  const p = getPrice(reserves);

  if (p < EPSILON || p > 1 - EPSILON) {
    throw new Error('Price too close to 0 or 1 — market near resolution');
  }

  const sqrtK = Math.sqrt(k);
  const pq = p * (1 - p);      // p · (1 − p)
  const sqrtPQ = Math.sqrt(pq);

  // V = 2 · √(k · p · (1 − p))
  const value = 2 * sqrtK * sqrtPQ;

  // Δ = √k · (1 − 2p) / √(p · (1 − p))
  const delta = sqrtK * (1 - 2 * p) / sqrtPQ;

  // Γ = −√k / (2 · (p · (1 − p))^(3/2))
  const gamma = -sqrtK / (2 * Math.pow(pq, 1.5));

  return { value, delta, gamma, price: p };
}

// ─── HEDGE SIZING ────────────────────────────────────────────────────────────

/**
 * Computes the CLOB position needed to achieve delta-neutrality.
 *
 * To hedge: take a CLOB position of size −Δ in YES tokens.
 *   Δ > 0 (long YES) → short YES on CLOB (or buy NO)
 *   Δ < 0 (short YES) → long YES on CLOB
 *   Δ = 0 → already neutral, no hedge needed
 *
 * @param reserves      Current pool reserves
 * @param feeTier       LP's fee tier (used to estimate fee earnings)
 */
export function getHedgeRecommendation(
  reserves: Reserves,
  feeTier: number,
): HedgeRecommendation {
  const position = getLPPosition(reserves);
  const { delta, value } = position;

  // CLOB position = −Δ (opposite of LP delta to neutralize)
  const clobSize = -delta;

  let direction: 'long' | 'short' | 'neutral';
  if (Math.abs(clobSize) < EPSILON) {
    direction = 'neutral';
  } else if (clobSize > 0) {
    direction = 'long';   // long YES on CLOB (LP is short YES)
  } else {
    direction = 'short';  // short YES on CLOB (LP is long YES)
  }

  // Fee earning rate: fees collected per unit of σ² (variance)
  // From the LVR framework: to be profitable, fee rate f must overcome LVR.
  // feeEarningRate ≈ f · V (simplified: proportional to position value and fee)
  const feeEarningRate = feeTier * value;

  return { clobSize, direction, feeEarningRate };
}

/**
 * Computes the delta drift since last rebalance.
 * Returns the additional CLOB trade needed to restore delta-neutrality.
 *
 * @param reservesBefore  Pool state when last hedged
 * @param reservesNow     Current pool state
 * @param currentClobPos  Current CLOB position in YES tokens
 */
export function calcRebalanceTrade(
  reservesBefore: Reserves,
  reservesNow: Reserves,
  currentClobPos: number,
): { tradeSize: number; direction: 'long' | 'short' | 'none' } {
  const posBefore = getLPPosition(reservesBefore);
  const posNow = getLPPosition(reservesNow);

  const targetClobPos = -posNow.delta;
  const tradeSize = targetClobPos - currentClobPos;

  if (Math.abs(tradeSize) < EPSILON) {
    return { tradeSize: 0, direction: 'none' };
  }

  const deltaShift = posNow.delta - posBefore.delta;
  void deltaShift; // available for logging

  return {
    tradeSize: Math.abs(tradeSize),
    direction: tradeSize > 0 ? 'long' : 'short',
  };
}

// ─── LVR ESTIMATION ──────────────────────────────────────────────────────────

/**
 * Instantaneous LVR rate (per unit time).
 *
 *   LVR_rate = −(1/2) · Γ · σ²
 *            = (√k · σ²) / (4 · (p(1−p))^(3/2))
 *
 * @param reserves  Current pool reserves
 * @param sigma     Price volatility (std dev per unit time)
 */
export function calcLVRRate(reserves: Reserves, sigma: number): number {
  const k = computeInvariant(reserves);
  const p = getPrice(reserves);
  const pq = p * (1 - p);

  // LVR_rate = √k · σ² / (4 · (pq)^(3/2))
  return Math.sqrt(k) * sigma * sigma / (4 * Math.pow(pq, 1.5));
}

/**
 * Total LVR over a time horizon, with circuit breaker reduction.
 *
 * Without circuit breaker: LVR = LVR_rate(σ) · T
 * With circuit breaker:    effective σ_eff = min(σ, maxPriceImbalancePerHour)
 *                          (circuit breaker prevents super-σ price movements)
 *
 * @param reserves                  Current pool reserves
 * @param sigma                     True price volatility (per hour)
 * @param maxPriceImbalancePerHour  Circuit breaker limit
 * @param hours                     Time horizon in hours
 */
export function calcTotalLVR(
  reserves: Reserves,
  sigma: number,
  maxPriceImbalancePerHour: number,
  hours: number,
): number {
  // Circuit breaker caps the effective volatility experienced by the pool
  const sigmaEff = Math.min(sigma, maxPriceImbalancePerHour);
  return calcLVRRate(reserves, sigmaEff) * hours;
}

// ─── P&L PROJECTION ──────────────────────────────────────────────────────────

/**
 * Estimates LP net P&L over a time horizon.
 *
 * Model:
 *   Fee income ≈ f · V · σ · √(2/π) · T
 *     (volume ∝ σ under a Gaussian price process)
 *
 *   LVR cost ≈ (√k · σ_eff²) / (4 · (pq)^(3/2)) · T
 *
 *   Net P&L = fee income − LVR cost
 *
 * The breakeven fee tier for given σ and pool state:
 *   f_break = LVR_rate / (V · σ · √(2/π))
 *
 * @param reserves                  Current pool reserves
 * @param feeTier                   LP fee [0, 0.05]
 * @param sigma                     True price volatility per hour
 * @param maxPriceImbalancePerHour  Circuit breaker limit
 * @param hours                     Time horizon in hours
 */
export function estimatePnL(
  reserves: Reserves,
  feeTier: number,
  sigma: number,
  maxPriceImbalancePerHour: number,
  hours: number,
): PnLEstimate {
  const position = getLPPosition(reserves);
  const sigmaEff = Math.min(sigma, maxPriceImbalancePerHour);

  // Fee income: LP earns feeTier fraction of every trade's notional
  // Volume model: dV_trade ≈ V · σ · dt (proportional to LP value and volatility)
  const grossFees = feeTier * position.value * sigma * Math.sqrt(2 / Math.PI) * hours;

  // LVR cost using circuit-breaker-capped volatility
  const lvrCost = calcTotalLVR(reserves, sigmaEff, maxPriceImbalancePerHour, hours);

  const netPnL = grossFees - lvrCost;

  return {
    grossFees,
    lvrCost,
    netPnL,
    isProfitable: netPnL > 0,
  };
}

/**
 * Computes the minimum fee tier required to break even given market conditions.
 *
 *   f_break = LVR_rate(σ_eff) / (V · σ · √(2/π))
 *
 * If your feeTier > breakEvenFee, you expect positive P&L (before rebalance costs).
 *
 * @param reserves                  Current pool reserves
 * @param sigma                     True price volatility per hour
 * @param maxPriceImbalancePerHour  Circuit breaker limit
 */
export function breakEvenFee(
  reserves: Reserves,
  sigma: number,
  maxPriceImbalancePerHour: number,
): number {
  const position = getLPPosition(reserves);
  const sigmaEff = Math.min(sigma, maxPriceImbalancePerHour);
  const lvrRate = calcLVRRate(reserves, sigmaEff);

  const volumeRate = position.value * sigma * Math.sqrt(2 / Math.PI);
  if (volumeRate < EPSILON) return 0;

  return lvrRate / volumeRate;
}
