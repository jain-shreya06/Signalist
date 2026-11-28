import type { Request, RequestHandler, Response } from "express";
import type {
  WatchlistInstrument,
  WatchlistRecord,
  WatchlistSummary,
} from "../domain/watchlists/watchlist.types.js";
import {
  type WatchlistService,
  type WatchlistServiceResult,
} from "../services/watchlist.service.js";

type VerifiedSession = Readonly<{ user: Readonly<{ id: string }> }> | null;

type WatchlistRouteDependencies = Readonly<{
  getSession: (request: Request) => Promise<VerifiedSession>;
  watchlistService: WatchlistService;
}>;

export type WatchlistRouteHandlers = Readonly<{
  list: RequestHandler;
  create: RequestHandler;
  get: RequestHandler;
  rename: RequestHandler;
  remove: RequestHandler;
  addInstrument: RequestHandler;
  removeInstrument: RequestHandler;
  reorderWatchlists: RequestHandler;
  reorderInstruments: RequestHandler;
}>;

type PublicWatchlist = Readonly<{
  id: string;
  name: string;
  instrumentCount: number;
  createdAt: string;
  updatedAt: string;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).every((key) => keys.includes(key)) &&
    keys.every((key) => Object.hasOwn(value, key));
}

function routeParam(value: string | string[] | undefined): string {
  return typeof value === "string" ? value : "";
}

function serializeSummary(watchlist: WatchlistSummary): PublicWatchlist {
  return {
    id: watchlist.id,
    name: watchlist.name,
    instrumentCount: watchlist.instrumentCount,
    createdAt: watchlist.createdAt.toISOString(),
    updatedAt: watchlist.updatedAt.toISOString(),
  };
}

function serializeInstrument(instrument: WatchlistInstrument) {
  return {
    id: instrument.id,
    exchange: instrument.exchange,
    symbol: instrument.symbol,
    addedAt: instrument.addedAt.toISOString(),
  };
}

function serializeWatchlist(watchlist: WatchlistRecord) {
  return {
    ...serializeSummary(watchlist),
    instruments: watchlist.instruments.map(serializeInstrument),
  };
}

const ERROR_STATUS: Readonly<Record<string, number>> = {
  unauthorized: 401,
  invalid_name: 400,
  duplicate_name: 409,
  watchlist_limit_reached: 409,
  watchlist_not_found: 404,
  invalid_instrument: 400,
  duplicate_instrument: 409,
  instrument_limit_reached: 409,
  instrument_not_found: 404,
  invalid_order: 400,
  concurrent_modification: 409,
  unavailable: 503,
};

function sendResult<T>(
  response: Response,
  result: WatchlistServiceResult<T>,
  successStatus: number,
  serialize: (value: T) => unknown,
): void {
  if (!result.success) {
    response.status(ERROR_STATUS[result.error] ?? 503).json({ error: result.error });
    return;
  }
  response.status(successStatus).json(serialize(result.value));
}

export function createWatchlistRouteHandlers(
  dependencies: WatchlistRouteDependencies,
): WatchlistRouteHandlers {
  function authenticated(
    action: (request: Request, response: Response, userId: string) => Promise<void>,
  ): RequestHandler {
    return async (request, response) => {
      response.setHeader("Cache-Control", "no-store");
      let session: VerifiedSession;
      try {
        session = await dependencies.getSession(request);
      } catch {
        response.status(503).json({ error: "unavailable" });
        return;
      }
      const userId = session?.user?.id;
      if (typeof userId !== "string" || userId.trim().length === 0) {
        response.status(401).json({ error: "unauthorized" });
        return;
      }
      try {
        await action(request, response, userId);
      } catch {
        if (!response.headersSent) response.status(503).json({ error: "unavailable" });
      }
    };
  }

  return {
    list: authenticated(async (_request, response, userId) => {
      const result = await dependencies.watchlistService.list(userId);
      sendResult(response, result, 200, (watchlists) => ({ watchlists: watchlists.map(serializeSummary) }));
    }),
    create: authenticated(async (request, response, userId) => {
      if (!hasOnlyKeys(request.body, ["name"])) {
        response.status(400).json({ error: "invalid_request" });
        return;
      }
      const result = await dependencies.watchlistService.create(userId, request.body.name);
      sendResult(response, result, 201, (watchlist) => ({ watchlist: serializeWatchlist(watchlist) }));
    }),
    get: authenticated(async (request, response, userId) => {
      const result = await dependencies.watchlistService.get(userId, routeParam(request.params.watchlistId));
      sendResult(response, result, 200, (watchlist) => ({ watchlist: serializeWatchlist(watchlist) }));
    }),
    rename: authenticated(async (request, response, userId) => {
      if (!hasOnlyKeys(request.body, ["name"])) {
        response.status(400).json({ error: "invalid_request" });
        return;
      }
      const result = await dependencies.watchlistService.rename(
        userId, routeParam(request.params.watchlistId), request.body.name,
      );
      sendResult(response, result, 200, (watchlist) => ({ watchlist: serializeWatchlist(watchlist) }));
    }),
    remove: authenticated(async (request, response, userId) => {
      const result = await dependencies.watchlistService.remove(userId, routeParam(request.params.watchlistId));
      sendResult(response, result, 200, (value) => value);
    }),
    addInstrument: authenticated(async (request, response, userId) => {
      if (!hasOnlyKeys(request.body, ["exchange", "symbol"])) {
        response.status(400).json({ error: "invalid_request" });
        return;
      }
      const result = await dependencies.watchlistService.addInstrument(
        userId,
        routeParam(request.params.watchlistId),
        { exchange: request.body.exchange, symbol: request.body.symbol },
      );
      sendResult(response, result, 201, (instrument) => ({ instrument: serializeInstrument(instrument) }));
    }),
    removeInstrument: authenticated(async (request, response, userId) => {
      if (!hasOnlyKeys(request.body, ["exchange", "symbol"])) {
        response.status(400).json({ error: "invalid_request" });
        return;
      }
      const result = await dependencies.watchlistService.removeInstrument(
        userId,
        routeParam(request.params.watchlistId),
        { exchange: request.body.exchange, symbol: request.body.symbol },
      );
      sendResult(response, result, 200, (value) => value);
    }),
    reorderWatchlists: authenticated(async (request, response, userId) => {
      if (!hasOnlyKeys(request.body, ["watchlistIds"])) {
        response.status(400).json({ error: "invalid_request" });
        return;
      }
      const result = await dependencies.watchlistService.reorderWatchlists(userId, request.body.watchlistIds);
      sendResult(response, result, 200, (watchlists) => ({ watchlists: watchlists.map(serializeSummary) }));
    }),
    reorderInstruments: authenticated(async (request, response, userId) => {
      if (!hasOnlyKeys(request.body, ["instrumentIds"])) {
        response.status(400).json({ error: "invalid_request" });
        return;
      }
      const result = await dependencies.watchlistService.reorderInstruments(
        userId,
        routeParam(request.params.watchlistId),
        request.body.instrumentIds,
      );
      sendResult(response, result, 200, (watchlist) => ({ watchlist: serializeWatchlist(watchlist) }));
    }),
  };
}