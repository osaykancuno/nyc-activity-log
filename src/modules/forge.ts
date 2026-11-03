import { config } from '../config';
import { log } from '../logger';
import { getActivation, getForge, getIslands } from '../api/relay';
import { enqueue } from '../poster';
import { renderWatchCard } from '../render/card';
import { forgeOpenPost, type IslandFacts } from '../templates';
import { runtime } from '../runtime';
import { fmtInt, sleep } from '../util';
import { alreadyPosted, markPosted } from '../store';

const l = log('forge');

/**
 * The club's grade for an island that was forged a minute ago. The relay may
 * not have graded it yet, so it is asked a few times, about a minute and a half
 * in all; after that the post goes out without a grade rather than not at all.
 * `/islands` also names the owner - that field is never read.
 *
 * `/islands` hung for minutes on 3 Nov 2026 while `/activation` answered at once.
 * The same grade and score are there, so a register that does not answer is not
 * waited for and costs the post only the residents and the services.
 */
export async function islandFacts(islandId: number, tries = 4): Promise<IslandFacts | null> {
  for (let attempt = 1; attempt <= tries; attempt++) {
    const register = await getIslands();
    if (!register) break;
    const row = register.islands?.find((i) => Number(i.islandId) === islandId);
    if (row?.grade) {
      const act = await getActivation(islandId);
      // /activation publishes a price while the island sleeps and pricePaid
      // once it is awake. Reading only the first lost the figure entirely for
      // an island whose captain woke it before this post was built.
      const ap = act?.currency === 'AP' ? act.price ?? act.pricePaid ?? null : null;
      return {
        grade: row.grade,
        score: row.score ?? null,
        residents: row.residents ?? null,
        services: row.services ?? null,
        apPerDay: row.anchorPointsPerDay ?? null,
        wakeAp: ap,
        awake: Boolean(act?.awake),
        name: row.name ?? null,
      };
    }
    if (attempt < tries) {
      l.info(`island #${islandId} is not graded by the relay yet (try ${attempt}/${tries}) - asking again in 31s`);
      await sleep(31_000); // past the 30s cache on /islands
    }
  }
  const act = await getActivation(islandId);
  if (act?.band) {
    l.warn(`island #${islandId}: no grade from /islands - using /activation, without residents and services`);
    return {
      grade: act.band,
      score: act.score ?? null,
      residents: null,
      services: null,
      // The club's rule, in /islands and llms.txt: its score x 10, asleep or awake.
      apPerDay: act.score != null ? act.score * 10 : null,
      wakeAp: act.currency === 'AP' ? act.price ?? act.pricePaid ?? null : null,
      awake: Boolean(act.awake),
    };
  }
  l.warn(`island #${islandId} still has no grade on the relay - the post goes out without one`);
  return null;
}

/**
 * Module I, half of it. The burn detector lives in the classifier; this decides
 * when it is armed, by asking the club rather than by trusting a date typed
 * into a config file months earlier. `MODULE_FORGE=auto` is the default.
 */
export async function runForgeWatch(): Promise<void> {
  if (config.modules.forge === false) return;

  if (config.modules.forge === true) {
    if (!runtime.forgeArmed) l.info('forge detection armed by configuration');
    runtime.forgeArmed = true;
    return;
  }

  const forge = await getForge();
  if (!forge) return;

  const open = forge.phase !== 'announced' && forge.phase !== 'closed';
  if (open !== runtime.forgeArmed) {
    l.info(`relay says the forge is "${forge.phase}" - burn detection ${open ? 'armed' : 'disarmed'}`);
    runtime.forgeArmed = open;
  }

  if (!open) return;

  const opensAt = forge.window?.opensAt ?? null;
  const key = `forge:open:${opensAt ?? forge.phase}`;
  if (alreadyPosted(key)) return;

  // The forge opens once and never closes, so this post can only be news in the
  // first minutes. Past that, note it and say nothing: a log that restarted with
  // an empty ledger posted "The forge is open" three times on 14 Sep 2026.
  const FRESH = 60 * 60 * 1000;
  if (!opensAt || Date.now() - opensAt > FRESH) {
    markPosted(key, { kind: 'seed' });
    l.info(`the forge opened ${opensAt ? new Date(opensAt).toISOString() : 'at an unknown time'} - too long ago to announce, noted`);
    return;
  }
  // The relay's own forge.forged was still 0 with two islands standing
  // (16 Sep 2026), so the register itself is asked instead.
  const forged = (await getIslands())?.islands?.length ?? forge.forged ?? 0;
  const media = renderWatchCard(
    [
      ['Yachts per island', fmtInt(10)],
      ['Islands forged', fmtInt(forged)],
      ['Fleet net', '-9'],
    ],
    'the forge',
    'The forge is open',
    'It never closes again.',
  );

  enqueue({
    key,
    kind: 'forge-open',
    text: forgeOpenPost(opensAt),
    media,
    priority: 92,
  });
}
