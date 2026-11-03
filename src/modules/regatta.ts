import { getRegatta, getRegattaResults, type DivisionPrize, type RegattaResults, type RegattaSeason } from '../api/relay';
import type { Yacht } from '../api/nyc';
import { log } from '../logger';
import { enqueue } from '../poster';
import { renderFleetCard, renderWatchCard } from '../render/card';
import { alreadyPosted, markPosted } from '../store';
import { regattaClosePost, type DivisionLine } from '../templates';
import { fmtInt } from '../util';
import { resolveFleet } from '../yacht';

const l = log('regatta');

type Season = NonNullable<RegattaSeason['season']>;

/** The close is news for a day. Past that it is noted and nothing is said. */
const FRESH = 24 * 60 * 60 * 1000;
/** How long a close is given to publish its prizes before the post goes without them. */
const PRIZES_WAIT = 60 * 60 * 1000;

/**
 * Each division's line, in the season's own order. Read the way the club's own
 * regatta.html reads a closed season, and a division the record does not mention
 * is left out rather than given a reason.
 */
export function divisionLines(divisions: Season['divisions'], prizes: Record<string, DivisionPrize> | null | undefined): DivisionLine[] {
  const out: DivisionLine[] = [];
  for (const d of divisions ?? []) {
    const got = prizes?.[d.key];
    if (!got) continue;
    const state = got.granted && got.prizeName ? 'won' : got.eligible ? 'owed' : 'none';
    out.push({ name: d.name, state, prizeName: got.prizeName ?? null, captains: got.captains ?? null, min: got.min ?? null });
  }
  return out;
}

/** What to do about a closed season's record. Pure, so `tools:regatta` can walk it. */
export function closeStep(results: RegattaResults, hasPrizeRule: boolean, now: number): 'post' | 'seed' | 'wait' {
  // The record is frozen at the close, so its date is the close's.
  if (!results.at || now - results.at > FRESH) return 'seed';
  const decided = Object.keys(results.prizes ?? {}).length > 0;
  if (hasPrizeRule && !decided && now - results.at < PRIZES_WAIT) return 'wait';
  return 'post';
}

/** Builds the post and queues it. The card draws the yachts given, when there are any. */
export async function publishClose(sn: Season, results: RegattaResults, key: string): Promise<void> {
  const lines = divisionLines(sn.divisions, results.prizes);
  const ids = lines
    .filter((d) => d.state === 'won')
    .map((d) => Number(d.prizeName?.match(/#(\d+)/)?.[1]))
    .filter((id) => Number.isInteger(id));

  // A hull that cannot be read costs the picture, never the post.
  let yachts: Yacht[] = [];
  if (ids.length) {
    try {
      yachts = (await resolveFleet(ids)).yachts;
    } catch (e) {
      l.warn(`the prize yachts of season ${sn.id} could not be read - the card goes without their art`, e);
    }
  }

  const min = sn.prize?.minCaptains;
  const rule = min ? `One yacht to each division title with ${fmtInt(min)}+ captains` : undefined;
  const media = ids.length && yachts.length === ids.length
    ? renderFleetCard(yachts, 'the regatta', {
      title: `Season ${sn.id} closed`,
      subtitle: sn.name,
      note: rule,
      right: `${fmtInt(ids.length)} yacht${ids.length === 1 ? '' : 's'}`,
    }, ids.length)
    : renderWatchCard(
      lines.map((d): [string, string] => [
        d.name,
        d.state === 'won' ? d.prizeName!
          : d.state === 'owed' ? 'A yacht owed'
          : d.captains != null && d.min != null ? `${fmtInt(d.captains)} of ${fmtInt(d.min)} captains` : 'No yacht',
      ]),
      'the regatta',
      sn.name,
      rule,
      { subtitle: `Season ${sn.id} closed` },
    );

  enqueue({ key, kind: 'regatta', text: regattaClosePost(sn, lines), media, priority: 85 });
}

/**
 * A season has closed. The proof is its record on /regatta/results, which answers
 * 404 until then, not the clock: the club moves dates. Seasons closed before this
 * module existed, or while the log was down for over a day, are noted in silence.
 */
export async function runRegattaWatch(): Promise<void> {
  const sn = (await getRegatta())?.season;
  if (!sn) return;

  // A running season means the one before it is over. The closed season's name is
  // gone from /regatta by then, so that close can no longer be announced properly.
  if (sn.status === 'active') {
    const before = `regatta:closed:${sn.id - 1}`;
    if (sn.id > 1 && !alreadyPosted(before)) {
      markPosted(before, { kind: 'seed' });
      l.info(`season ${sn.id - 1} closed before this log could announce it - noted`);
    }
    return;
  }

  const key = `regatta:closed:${sn.id}`;
  if (alreadyPosted(key)) return;

  const results = await getRegattaResults(sn.id);
  if (!results) return;

  const step = closeStep(results, Boolean(sn.prize), Date.now());
  if (step === 'wait') {
    l.info(`season ${sn.id} is closed and its prizes are not published yet - asking again`);
    return;
  }
  if (step === 'seed') {
    markPosted(key, { kind: 'seed' });
    l.info(`season ${sn.id} closed too long ago to announce - noted`);
    return;
  }
  await publishClose(sn, results, key);
}
