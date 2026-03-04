/**
 * Core type definitions for the Pandora pAMM
 * (Prediction Automated Market Maker)
 *
 * The pAMM is a constant-product AMM (CPMM) specialized for binary
 * prediction markets. All prices represent probabilities in [0, 1].
 */

/**
 * Pool reserves for a binary outcome market.
 * Invariant: yes × no = k (constant product)
 */
export interface Reserves {
  /** YES outcome token reserves */
  yes: number;
  /** NO outcome token reserves */
  no: number;
}

/**
 * Immutable market parameters set at creation time.
 *
 * The LP (market creator) controls all three levers:
 *   1. feeTier      — moat against toxic order flow
 *   2. maxImbalance — circuit breaker against information shocks
 *   3. hint         — initial price to avoid seeding loss
 */
export interface MarketConfig {
  /**
   * Trading fee as a fraction in [0, 0.05].
   * Applied to input tokens on every trade.
   *
   * Strategic use:
   *   High fee (0.05) on volatile / short-duration markets → wide moat
   *   Low fee (0.001) on slow / long-duration markets → maximize volume
   */
  feeTier: number;

  /**
   * Maximum absolute price change per 1-hour window.
   * Expressed as a probability delta (e.g., 0.10 = ±10% per hour).
   *
   * Preset tiers: 0.05 | 0.10 | 0.20
   * Any trade that would breach this is reverted at the contract level.
   */
  maxPriceImbalancePerHour: number;
}

/**
 * Result of a trade quote.
 * Returned by calcBuyYes, calcSellYes, calcBuyNo, calcSellNo.
 */
export interface TradeQuote {
  /** Output tokens/collateral the trader receives */
  tokensOut: number;

  /** Updated pool reserves after the trade */
  newReserves: Reserves;

  /** YES probability after the trade ∈ [0, 1] */
  newPrice: number;

  /**
   * Maximum input allowed before the circuit breaker triggers.
   *
   * For BUY  trades: max collateral in before price exceeds windowPrice + maxΔ
   * For SELL trades: max tokens in before price falls below windowPrice − maxΔ
   *
   * If trade input > maxAllowedInput, the transaction reverts.
   */
  maxAllowedInput: number;

  /** Fee charged (in input token units) */
  fee: number;
}

/**
 * Result of initial liquidity provisioning via distributionHint.
 */
export interface LiquidityResult {
  /** Pool reserves calibrated to the target price */
  reserves: Reserves;

  /** Constant product invariant: k = yes × no */
  k: number;

  /** Initial YES probability set by the hint ∈ (0, 1) */
  initialPrice: number;
}

/**
 * Greeks and value metrics for an LP position.
 *
 * Derived from the LP value function:
 *   V(p) = 2 · √(k · p · (1 − p))
 */
export interface LPPosition {
  /**
   * Total collateral value of the LP position.
   *   V = 2 · √(k · p · (1 − p))
   *
   * Maximized at p = 0.5 (max uncertainty), → 0 as p → 0 or 1.
   * This reflects the "permanent loss" problem: at resolution the
   * losing side's reserves become worthless.
   */
  value: number;

  /**
   * Delta: rate of change of LP value with respect to YES price.
   *   Δ = √k · (1 − 2p) / √(p · (1 − p))
   *
   * Δ > 0  → LP is effectively long YES (position gains if YES pumps)
   * Δ < 0  → LP is effectively short YES (position gains if NO pumps)
   * Δ = 0  → delta-neutral (only at p = 0.5)
   *
   * Hedge: take −Δ position on CLOB to neutralize directional exposure.
   */
  delta: number;

  /**
   * Gamma: convexity of LP value.
   *   Γ = −√k / (2 · (p · (1 − p))^(3/2))
   *
   * Always negative — LPs are short gamma (like selling options).
   * This is the source of LVR: arbitrageurs pick off the LP whenever
   * the true probability moves, generating gamma losses.
   */
  gamma: number;

  /** Current YES probability */
  price: number;
}

/**
 * Recommended hedge position on a CLOB (Polymarket, Kalshi, etc.)
 * to achieve delta-neutrality.
 */
export interface HedgeRecommendation {
  /**
   * Size of CLOB position in YES tokens.
   * Positive = long YES on CLOB.
   * Negative = short YES on CLOB (buy NO).
   */
  clobSize: number;

  /** Direction of CLOB trade to achieve delta-neutrality */
  direction: 'long' | 'short' | 'neutral';

  /**
   * Expected instantaneous fee revenue rate.
   * Denominated in collateral per unit of σ² (price variance).
   * Net P&L ≈ feeEarningRate · σ² − |LVR rate|
   */
  feeEarningRate: number;
}

/**
 * LP profitability estimate over a time horizon.
 */
export interface PnLEstimate {
  /**
   * Gross fee revenue expected over the horizon.
   * Depends on trading volume, which is proportional to σ².
   */
  grossFees: number;

  /**
   * LVR (Loss-Versus-Rebalancing) cost over the horizon.
   * With circuit breaker: LVR ≈ σ_eff² · V / 8 · T
   * where σ_eff is capped at maxPriceImbalancePerHour.
   */
  lvrCost: number;

  /** Net expected P&L = grossFees − lvrCost */
  netPnL: number;

  /** Whether the position is expected to be profitable */
  isProfitable: boolean;
}
