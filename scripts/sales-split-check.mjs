/**
 * What the timeline looks like when several hulls move in one transaction.
 *
 * Checked rather than assumed: a lone hull is its own sale entry with its own
 * seller and price; two or more to one captain in one transaction are one sweep
 * post carrying the lot (since 14 Sep 2026 - before, anything under five went
 * out one post per hull).
 */
import { parseEther, formatEther } from 'viem';

// Set the old variable on purpose: it must no longer move the threshold.
process.env.SWEEP_MIN = '5';

const { salesFrom } = await import('../src/chain/classify.ts');
const { config } = await import('../src/config.ts');
const { multiSalePost } = await import('../src/templates.ts');
const { tweetLength } = await import('../src/util.ts');

const TX = '0xabc0000000000000000000000000000000000000000000000000000000000001';
const g = { txHash: TX, blockNumber: 25_884_000n, timestamp: new Date('2026-09-02T03:00:00Z') };

const BUYER_A = '0xaaaa000000000000000000000000000000000001';
const BUYER_B = '0xbbbb000000000000000000000000000000000002';
const seller = (n) => `0x5e11e${n}00000000000000000000000000000000000`.slice(0, 42);

const scene = (spec) => {
  const moves = [];
  const byToken = new Map();
  let total = 0n;
  for (const [id, to, eth, s] of spec) {
    moves.push({ from: seller(s), to, tokenId: BigInt(id), logIndex: moves.length });
    const wei = parseEther(String(eth));
    byToken.set(BigInt(id), wei);
    total += wei;
  }
  return [moves, { byToken, total, source: 'seaport', marketplace: 'Seaport', currency: 'ETH' }];
};

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`);
  if (!ok) failures++;
};

console.log(`\n  sweep at ${config.sweepMin} yachts\n`);
check('SWEEP_MIN=5 in the environment does not move the threshold off 2', config.sweepMin === 2, String(config.sweepMin));
check('  and boot knows it was set, so it can warn', config.sweepMinEnvIgnored === true);

// One hull, one entry. The base case must not have moved.
{
  const [moves, price] = scene([[1709, BUYER_A, 2.4, 1]]);
  const out = salesFrom(g, moves, price);
  check('a single sale is one sale post', out.length === 1 && out[0].kind === 'sale', `${out.length} event(s)`);
  check('  carries its hull and price', out[0]?.tokenIds[0] === 1709 && formatEther(out[0].priceWei) === '2.4');
}

// Two hulls, one buyer, one transaction: one post, not two.
{
  const [moves, price] = scene([[44, BUYER_A, 2.2, 2], [12, BUYER_A, 1.1, 1]]);
  const out = salesFrom(g, moves, price);
  check('two hulls to one captain are one sweep', out.length === 1 && out[0].kind === 'sweep', `${out.length} event(s)`);
  check('  both hulls on it, in order', out[0]?.tokenIds.join(',') === '12,44');
  check('  the total is the sum', formatEther(out[0].priceWei) === '3.3');
  check('  each hull keeps its own price', out[0]?.pricePerToken?.get(12) === parseEther('1.1'));
}

// Three hulls, one buyer: still one post.
{
  const [moves, price] = scene([[12, BUYER_A, 1.1, 1], [44, BUYER_A, 2.2, 2], [101, BUYER_A, 3.3, 3]]);
  const out = salesFrom(g, moves, price);
  check('three hulls to one captain are one sweep', out.length === 1 && out[0].kind === 'sweep', `${out.length} event(s)`);
  check('  no hull is dropped', out[0]?.tokenIds.join(',') === '12,44,101');
}

// Five: one post, every hull on it.
{
  const spec = [12, 44, 101, 205, 309].map((id, i) => [id, BUYER_A, 1, i]);
  const [moves, price] = scene(spec);
  const out = salesFrom(g, moves, price);
  check(`${spec.length} hulls become one sweep`, out.length === 1 && out[0].kind === 'sweep', `${out.length} event(s)`);
  check('  the sweep carries all of them', out[0]?.tokenIds.length === 5);
  check('  the total is the sum', formatEther(out[0].priceWei) === '5');
}

// Two captains in one transaction: one takes a single hull, the other two. One
// post, since 3 Nov 2026: a real one went out as three on block 26,277,645.
{
  const [moves, price] = scene([[101, BUYER_B, 1, 3], [12, BUYER_A, 1, 1], [205, BUYER_B, 1, 4]]);
  const out = salesFrom(g, moves, price);
  check('several captains in one transaction are one post', out.length === 1 && out[0].kind === 'sweep', `${out.length} event(s)`);
  check('  every hull on it, in order', out[0]?.tokenIds.join(',') === '12,101,205');
  check('  the total is the sum', formatEther(out[0].priceWei) === '3');
  check('  it knows both captains', out[0]?.buyers?.length === 2);
  check('  and all three sellers', out[0]?.sellers?.length === 3);
}

// One seller accepting offers from three captains, the real shape of block 26,270,770.
{
  const [moves, price] = scene([[1127, BUYER_A, 0.01, 1], [851, BUYER_B, 0.01, 1], [699, '0xcccc000000000000000000000000000000000003', 0.01, 1]]);
  const out = salesFrom(g, moves, price);
  check('one seller, three bidders: one post', out.length === 1, `${out.length} event(s)`);
  check('  the seller can be named', out[0]?.sellers?.length === 1);
  const yacht = (id, tier) => ({ id, class: tier, tier });
  const text = multiSalePost([699, 851, 1127], [yacht(699, 'Cruiser'), yacht(851, 'Cruiser'), yacht(1127, 'Sloop')], out[0].priceWei, { addr: moves[0].from, ens: null }, 3, g.blockNumber, 'Seaport');
  console.log(`\n${text}\n`);
  check('  says sold, and how many captains', text.includes('3 Yachts sold in one transaction.') && text.includes('3 captains'));
  check('  fits', tweetLength(text) <= 272, `${tweetLength(text)} chars`);
  const long = multiSalePost([...Array(20)].map((_, i) => 1000 + i), [], out[0].priceWei, null, 12, g.blockNumber, 'Seaport');
  check('  twenty yachts and no seller still fit', tweetLength(long) <= 275, `${tweetLength(long)} chars`);
}

// A hull with no provable price is not published, and does not take the rest down.
{
  const [moves, price] = scene([[12, BUYER_A, 1, 1], [44, BUYER_A, 2, 2]]);
  moves.push({ from: seller(9), to: BUYER_A, tokenId: 999n, logIndex: 9 }); // no entry in byToken
  const out = salesFrom(g, moves, price);
  check('an unpriced hull is skipped, the rest survive', out.length === 1 && out[0].tokenIds.join(',') === '12,44');
}

console.log(`\n  ${failures ? `${failures} FAILURE(S)` : 'all checks passed'}\n`);
process.exit(failures ? 1 : 0);
