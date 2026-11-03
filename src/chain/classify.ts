import { config } from '../config';
import { log } from '../logger';
import { isIsland, isZero, ethNumber } from '../util';
import { priceFromReceipt, type Currency, type PriceInfo, type PriceSource } from './sales';
import { publicClient } from './client';
import type { TransferRow, TxGroup } from './watcher';

const l = log('classify');

export type EventKind = 'claim' | 'sale' | 'sweep' | 'forge';

export interface ChainEvent {
  kind: EventKind;
  key: string;                 // dedup key
  txHash: `0x${string}`;
  blockNumber: bigint;
  at: Date;
  tokenIds: number[];
  /** A forge only: the islands minted. `tokenIds` are then the yachts burned for them. */
  islandIds?: number[];
  from: `0x${string}`;
  to: `0x${string}`;
  /** A sale to several captains in one transaction: every buyer, and every seller. */
  buyers?: `0x${string}`[];
  sellers?: `0x${string}`[];
  priceWei?: bigint;           // total for the event
  pricePerToken?: Map<number, bigint>;
  marketplace?: string;
  currency?: Currency;
  priceSource?: PriceSource;
  priority: number;            // higher wins when the budget is tight
}

/**
 * Turn one transaction into zero or more publishable events.
 *
 * Rules, in the club's own terms:
 *  - a yacht from 0x0           -> a hull is born (claim)
 *  - an island from 0x0          -> a forge: the island and the yachts its captain
 *                                   burned in the same transaction, as ONE event
 *  - a proven payment            -> a sale, or a sweep if the same captain took several
 *  - anything else               -> not our business. No listing spam, no dump watching.
 */
