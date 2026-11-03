/**
 * What a season's close becomes on the timeline.
 *
 * Season 4 (closes 9 Nov 2026) is the first with division prizes, so no real
 * record of one exists yet. The fixtures follow the shape the club's own
 * regatta.html reads: `granted` + `prizeName`, `eligible`, `captains`, `min`.
 * The relay is stubbed and the state goes to a temporary folder; nothing is posted.
 *
 *   npm run tools:regatta
 */
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DRY_RUN = 'true';
process.env.STATE_DIR = mkdtempSync(join(tmpdir(), 'regatta-check-'));

const { closeStep, divisionLines, runRegattaWatch } = await import('../src/modules/regatta.ts');
const { regattaClosePost } = await import('../src/templates.ts');
const { tweetLength } = await import('../src/util.ts');
const { waitForQueue } = await import('../src/poster.ts');
const { alreadyPosted, initStore } = await import('../src/store.ts');
const { config } = await import('../src/config.ts');

const WALLET = '0x41b199a5194c58b29559a482e919331e1c8eef85';
const HOUR = 60 * 60 * 1000;
const DIVISIONS = [
  { key: 'solo', name: 'Solo', min: 1, max: 1 },
  { key: 'squadron', name: 'Squadron', min: 2, max: 5 },
  { key: 'flotilla', name: 'Flotilla', min: 6, max: 19 },
  { key: 'armada', name: 'Armada', min: 20, max: null },
];
const PRIZES = {
  solo: { granted: true, prizeName: 'Yacht #1442', eligible: true, wallet: WALLET, captains: 14, min: 10 },
  squadron: { granted: false, prizeName: null, eligible: true, wallet: WALLET, captains: 11, min: 10 },
  flotilla: { granted: false, prizeName: null, eligible: false, wallet: WALLET, captains: 3, min: 10 },
  armada: { granted: false, prizeName: null, eligible: false, wallet: WALLET, captains: 1, min: 10 },
};
const SEASON = { id: 4, name: 'The Autumn Passage Regatta', days: 21, nextSeasonAt: null };

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`);
  if (!ok) failures++;
};

console.log('');

// What each division's record means.
{
  const lines = divisionLines(DIVISIONS, PRIZES);
  check('a yacht granted is won', lines[0].state === 'won' && lines[0].prizeName === 'Yacht #1442');
  check('eligible with no yacht is owed', lines[1].state === 'owed');
  check('neither is no yacht', lines[2].state === 'none' && lines[3].state === 'none');
  check('granted with no name is owed, as on the club page', divisionLines(DIVISIONS, { solo: { granted: true, eligible: true } })[0].state === 'owed');
  check('a division the record does not mention is left out', divisionLines(DIVISIONS, { solo: PRIZES.solo }).length === 1);
  check('a season from before the prize has no lines', divisionLines(DIVISIONS, {}).length === 0);
}

// The post.
{
  const text = regattaClosePost(SEASON, divisionLines(DIVISIONS, PRIZES));
  console.log(`\n${text}\n`);
  check('it opens on the season', text.startsWith('The Autumn Passage Regatta is closed.'));
  check('  names the yacht won', text.includes('Solo: Yacht #1442, 14 captains.'));
  check('  says owed, not given', text.includes('Squadron: a yacht owed, 11 captains.'));
  check('  says how far a division fell short', text.includes('Flotilla: no yacht, 3 of 10 captains.'));
  check('  never prints a wallet', !/0x[0-9a-f]{4}/i.test(text));
  check('  no URL, which X bills at $0.200', !/https?:\/\/|t\.co\//i.test(text));
  check('  no null, undefined or NaN', !/null|undefined|NaN/.test(text));
  check('  fits', tweetLength(text) <= 272, `${tweetLength(text)} chars`);

  const next = { ...SEASON, nextSeasonAt: Date.UTC(2026, 10, 16, 12), nextSeasonName: 'The Long Winter Passage Regatta' };
  const long = regattaClosePost(next, divisionLines(DIVISIONS, PRIZES));
  check('the next season is named when the club has dated it', long.includes('Next: The Long Winter Passage Regatta, 16 November 2026, 12:00 UTC.') || long.includes('Next: The Long Winter'), `${tweetLength(long)} chars`);
  check('  every division survives a long post', ['Solo', 'Squadron', 'Flotilla', 'Armada'].every((d) => long.includes(`${d}:`)));
  check('  and it fits', tweetLength(long) <= 272, `${tweetLength(long)} chars`);

  const none = regattaClosePost(SEASON, []);
  check('no record of prizes: the close still reads', none.startsWith('The Autumn Passage Regatta is closed.') && !/no yacht/.test(none));
}

// When to speak.
{
  const now = Date.UTC(2026, 10, 9, 13);
  const r = (ago, prizes = PRIZES) => ({ season: 4, at: now - ago, prizes });
  check('a fresh close is posted', closeStep(r(HOUR / 2), true, now) === 'post');
  check('a close without its prizes waits', closeStep(r(HOUR / 2, {}), true, now) === 'wait');
  check('  but not for ever', closeStep(r(2 * HOUR, {}), true, now) === 'post');
  check('a season from before the prize does not wait', closeStep(r(HOUR / 2, {}), false, now) === 'post');
  check('an old close is noted in silence', closeStep(r(25 * HOUR), true, now) === 'seed');
  check('  and so is a record with no date', closeStep({ season: 4, at: null, prizes: PRIZES }, true, now) === 'seed');
}

// End to end, through the real poster in dry run: a closed season, once.
{
  const realFetch = globalThis.fetch;
  const seen = [];
  const closedAt = Date.now() - HOUR;
  globalThis.fetch = async (url) => {
    const path = String(url).replace(config.relayUrl, '');
    seen.push(path);
    if (path === '/regatta') {
      return new Response(JSON.stringify({ season: { ...SEASON, status: 'drydock', day: 21, startAt: 1, endAt: closedAt, divisions: DIVISIONS, prize: { kind: 'yacht', minCaptains: 10, to: 'division-title' } }, hall: [{ wallet: WALLET }] }));
    }
    if (path === '/regatta/results/4') {
      // Owed only: the yacht art needs the network, and this check does not.
      return new Response(JSON.stringify({ season: 4, at: closedAt, commodore: WALLET, prizes: { solo: PRIZES.squadron, flotilla: PRIZES.flotilla } }));
    }
    return new Response('not found', { status: 404 });
  };
  initStore();
  await runRegattaWatch();
  await waitForQueue();
  await runRegattaWatch();
  await waitForQueue();
  globalThis.fetch = realFetch;

  const posts = readdirSync(config.paths.out).filter((f) => f.includes('regatta-closed-4') && f.endsWith('.txt'));
  const written = posts.sort().at(-1);
  const body = written ? readFileSync(join(config.paths.out, written), 'utf8') : '';
  check('a closed season goes through the poster', Boolean(written) && body.includes('is closed.'));
  check('  the ledger holds it, so it is posted once', alreadyPosted('regatta:closed:4'));
  check('  no wallet reached the text', !/0x[0-9a-f]{6}/i.test(body));
  check('  and no route but these two was read', seen.every((p) => p === '/regatta' || p === '/regatta/results/4'), [...new Set(seen)].join(' '));
}

console.log(`\n  ${failures ? `${failures} FAILURE(S)` : 'all checks passed'}\n`);
process.exit(failures ? 1 : 0);
