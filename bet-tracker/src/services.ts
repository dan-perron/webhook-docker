import { appConfig } from './config.js';
import type { Db } from './db/client.js';
import { createProviders } from './gamestate/registry.js';
import { setFutureHold } from './models/futures.js';
import type { Services } from './mcp/server.js';
import { KalshiClient } from './hedge/kalshi.js';
import { HedgeService } from './hedge/service.js';
import { OddsApiClient } from './odds/oddsApi.js';
import { OddsPapiClient } from './odds/oddsPapi.js';
import { PapiLookups } from './odds/papiLookups.js';
import { recordPapiSpend } from './odds/papiSpend.js';
import { OddsPapiProvider } from './odds/provider.js';
import { NtfyNotifier } from './scores/ntfy.js';
import { ScoreService } from './scores/service.js';
import { LiveMarketCheck } from './tracker/liveMarket.js';
import { Tracker } from './tracker/tracker.js';

/** Wire the real providers, odds client and tracker around a database. */
export function createServices(db: Db): Services {
  setFutureHold(appConfig.futures.hold);
  const providers = createProviders();
  const odds = new OddsApiClient(db, appConfig.oddsApi);
  // One client, so the per-endpoint cooldowns hold across closes and tools.
  const papiClient = new OddsPapiClient({
    ...appConfig.oddsPapi,
    onMetered: (spend) => recordPapiSpend(db, spend),
  });
  const papiLookups = new PapiLookups(db, papiClient);
  const tracker = new Tracker(db, providers, {
    params: appConfig.models,
    props: appConfig.props,
    polling: appConfig.polling,
    pregameSnapshot: {
      client: odds,
      enabled: appConfig.oddsApi.pregameSnapshot,
      leadMinutes: appConfig.oddsApi.pregameSnapshotLeadMinutes,
    },
    clv: {
      client: odds,
      ...appConfig.oddsApi.clv,
      papi: papiClient,
    },
  });
  const { alerts, ...scoreOpts } = appConfig.scores;
  const notifier = new NtfyNotifier(alerts.ntfyUrl, alerts.ntfyToken);
  const scores = new ScoreService(db, providers, tracker, {
    ...scoreOpts,
    notifier,
    quietHours: alerts.quietHours,
    timeZone: appConfig.timezone,
    clickUrl: `${appConfig.publicOrigin}${appConfig.basePath}/scores`,
  });
  return {
    db,
    providers,
    tracker,
    scores,
    hedge: new HedgeService(db, new KalshiClient(appConfig.kalshi.baseUrl), {
      notifier,
      quietHours: alerts.quietHours,
      timeZone: appConfig.timezone,
      clickUrl: `${appConfig.publicOrigin}${appConfig.basePath}/hedge`,
    }),
    odds,
    liveMarket: new LiveMarketCheck(
      odds,
      appConfig.models,
      appConfig.oddsApi.liveMarket
    ),
    confirmAboveCost: appConfig.oddsApi.confirmAboveCost,
    papi: {
      client: papiClient,
      lookups: papiLookups,
      provider: new OddsPapiProvider(db, papiClient, papiLookups, {
        sharpBook: appConfig.oddsPapi.sharpBook,
        checkOddsBooks: appConfig.oddsPapi.checkOddsBooks,
      }),
    },
  };
}
