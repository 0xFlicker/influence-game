import { ComponentError } from "./geometry";
export interface CoinBalance { playerId: string; coins: number }
export interface CoinLedger { balances: CoinBalance[]; bankCoins: number; totalCoins: number }
export function assertCoinLedger(ledger: CoinLedger): void {
  if (new Set(ledger.balances.map(balance => balance.playerId)).size !== ledger.balances.length
    || ledger.balances.some(balance => !balance.playerId || !Number.isSafeInteger(balance.coins) || balance.coins < 0)
    || !Number.isSafeInteger(ledger.bankCoins) || ledger.bankCoins < 0
    || !Number.isSafeInteger(ledger.totalCoins) || ledger.totalCoins < 0
    || ledger.balances.reduce((sum, balance) => sum + balance.coins, ledger.bankCoins) !== ledger.totalCoins) {
    throw new ComponentError("invalid_ledger", "Coin balances and House bank must be nonnegative and conserve the initial supply");
  }
}
/** Pure payment; its caller commits the returned ledger with the associated knowledge grant. */
export function payHouse(ledger: CoinLedger, playerId: string, amount: number): CoinLedger {
  assertCoinLedger(ledger);
  const balance = ledger.balances.find(item => item.playerId === playerId);
  if (!balance || !Number.isSafeInteger(amount) || amount <= 0) throw new ComponentError("invalid_payment", "Payment needs an enrolled payer and a positive integer amount");
  if (balance.coins < amount) throw new ComponentError("insufficient_coins", "Your balance is " + balance.coins + "; the purchase costs " + amount);
  const next = structuredClone(ledger);
  next.balances.find(item => item.playerId === playerId)!.coins -= amount;
  next.bankCoins += amount;
  assertCoinLedger(next);
  return next;
}
