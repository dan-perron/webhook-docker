import config from 'config';
import type { FootballSigmas } from './models/prior.js';
import type { PropParams } from './models/props.js';

/** Centralized, typed access to the `config` package values. */
export const appConfig = {
  port: Number(config.get<number | string>('port')),
  basePath: config.get<string>('basePath'),
  publicOrigin: config.get<string>('publicOrigin'),
  databasePath: config.get<string>('databasePath'),
  timezone: config.get<string>('timezone'),
  viewingLocation: config.get<{
    zipCode: string;
    name: string;
    dmaCode: string;
  }>('viewingLocation'),
  auth: {
    appToken: config.get<string>('auth.appToken'),
    extraRedirectUris: config.get<string[]>('auth.extraRedirectUris'),
  },
  oddsApi: {
    apiKey: config.get<string>('oddsApi.apiKey'),
    baseUrl: config.get<string>('oddsApi.baseUrl'),
    cacheSeconds: config.get<number>('oddsApi.cacheSeconds'),
    confirmAboveCost: config.get<number>('oddsApi.confirmAboveCost'),
    pregameSnapshot: config.get<boolean>('oddsApi.pregameSnapshot'),
    pregameSnapshotLeadMinutes: config.get<number>(
      'oddsApi.pregameSnapshotLeadMinutes'
    ),
    regions: config.get<string>('oddsApi.regions'),
    liveMarket: {
      enabled: config.get<boolean>('oddsApi.liveMarket.enabled'),
      cacheSeconds: config.get<number>('oddsApi.liveMarket.cacheSeconds'),
      quotaFloor: config.get<number>('oddsApi.liveMarket.quotaFloor'),
    },
    clv: {
      enabled: config.get<boolean>('oddsApi.clv.enabled'),
      leadMinutes: config.get<number>('oddsApi.clv.leadMinutes'),
      windowMinutes: config.get<number>('oddsApi.clv.windowMinutes'),
      retrySeconds: config.get<number>('oddsApi.clv.retrySeconds'),
      quotaFloor: config.get<number>('oddsApi.clv.quotaFloor'),
      historical: config.get<boolean>('oddsApi.clv.historical'),
      source: config.get<'oddsapi' | 'oddspapi'>('oddsApi.clv.source'),
      papiReserve: config.get<number>('oddsApi.clv.papiReserve'),
    },
  },
  oddsPapi: {
    apiKey: config.get<string>('oddsPapi.apiKey'),
    baseUrl: config.get<string>('oddsPapi.baseUrl'),
    books: config.get<string[]>('oddsPapi.books'),
    checkOddsBooks: config.get<string[]>('oddsPapi.checkOddsBooks'),
    sharpBook: config.get<string>('oddsPapi.sharpBook'),
  },
  polling: {
    liveSeconds: config.get<number>('polling.liveSeconds'),
    scheduledSeconds: config.get<number>('polling.scheduledSeconds'),
  },
  scores: {
    followDays: config.get<number>('scores.followDays'),
    discoverMinutes: config.get<number>('scores.discoverMinutes'),
    finalHours: config.get<number>('scores.finalHours'),
    alerts: {
      ntfyUrl: config.get<string>('scores.alerts.ntfyUrl'),
      ntfyToken: config.get<string>('scores.alerts.ntfyToken'),
      quietHours: config.get<string>('scores.alerts.quietHours'),
    },
  },
  models: {
    football: {
      nfl: config.get<FootballSigmas>('models.football.nfl'),
      ncaaf: config.get<FootballSigmas>('models.football.ncaaf'),
    },
    wnba: config.get<FootballSigmas>('models.wnba'),
    nba: config.get<FootballSigmas>('models.nba'),
    ncaab: config.get<FootballSigmas>('models.ncaab'),
  },
  props: config.get<PropParams>('props'),
  kalshi: { baseUrl: config.get<string>('kalshi.baseUrl') },
  futures: { hold: config.get<number>('futures.hold') },
};
