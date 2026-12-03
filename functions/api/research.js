import { requirePremium } from "./premium.js";

const ALLOWED_SECTIONS = [
  "fixture",
  "statistics",
  "events",
  "lineups",
  "injuries",
  "history"
];

const CACHE_TIMES = {
  fixture: 3600,
  statistics: 1800,
  events: 900,
  lineups: 1800,
  injuries: 1800,
  history: 3600
};

const API_BASE = "https://v3.football.api-sports.io";
const REQUEST_GAP = 15000;
const COOLDOWN_SERVICE = "api-football";
const DEFAULT_COOLDOWN = 3600;

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      ...extraHeaders
    }
  });
}

function normalize(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function average(values) {
  if (!values.length) return 0;

  return Number(
    (
      values.reduce((total, value) => total + value, 0) /
      values.length
    ).toFixed(2)
  );
}

function hasApiErrors(errors) {
  if (!errors) return false;

  if (Array.isArray(errors)) return errors.length > 0;

  if (typeof errors === "object") {
    return Object.keys(errors).length > 0;
  }

  return Boolean(errors);
}

function isRateLimitMessage(message) {
  return /rate.?limit|too many requests|requests per minute|requests per day/i
    .test(String(message || ""));
}

// Read the shared cooldown from D1.
async function getApiCooldown(env) {
  const row = await env.DB.prepare(
    "SELECT blocked_until FROM api_cooldowns WHERE service = ?"
  )
    .bind(COOLDOWN_SERVICE)
    .first();

  if (!row) return 0;

  const now = Math.floor(Date.now() / 1000);
  const remaining = Number(row.blocked_until) - now;

  return Math.max(0, remaining);
}

// Save the cooldown for every app user.
async function saveApiCooldown(env, seconds) {
  const now = Math.floor(Date.now() / 1000);

  const duration = Math.min(
    86400,
    Math.max(60, Number(seconds) || DEFAULT_COOLDOWN)
  );

  const blockedUntil = now + duration;

  await env.DB.prepare(`
    INSERT INTO api_cooldowns (
      service,
      blocked_until,
      updated_at
    )
    VALUES (?, ?, ?)
    ON CONFLICT(service) DO UPDATE SET
      blocked_until = MAX(
        api_cooldowns.blocked_until,
        excluded.blocked_until
      ),
      updated_at = excluded.updated_at
  `)
    .bind(COOLDOWN_SERVICE, blockedUntil, now)
    .run();

  return duration;
}

function getRetrySeconds(response) {
  const header = response.headers.get("Retry-After");

  if (header) {
    const seconds = Number(header);

    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.ceil(seconds);
    }

    const date = Date.parse(header);

    if (Number.isFinite(date)) {
      return Math.max(
        1,
        Math.ceil((date - Date.now()) / 1000)
      );
    }
  }

  return DEFAULT_COOLDOWN;
}

function createRateLimitError(seconds) {
  const error = new Error(
    "API-Football rate limit reached. Please try again later."
  );

  error.rateLimit = true;
  error.retryAfter = seconds;

  return error;
}

// One request controller for this research operation.
function createRequestController() {
  let lastRequestAt = 0;

  return async function request(env, path) {

    // Check the GLOBAL cooldown before every API request.
    const remaining = await getApiCooldown(env);

    if (remaining > 0) {
      throw createRateLimitError(remaining);
    }

    // Maintain the existing 15-second request gap.
    const elapsed = Date.now() - lastRequestAt;

    const wait = Math.max(
      0,
      REQUEST_GAP - elapsed
    );

    if (wait > 0) {
      await sleep(wait);
    }

    // Check again after waiting.
    const remainingAfterWait = await getApiCooldown(env);

    if (remainingAfterWait > 0) {
      throw createRateLimitError(remainingAfterWait);
    }

    lastRequestAt = Date.now();

    const response = await fetch(
      `${API_BASE}${path}`,
      {
        headers: {
          "x-apisports-key": env.API_FOOTBALL_KEY
        }
      }
    );

    let data;

    try {
      data = await response.json();
    } catch {
      throw new Error(
        "API-Football returned an invalid response."
      );
    }

    const apiErrorText = JSON.stringify(
      data.errors || {}
    );

    // Detect and save provider rate limits.
    if (
      response.status === 429 ||
      isRateLimitMessage(apiErrorText)
    ) {
      const retrySeconds = getRetrySeconds(response);

      try {
        await saveApiCooldown(env, retrySeconds);
      } catch (dbError) {
        console.error(
          "Could not save API cooldown:",
          dbError
        );
      }

      throw createRateLimitError(retrySeconds);
    }

    if (!response.ok) {
      throw new Error(
        `API-Football request failed (${response.status}).`
      );
    }

    if (hasApiErrors(data.errors)) {
      throw new Error(apiErrorText);
    }

    return Array.isArray(data.response)
      ? data.response
      : [];
  };
}

