import {runBars, type BuyInput} from './vendor/makefun-bars.ts';

const lookback = 12;
const hold = 30;
const history: Map<string,bigint>[] = [];
let opened = -1;
let entryEquity = 0n;
let probe = false;
let peakEquity = 0n;
let halted = false;

await runBars({
  onBatch(s, batch) {
    const prices = new Map(batch.bars.map(b => [b.symbol, BigInt(b.c)]));
    history.push(prices);
    if (history.length > lookback + 1) history.shift();
    if (s.warmingUp) return [];
    const age = s.seq - s.warmupBars;

    // Latch the circuit breaker so a fresh signal cannot undo the exit.
    if (s.equity > peakEquity) peakEquity = s.equity;
    if (s.equity * 100n <= peakEquity * 88n) halted = true;

    if (s.positions.size) {
      const stop = s.equity * 100n <= entryEquity * 95n;
      const expired = age - opened >= (probe ? 2 : hold);
      const recovered = s.equity * 100n >= entryEquity * 108n;
      if (!recovered && !halted && !expired && !stop) return [];
      return [...s.positions].map(([symbol,h]) => ({
        side:'sell' as const, symbol, qty:h.qty, max_slippage_bps:500
      }));
    }

    if (halted) return [];
    const ranked = [...prices].map(([symbol, price]) => {
      let peak = price;
      for (const row of history) {
        const close = row.get(symbol) ?? price;
        if (close > peak) peak = close;
      }
      return {symbol, drop: Number(10000n - price * 10000n / peak)};
    }).sort((a,b) => b.drop - a.drop);

    if (ranked.length < 4) return [];
    const signal = ranked[Math.floor(ranked.length / 2)].drop >= 1000;
    // Wait for the median hourly loss to shrink below 1%.
    const prev = history.at(-2);
    const moves = [...prices].flatMap(([x, p]) => {
      const before = prev?.get(x);
      return before ? [Number(p * 10000n / before) - 10000] : [];
    }).sort((a,b) => a - b);
    // Confirm recovery only when every market has two consecutive closes.
    const complete = s.hello.symbols.every(({symbol}) =>
      prices.has(symbol) && prev?.has(symbol));
    const stable = complete && moves[Math.floor(moves.length / 2)] > -100;
    if (!(signal && stable) && age !== 0) return [];

    // A small opening basket also trades in quiet markets.
    opened = age;
    entryEquity = s.equity;
    probe = age === 0;
    const size = probe ? s.equity / 1000n : s.equity / 4n;
    let cash = s.cash;
    const orders: BuyInput[] = [];
    // Reserve cash as each order is added. Skip expensive routes.
    for (const {symbol} of ranked) {
      if (orders.length === 4) break;
      if ((s.impactBps(symbol, size) ?? 10000n) > 25n) continue;
      const room = s.weightRoom(symbol);
      const amount = [cash, room, size].reduce((a,b) => a < b ? a : b);
      if (amount < BigInt(s.hello.fees.min_notional_quote_units)) continue;
      orders.push({side:'buy', symbol, notional_quote_units:amount, max_slippage_bps:100});
      cash -= amount;
    }
    return orders;
  }
});