export async function classify(g: TxGroup): Promise<ChainEvent[]> {
  const out: ChainEvent[] = [];

  const mints = g.transfers.filter((t) => isZero(t.from));
  const claims = mints.filter((t) => !isIsland(t.tokenId));
  const islands = mints.filter((t) => isIsland(t.tokenId));
  const burns = g.transfers.filter((t) => isZero(t.to));
  const moves = g.transfers.filter((t) => !isZero(t.from) && !isZero(t.to));

  for (const c of claims) {
    out.push({
      kind: 'claim',
      key: `claim:${g.txHash}:${c.tokenId}`,
      txHash: g.txHash, blockNumber: g.blockNumber, at: g.timestamp,
      tokenIds: [Number(c.tokenId)], from: c.from, to: c.to,
      priority: 80,
    });
  }

  // The island's own mint is what proves a forge, so this no longer waits for
  // the relay to arm it. On 14 Sep 2026 the first forge went out as two posts:
  // the burns as a forge, and the island's mint as a yacht claim.
  if (islands.length > 0 && config.modules.forge !== false) {
    const byCaptain = new Map<string, { to: `0x${string}`; islandIds: number[] }>();
    for (const i of islands) {
      const k = i.to.toLowerCase();
      const e = byCaptain.get(k) ?? { to: i.to, islandIds: [] };
      e.islandIds.push(Number(i.tokenId));
      byCaptain.set(k, e);
    }
    for (const [k, { to, islandIds }] of byCaptain) {
      const burned = burns.filter((b) => b.from.toLowerCase() === k).map((b) => Number(b.tokenId)).sort((a, b) => a - b);
      out.push({
        kind: 'forge',
        key: `forge:${g.txHash}:${to}`,
        txHash: g.txHash, blockNumber: g.blockNumber, at: g.timestamp,
        tokenIds: burned, islandIds: islandIds.sort((a, b) => a - b),
        from: to, to: '0x0000000000000000000000000000000000000000',
        priority: 95,
      });
    }
  } else if (burns.length > 0 && islands.length === 0) {
    l.info(`${g.txHash}: ${burns.length} yacht(s) burned and no island minted - not a forge, nothing to publish`);
  }

  // An island changing hands is not a yacht sale, and the sale post can only
  // describe a yacht. Until the log has an island sale of its own, it is silent.
  const islandMoves = moves.filter((m) => isIsland(m.tokenId));
  if (islandMoves.length) {
    l.info(`${g.txHash}: island ${islandMoves.map((m) => `#${m.tokenId}`).join(', ')} moved - not published as a yacht`);
    moves.splice(0, moves.length, ...moves.filter((m) => !isIsland(m.tokenId)));
  }

  if (moves.length === 0 || (!config.modules.sale && !config.modules.sweep)) return out;

  // Was anything actually paid in this transaction?
  let price;
  try {
    const [receipt, tx] = await Promise.all([
      publicClient.getTransactionReceipt({ hash: g.txHash }),
      publicClient.getTransaction({ hash: g.txHash }),
    ]);
    price = priceFromReceipt(receipt, tx.value, moves.map((m) => m.tokenId));
  } catch (e) {
    l.warn(`receipt unavailable for ${g.txHash}`, e);
    return out;
  }

  if (price.byToken.size === 0) return out; // a transfer, not a sale. Silence.

  // Blur can pay for a set without saying which hull got what. The total is
  // still provable from the receipt, and a sweep post prints only the total -
  // so it may go out, but exclusively when one captain took every paid hull.
  // With two buyers there is no honest way to split it, and the log says nothing.
  if (price.source === 'blur-total') {
    const buyers = new Set(moves.map((m) => m.to.toLowerCase()));
    if (buyers.size !== 1 || moves.length < config.sweepMin || !config.modules.sweep) {
      l.warn(`${g.txHash}: blur total across ${buyers.size} buyer(s) and ${moves.length} hull(s) - not publishable`);
      return out;
    }
    if (ethNumber(price.total) < config.minSaleEth) return out;
    out.push({
      kind: 'sweep',
      key: `sweep:${g.txHash}:${moves[0]!.to}`,
      txHash: g.txHash, blockNumber: g.blockNumber, at: g.timestamp,
      tokenIds: moves.map((m) => Number(m.tokenId)).sort((a, b) => a - b),
      from: moves[0]!.from, to: moves[0]!.to,
      priceWei: price.total,
      marketplace: price.marketplace, priceSource: price.source, currency: price.currency,
      priority: 90,
    });
    return out;
  }

  out.push(...salesFrom(g, moves, price));
  return out;
}

/**
 * Who bought what, and whether each hull earns its own entry.
 *
 * Pure on purpose. Everything above needs a receipt from the chain; this is the
 * part that decides what the timeline actually looks like, so it is testable on
 * its own - `npm run tools:sales-split` covers it.
 *
 * One captain buying several yachts in one transaction is one moment, and gets
 * one sweep post carrying every hull and the total. From 2 to 14 Sep 2026
 * anything under five went out one post per hull; the user folded them into a
 * single post, because three posts about one click cost three times as much and
 * read as three events. A lone hull is still a sale with its own seller and
 * price.
 *
 * Several captains in one transaction are one post too (3 Nov 2026): somebody
 * accepting offers from three bidders in one click went out as three posts, five
 * transactions in the 45 days before it took twelve. One transaction, one post.
 */
export function salesFrom(
  g: Pick<TxGroup, 'txHash' | 'blockNumber' | 'timestamp'>,
  moves: TransferRow[],
  price: PriceInfo,
): ChainEvent[] {
  const out: ChainEvent[] = [];

  const byBuyer = new Map<string, { id: bigint; from: `0x${string}` }[]>();
  for (const m of moves) {
    if (!price.byToken.has(m.tokenId)) continue;
    const e = byBuyer.get(m.to) ?? [];
    e.push({ id: m.tokenId, from: m.from });
    byBuyer.set(m.to, e);
  }

  if (byBuyer.size > 1 && config.modules.sweep) {
    const items = [...byBuyer.entries()]
      .flatMap(([to, bought]) => bought.map((b) => ({ ...b, to })))
      .sort((x, y) => Number(x.id - y.id));
    const perToken = new Map<number, bigint>();
    let total = 0n;
    for (const { id } of items) {
      const paid = price.byToken.get(id)!;
      perToken.set(Number(id), paid);
      total += paid;
    }
    if (ethNumber(total) < config.minSaleEth) return out;
    out.push({
      kind: 'sweep',
      key: `sweep:${g.txHash}`,
      txHash: g.txHash, blockNumber: g.blockNumber, at: g.timestamp,
      tokenIds: items.map((i) => Number(i.id)),
      from: items[0]!.from, to: items[0]!.to as `0x${string}`,
      buyers: [...byBuyer.keys()] as `0x${string}`[],
      sellers: [...new Set(items.map((i) => i.from))],
      priceWei: total, pricePerToken: perToken,
      marketplace: price.marketplace, priceSource: price.source, currency: price.currency,
      priority: 90,
    });
    return out;
  }

  for (const [to, bought] of byBuyer) {
    const items = [...bought].sort((x, y) => Number(x.id - y.id));

    if (items.length < config.sweepMin) {
      if (!config.modules.sale) continue;
      for (const { id, from } of items) {
        const paid = price.byToken.get(id)!;
        if (ethNumber(paid) < config.minSaleEth) continue;
        out.push({
          kind: 'sale',
          // The hull is part of the key: one transaction can now carry several.
          key: `sale:${g.txHash}:${to}:${id}`,
          txHash: g.txHash, blockNumber: g.blockNumber, at: g.timestamp,
          tokenIds: [Number(id)],
          from, to: to as `0x${string}`,
          priceWei: paid,
          marketplace: price.marketplace, priceSource: price.source, currency: price.currency,
          priority: 70,
        });
      }
      continue;
    }

    if (!config.modules.sweep) continue;

    const perToken = new Map<number, bigint>();
    let total = 0n;
    for (const { id } of items) {
      const paid = price.byToken.get(id)!;
      perToken.set(Number(id), paid);
      total += paid;
    }
    if (ethNumber(total) < config.minSaleEth) continue;

    out.push({
      kind: 'sweep',
      key: `sweep:${g.txHash}:${to}`,
      txHash: g.txHash, blockNumber: g.blockNumber, at: g.timestamp,
      tokenIds: items.map((i) => Number(i.id)),
      from: items[0]!.from, to: to as `0x${string}`,
      priceWei: total, pricePerToken: perToken,
      marketplace: price.marketplace, priceSource: price.source, currency: price.currency,
      priority: 90,
    });
  }

  return out;
}