async function getFixture(requestApi, env, fixtureId) {
  const fixtures = await requestApi(
    env,
    `/fixtures?id=${encodeURIComponent(fixtureId)}`
  );

  return fixtures[0] || null;
}

async function getLastMatches(requestApi, env, teamId) {
  return requestApi(
    env,
    `/fixtures?team=${encodeURIComponent(teamId)}&last=10&status=FT`
  );
}

function buildTeamHistory(team, matches) {
  const teamId = Number(team.id);

  const completed = matches
    .filter(match => {
      const status = match.fixture?.status?.short;

      return (
        ["FT", "AET", "PEN"].includes(status) &&
        match.fixture?.id &&
        (
          Number(match.teams?.home?.id) === teamId ||
          Number(match.teams?.away?.id) === teamId
        )
      );
    })
    .sort((a, b) =>
      new Date(b.fixture.date) - new Date(a.fixture.date)
    )
    .slice(0, 10);

  const results = completed.map(match => {
    const isHome =
      Number(match.teams.home.id) === teamId;

    const goalsFor = Number(
      isHome
        ? match.goals?.home
        : match.goals?.away
    );

    const goalsAgainst = Number(
      isHome
        ? match.goals?.away
        : match.goals?.home
    );

    const opponent = isHome
      ? match.teams.away.name
      : match.teams.home.name;

    let result = "DRAW";

    if (goalsFor > goalsAgainst) result = "WIN";
    if (goalsFor < goalsAgainst) result = "LOSS";

    return {
      fixtureId: match.fixture.id,
      date: match.fixture.date,
      competition: match.league?.name || "Unknown",
      opponent,
      venue: isHome ? "HOME" : "AWAY",
      goalsFor,
      goalsAgainst,
      result,
      cleanSheet: goalsAgainst === 0,
      bothTeamsScored: goalsFor > 0 && goalsAgainst > 0,
      over15: goalsFor + goalsAgainst > 1,
      over25: goalsFor + goalsAgainst > 2,
      under25: goalsFor + goalsAgainst < 3
    };
  });

  const homeMatches = results.filter(
    match => match.venue === "HOME"
  );

  const awayMatches = results.filter(
    match => match.venue === "AWAY"
  );

  return {
    teamId,
    team: team.name,
    matchesPlayed: results.length,

    overall: {
      wins: results.filter(m => m.result === "WIN").length,
      draws: results.filter(m => m.result === "DRAW").length,
      losses: results.filter(m => m.result === "LOSS").length,
      goalsScored: results.reduce((s, m) => s + m.goalsFor, 0),
      goalsConceded: results.reduce((s, m) => s + m.goalsAgainst, 0),
      averageGoalsScored: average(results.map(m => m.goalsFor)),
      averageGoalsConceded: average(results.map(m => m.goalsAgainst)),
      cleanSheets: results.filter(m => m.cleanSheet).length,
      bothTeamsScored: results.filter(m => m.bothTeamsScored).length,
      over15: results.filter(m => m.over15).length,
      over25: results.filter(m => m.over25).length,
      under25: results.filter(m => m.under25).length
    },

    homePerformance: {
      matches: homeMatches.length,
      wins: homeMatches.filter(m => m.result === "WIN").length,
      draws: homeMatches.filter(m => m.result === "DRAW").length,
      losses: homeMatches.filter(m => m.result === "LOSS").length,
      averageGoalsScored: average(homeMatches.map(m => m.goalsFor)),
      averageGoalsConceded: average(homeMatches.map(m => m.goalsAgainst))
    },

    awayPerformance: {
      matches: awayMatches.length,
      wins: awayMatches.filter(m => m.result === "WIN").length,
      draws: awayMatches.filter(m => m.result === "DRAW").length,
      losses: awayMatches.filter(m => m.result === "LOSS").length,
      averageGoalsScored: average(awayMatches.map(m => m.goalsFor)),
      averageGoalsConceded: average(awayMatches.map(m => m.goalsAgainst))
    },

    lastMatches: results
  };
}

export async function onRequest(context) {
  const { request, env } = context;

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Methods": "GET, OPTIONS"
      }
    });
  }

  if (request.method !== "GET") {
    return json({
      success: false,
      error: "GET requests only."
    }, 405);
  }

  try {
    const access = await requirePremium(request, env);

    if (!access.allowed) {
      return json({
        success: false,
        error: access.error || "Premium access is required.",
        login_required: access.status === 401,
        subscription_required: access.status === 403
      }, access.status || 403);
    }

    if (!env.API_FOOTBALL_KEY) {
      return json({
        success: false,
        error: "API-Football key is missing."
      }, 500);
    }

    if (!env.DB) {
      return json({
        success: false,
        error: "D1 database binding DB is missing."
      }, 500);
    }

    const url = new URL(request.url);

    const fixtureId = url.searchParams.get("fixture");
    const section = url.searchParams.get("section");

    if (!fixtureId || !/^\d+$/.test(fixtureId)) {
      return json({
        success: false,
        error: "A valid fixture ID is required."
      }, 400);
    }

    if (!ALLOWED_SECTIONS.includes(section)) {
      return json({
        success: false,
        error: "Invalid research section."
      }, 400);
    }

    // First reuse existing cached research.
    const cache = caches.default;

    const cacheUrl = new URL(
      "/api/research",
      url.origin
    );

    cacheUrl.searchParams.set("fixture", fixtureId);
    cacheUrl.searchParams.set("section", section);

    const cacheKey = new Request(
      cacheUrl.toString()
    );

    const cached = await cache.match(cacheKey);

    if (cached) {
      const result = await cached.json();

      return json({
        ...result,
        reused: true
      });
    }

    // Check global cooldown before starting research.
    const remaining = await getApiCooldown(env);

    if (remaining > 0) {
      throw createRateLimitError(remaining);
    }

    const requestApi = createRequestController();

    let result;

    if (section === "history") {

      const fixture = await getFixture(
        requestApi,
        env,
        fixtureId
      );

      if (!fixture) {
        return json({
          success: false,
          error: "The requested fixture was not found."
        }, 404);
      }

      const home = fixture.teams?.home;
      const away = fixture.teams?.away;

      if (!home?.id || !away?.id) {
        return json({
          success: false,
          error: "Team information is missing from the fixture."
        }, 502);
      }

      const homeMatches = await getLastMatches(
        requestApi,
        env,
        home.id
      );

      const awayMatches = await getLastMatches(
        requestApi,
        env,
        away.id
      );

      const homeHistory = buildTeamHistory(
        home,
        homeMatches
      );

      const awayHistory = buildTeamHistory(
        away,
        awayMatches
      );

      result = {
        success: true,
        fixture: fixtureId,
        section: "history",

        upcomingMatch: {
          home: home.name,
          away: away.name,
          competition: fixture.league?.name,
          date: fixture.fixture?.date
        },

        research: {
          history: {
            home: homeHistory,
            away: awayHistory
          }
        },

        updatedAt: new Date().toISOString(),
        cachedFor: CACHE_TIMES.history
      };

    } else {

      const paths = {
        fixture: `/fixtures?id=${fixtureId}`,
        statistics: `/fixtures/statistics?fixture=${fixtureId}`,
        events: `/fixtures/events?fixture=${fixtureId}`,
        lineups: `/fixtures/lineups?fixture=${fixtureId}`,
        injuries: `/injuries?fixture=${fixtureId}`
      };

      const data = await requestApi(
        env,
        paths[section]
      );

      result = {
        success: true,
        fixture: fixtureId,
        section,

        research: {
          [section]: data
        },

        updatedAt: new Date().toISOString(),
        cachedFor: CACHE_TIMES[section]
      };
    }

    // Save successful research.
    await cache.put(
      cacheKey,
      new Response(JSON.stringify(result), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control":
            `public, max-age=${CACHE_TIMES[section]}`
        }
      })
    );

    return json(result);

  } catch (error) {

    if (error.rateLimit) {
      return json({
        success: false,
        rateLimit: true,
        retryAfter: error.retryAfter || DEFAULT_COOLDOWN,
        error: error.message
      }, 429, {
        "Retry-After": String(
          error.retryAfter || DEFAULT_COOLDOWN
        )
      });
    }

    console.error("Deep Research error:", error);

    return json({
      success: false,
      error: error.message || "Research request failed."
    }, 500);
  }
}
