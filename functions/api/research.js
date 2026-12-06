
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
const SPORT_API_BASE = "https://sportapi.ai/api";

const REQUEST_GAP = 15000;
const COOLDOWN_SERVICE = "api-football";
const SPORTAPI_SERVICE = "sportapi";
const DEFAULT_COOLDOWN = 3600;
const RECENT_MATCH_LIMIT = 5;
const SPORTAPI_CONCURRENCY = 3;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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

function getErrorMessage(error) {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string") return error;
  return "An unexpected error occurred.";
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
  if (typeof errors === "object") return Object.keys(errors).length > 0;
  return Boolean(errors);
}

function formatApiErrors(errors) {
  if (!errors) return "Unknown API error.";
  if (typeof errors === "string") return errors;
  if (Array.isArray(errors)) return errors.map(String).join("; ");

  if (typeof errors === "object") {
    return Object.entries(errors)
      .map(([key, value]) =>
        `${key}: ${
          typeof value === "string"
            ? value
            : JSON.stringify(value)
        }`
      )
      .join("; ");
  }

  return String(errors);
}

function isRateLimitMessage(message) {
  return /rate.?limit|too many requests|requests per minute|requests per day|quota exceeded|limit reached/i
    .test(String(message || ""));
}

async function getCooldown(env, service) {
  if (!env.DB) {
    throw new Error("D1 database binding DB is missing.");
  }

  try {
    const row = await env.DB.prepare(
      "SELECT blocked_until FROM api_cooldowns WHERE service = ?"
    ).bind(service).first();

    if (!row) return 0;

    return Math.max(
      0,
      Number(row.blocked_until) - Math.floor(Date.now() / 1000)
    );
  } catch (error) {
    throw new Error(
      `Could not read ${service} cooldown from D1: ${getErrorMessage(error)}`
    );
  }
}

async function saveCooldown(env, service, seconds) {
  if (!env.DB) {
    throw new Error("D1 database binding DB is missing.");
  }

  const now = Math.floor(Date.now() / 1000);

  const duration = Math.min(
    86400,
    Math.max(60, Number(seconds) || DEFAULT_COOLDOWN)
  );

  const blockedUntil = now + duration;

  try {
    await env.DB.prepare(`
      INSERT INTO api_cooldowns (service, blocked_until, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(service) DO UPDATE SET
        blocked_until = MAX(
          api_cooldowns.blocked_until,
          excluded.blocked_until
        ),
        updated_at = excluded.updated_at
    `).bind(service, blockedUntil, now).run();

    return duration;
  } catch (error) {
    throw new Error(
      `Could not save ${service} cooldown: ${getErrorMessage(error)}`
    );
  }
}

function getRetrySeconds(response) {
  const header = response.headers.get("Retry-After");

  if (header) {
    const seconds = Number(header);

    if (Number.isFinite(seconds) && seconds > 0) {
      return seconds;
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

function createRateLimitError(
  seconds,
  provider = "API-Football"
) {
  const error = new Error(
    `${provider} rate limit reached. Try again in ${seconds} seconds.`
  );

  error.rateLimit = true;
  error.retryAfter = seconds;
  error.provider = provider;

  return error;
}

/* API-FOOTBALL REQUEST CONTROLLER */

function createRequestController() {
  let lastRequestAt = 0;

  return async function requestApi(env, path) {
    if (!env.API_FOOTBALL_KEY) {
      throw new Error(
        "API_FOOTBALL_KEY is missing from Cloudflare environment secrets."
      );
    }

    const remaining = await getCooldown(
      env,
      COOLDOWN_SERVICE
    );

    if (remaining > 0) {
      throw createRateLimitError(remaining);
    }

    const elapsed = Date.now() - lastRequestAt;
    const wait = Math.max(0, REQUEST_GAP - elapsed);

    if (wait > 0) await sleep(wait);

    const remainingAfterWait = await getCooldown(
      env,
      COOLDOWN_SERVICE
    );

    if (remainingAfterWait > 0) {
      throw createRateLimitError(remainingAfterWait);
    }

    lastRequestAt = Date.now();

    let response;

    try {
      response = await fetch(`${API_BASE}${path}`, {
        headers: {
          "x-apisports-key": env.API_FOOTBALL_KEY
        }
      });
    } catch (error) {
      throw new Error(
        `Could not connect to API-Football: ${getErrorMessage(error)}`
      );
    }

    let data;

    try {
      data = await response.json();
    } catch {
      throw new Error(
        `API-Football returned invalid JSON (HTTP ${response.status}).`
      );
    }

    const errorText = formatApiErrors(data.errors);

    if (
      response.status === 429 ||
      isRateLimitMessage(errorText)
    ) {
      const seconds = getRetrySeconds(response);

      try {
        await saveCooldown(
          env,
          COOLDOWN_SERVICE,
          seconds
        );
      } catch (error) {
        console.error(
          "Could not save API-Football cooldown:",
          getErrorMessage(error)
        );
      }

      throw createRateLimitError(seconds);
    }

    if (!response.ok) {
      throw new Error(
        `API-Football request failed with HTTP ${response.status}: ${errorText}`
      );
    }

    if (hasApiErrors(data.errors)) {
      throw new Error(
        `API-Football API error: ${errorText}`
      );
    }

    return Array.isArray(data.response)
      ? data.response
      : [];
  };
}

/* API-FOOTBALL HISTORY NORMALIZATION */

function buildTeamHistory(team, matches) {
  const teamId = Number(team.id);

  const completed = matches
    .filter(match => {
      const status = String(
        match.fixture?.status?.short || ""
      ).toUpperCase();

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
    .slice(0, RECENT_MATCH_LIMIT);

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

/* SPORTAPI REQUESTS */

async function sportApiRequest(env, path) {
  if (!env.SPORTAPI_KEY) {
    throw new Error(
      "SPORTAPI_KEY is missing from Cloudflare environment secrets."
    );
  }

  const remaining = await getCooldown(
    env,
    SPORTAPI_SERVICE
  );

  if (remaining > 0) {
    throw createRateLimitError(
      remaining,
      "SportAPI"
    );
  }

  let response;

  try {
    response = await fetch(
      `${SPORT_API_BASE}${path}`,
      {
        headers: {
          "X-Api-Key": env.SPORTAPI_KEY,
          "Accept": "application/json"
        }
      }
    );
  } catch (error) {
    throw new Error(
      `Could not connect to SportAPI: ${getErrorMessage(error)}`
    );
  }

  let data;

  try {
    data = await response.json();
  } catch {
    throw new Error(
      `SportAPI returned invalid JSON (HTTP ${response.status}).`
    );
  }

  const providerMessage =
    data.message || data.error || "";

  if (
    response.status === 429 ||
    isRateLimitMessage(providerMessage)
  ) {
    const seconds = getRetrySeconds(response);

    try {
      await saveCooldown(
        env,
        SPORTAPI_SERVICE,
        seconds
      );
    } catch (error) {
      console.error(
        "Could not save SportAPI cooldown:",
        getErrorMessage(error)
      );
    }

    throw createRateLimitError(
      seconds,
      "SportAPI"
    );
  }

  if (!response.ok || data.success === false) {
    throw new Error(
      `SportAPI error (HTTP ${response.status}): ${
        providerMessage ||
        "The provider rejected the request."
      }`
    );
  }

  return data;
}

function getSportTeams(fixture) {
  return {
    home:
      fixture.home_team ||
      fixture.home?.name ||
      "Home",

    away:
      fixture.away_team ||
      fixture.away?.name ||
      "Away"
  };
}

function getSportTeamIds(fixture) {
  return {
    home:
      fixture.home_id ||
      fixture.home?.id ||
      fixture.home_team_id ||
      null,

    away:
      fixture.away_id ||
      fixture.away?.id ||
      fixture.away_team_id ||
      null
  };
}

function normalizeSportFixture(fixture) {
  const teams = getSportTeams(fixture);
  const ids = getSportTeamIds(fixture);

  const date =
    fixture.kickoff_utc ||
    fixture.datetime ||
    fixture.date ||
    null;

  const timestamp = date
    ? Math.floor(new Date(date).getTime() / 1000)
    : null;

  return {
    fixture: {
      id: fixture.id,
      date,
      timestamp,
      status: {
        short: fixture.status || "NS",
        long: fixture.status || "Unavailable",
        elapsed: null
      },
      venue: {
        name: fixture.venue_name || null,
        city: fixture.venue_city || null
      }
    },

    league: {
      id: fixture.league_id || null,
      name: fixture.league_name || "Unknown",
      country: fixture.country || "",
      logo: null,
      flag: null,
      season: null,
      round: null
    },

    teams: {
      home: {
        id: ids.home,
        name: teams.home
      },
      away: {
        id: ids.away,
        name: teams.away
      }
    },

    goals: {
      home: fixture.home_score ?? null,
      away: fixture.away_score ?? null
    },

    score: {
      halftime: {
        home: null,
        away: null
      },
      fulltime: {
        home: fixture.home_score ?? null,
        away: fixture.away_score ?? null
      }
    }
  };
}

function sportMatchDate(match) {
  return (
    match.kickoff_utc ||
    match.datetime ||
    match.date ||
    null
  );
}

function sportMatchId(match) {
  return (
    match.id ||
    match.fixture_id ||
    match.fixture?.id ||
    null
  );
}

function sportMatchHomeId(match) {
  return (
    match.home_id ||
    match.home?.id ||
    match.home_team_id ||
    match.teams?.home?.id ||
    null
  );
}

function sportMatchAwayId(match) {
  return (
    match.away_id ||
    match.away?.id ||
    match.away_team_id ||
    match.teams?.away?.id ||
    null
  );
}

function sportMatchHomeName(match) {
  return (
    match.home_team ||
    match.home?.name ||
    match.teams?.home?.name ||
    "Unknown"
  );
}

function sportMatchAwayName(match) {
  return (
    match.away_team ||
    match.away?.name ||
    match.teams?.away?.name ||
    "Unknown"
  );
}

function sportMatchHomeScore(match) {
  return (
    match.home_score ??
    match.scores?.home ??
    match.score?.home ??
    match.goals?.home ??
    null
  );
}

function sportMatchAwayScore(match) {
  return (
    match.away_score ??
    match.scores?.away ??
    match.score?.away ??
    match.goals?.away ??
    null
  );
}

function isSportMatchCompleted(match) {
  const status = String(
    match.status?.short ||
    match.status ||
    match.fixture?.status?.short ||
    ""
  ).toUpperCase().trim();

  const finishedStatuses = [
    "FT",
    "AET",
    "PEN",
    "FINISHED",
    "FULL TIME",
    "FULL_TIME"
  ];

  const homeScore = sportMatchHomeScore(match);
  const awayScore = sportMatchAwayScore(match);

  return (
    finishedStatuses.includes(status) &&
    homeScore !== null &&
    homeScore !== undefined &&
    awayScore !== null &&
    awayScore !== undefined &&
    Number.isFinite(Number(homeScore)) &&
    Number.isFinite(Number(awayScore))
  );
}

function extractSportMatches(result) {
  const candidates = [
    result.matches,
    result.data?.matches,
    result.data?.team?.matches,
    result.team?.matches,
    result.results,
    result.data?.results,
    result.data
  ];

  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }

  return [];
}

function extractSportTeam(result, teamId, teamName) {
  const team =
    result.team ||
    result.data?.team ||
    result.data ||
    {};

  return {
    id: teamId,
    name:
      team.name ||
      team.team_name ||
      teamName
  };
}

/*
 * Retrieve the five most recent completed matches
 * for one team. Scheduled and unfinished matches
 * are excluded.
 */

async function getSportTeamMatches(
  env,
  teamId,
  teamName
) {
  if (!teamId) {
    throw new Error(
      `SportAPI did not provide an ID for ${teamName}.`
    );
  }

  const result = await sportApiRequest(
    env,
    `/teams/${encodeURIComponent(teamId)}`
  );

  const team = extractSportTeam(
    result,
    teamId,
    teamName
  );

  const matches = extractSportMatches(result)
    .filter(match => {
      const homeId = Number(sportMatchHomeId(match));
      const awayId = Number(sportMatchAwayId(match));
      const wantedId = Number(teamId);

      return (
        isSportMatchCompleted(match) &&
        sportMatchId(match) &&
        (
          homeId === wantedId ||
          awayId === wantedId
        )
      );
    })
    .sort((a, b) => {
      const dateA = new Date(sportMatchDate(a) || 0).getTime();
      const dateB = new Date(sportMatchDate(b) || 0).getTime();

      return dateB - dateA;
    })
    .slice(0, RECENT_MATCH_LIMIT);

  return {
    team,
    matches
  };
}

/* SPORTAPI HISTORY NORMALIZATION */

function buildSportTeamHistory(team, matches) {
  const teamId = Number(team.id);

  const completed = (Array.isArray(matches) ? matches : [])
    .filter(match => {
      const homeId = Number(sportMatchHomeId(match));
      const awayId = Number(sportMatchAwayId(match));

      return (
        isSportMatchCompleted(match) &&
        sportMatchId(match) &&
        (
          homeId === teamId ||
          awayId === teamId
        )
      );
    })
    .sort((a, b) => {
      const dateA = new Date(sportMatchDate(a) || 0).getTime();
      const dateB = new Date(sportMatchDate(b) || 0).getTime();

      return dateB - dateA;
    })
    .slice(0, RECENT_MATCH_LIMIT);

  const results = completed.map(match => {
    const isHome =
      Number(sportMatchHomeId(match)) === teamId;

    const goalsFor = Number(
      isHome
        ? sportMatchHomeScore(match)
        : sportMatchAwayScore(match)
    );

    const goalsAgainst = Number(
      isHome
        ? sportMatchAwayScore(match)
        : sportMatchHomeScore(match)
    );

    let result = "DRAW";

    if (goalsFor > goalsAgainst) result = "WIN";
    if (goalsFor < goalsAgainst) result = "LOSS";

    return {
      fixtureId: sportMatchId(match),
      date: sportMatchDate(match),
      competition:
        match.league_name ||
        match.league?.name ||
        "Unknown",

      opponent: isHome
        ? sportMatchAwayName(match)
        : sportMatchHomeName(match),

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

/* SPORTAPI FIXTURE AND DATA NORMALIZATION */

async function getSportFixture(env, id) {
  const result = await sportApiRequest(
    env,
    `/fixtures/${encodeURIComponent(id)}`
  );

  const fixture =
    result.fixture ||
    result.data?.fixture ||
    result.data;

  if (!fixture || typeof fixture !== "object") {
    throw new Error(
      "SportAPI fixture details were not found."
    );
  }

  return fixture;
}

function normalizeSportStats(data, fixture) {
  if (data.available === false || !data.data) {
    return [];
  }

  const teams = getSportTeams(fixture);
  const output = [];

  for (const side of ["home", "away"]) {
    const stats = data.data[side];

    if (
      !stats ||
      typeof stats !== "object" ||
      Array.isArray(stats)
    ) {
      continue;
    }

    const statistics = Object.entries(stats).map(
      ([type, value]) => ({
        type: type.replace(/_/g, " "),
        value
      })
    );

    if (!statistics.length) continue;

    output.push({
      team: {
        name: teams[side]
      },
      statistics
    });
  }

  return output;
}

function normalizeSportEvents(data, fixture) {
  if (data.available === false) return [];

  const teams = getSportTeams(fixture);

  const rawEvents = Array.isArray(data.data)
    ? data.data
    : Array.isArray(data.data?.events)
      ? data.data.events
      : [];

  return rawEvents.map(event => {
    const side = String(
      event.team_side || ""
    ).toLowerCase();

    return {
      time: {
        elapsed: event.minute ?? event.time?.elapsed ?? null,
        extra: event.extra_minute ?? null
      },

      team: {
        name:
          side === "home"
            ? teams.home
            : side === "away"
              ? teams.away
              : event.team?.name || "Unknown"
      },

      player: {
        name:
          event.player_name ||
          event.player?.name ||
          event.player ||
          "Unknown"
      },

      assist: {
        name:
          event.assist_name ||
          event.assist?.name ||
          null
      },

      type:
        event.event_type ||
        event.type ||
        "Event",

      detail:
        event.extra_info ||
        event.detail ||
        event.event_type ||
        "Match event"
    };
  });
}

function normalizeSportLineups(data, fixture) {
  if (data.available === false || !data.data) {
    return [];
  }

  const teams = getSportTeams(fixture);
  const output = [];

  const players = list =>
    (Array.isArray(list) ? list : []).map(item => ({
      player: {
        name:
          typeof item === "string"
            ? item
            : item.player_name ||
              item.name ||
              item.player?.name ||
              "Unknown"
      }
    }));

  for (const side of ["home", "away"]) {
    const lineup = data.data[side] || {};

    const starters = players(
      lineup.starters ||
      lineup.startXI ||
      lineup.starting_xi
    );

    const substitutes = players(
      lineup.subs ||
      lineup.substitutes
    );

    // Do not report an empty lineup as available data.
    if (
      starters.length === 0 &&
      substitutes.length === 0
    ) {
      continue;
    }

    output.push({
      team: {
        name: teams[side]
      },

      formation:
        lineup.formation ||
        "Unavailable",

      coach: {
        name:
          lineup.coach?.name ||
          lineup.coach ||
          "Unavailable"
      },

      startXI: starters,
      substitutes
    });
  }

  return output;
}

/*
 * Run tasks with a small concurrency limit.
 * This avoids sending a large burst of requests
 * to SportAPI at the same time.
 */

async function runWithConcurrency(
  items,
  limit,
  task
) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const index = nextIndex++;

      if (index >= items.length) return;

      try {
        results[index] = {
          status: "fulfilled",
          value: await task(items[index], index)
        };
      } catch (error) {
        results[index] = {
          status: "rejected",
          reason: error
        };
      }
    }
  }

  const workerCount = Math.min(
    Math.max(1, limit),
    items.length
  );

  await Promise.all(
    Array.from(
      { length: workerCount },
      () => worker()
    )
  );

  return results;
}

/*
 * Main SportAPI research.
 *
 * Statistics, events and lineups are collected
 * from completed past matches, not the upcoming
 * match being analysed.
 */

async function runSportResearch(
  env,
  fixtureId,
  section
) {
  const id = fixtureId.replace(/^sportapi:/, "");

  const fixture = await getSportFixture(env, id);

  if (section === "fixture") {
    return [
      normalizeSportFixture(fixture)
    ];
  }

  if (section === "injuries") {
    return [];
  }

  const teams = getSportTeams(fixture);
  const teamIds = getSportTeamIds(fixture);

  if (
    !teamIds.home ||
    !teamIds.away
  ) {
    throw new Error(
      "SportAPI did not provide both team IDs. Historical research cannot continue."
    );
  }

  if (
    !["history", "statistics", "events", "lineups"].includes(section)
  ) {
    return [];
  }

  /*
   * Get five completed matches for each team.
   */

  const [homeData, awayData] = await Promise.all([
    getSportTeamMatches(
      env,
      teamIds.home,
      teams.home
    ),

    getSportTeamMatches(
      env,
      teamIds.away,
      teams.away
    )
  ]);

  /*
   * Historical form.
   */

  if (section === "history") {
    return {
      upcomingMatch: {
        home: teams.home,
        away: teams.away,
        competition:
          fixture.league_name ||
          fixture.league?.name ||
          "Unknown",
        date:
          fixture.kickoff_utc ||
          fixture.datetime ||
          fixture.date ||
          null
      },

      history: {
        home: buildSportTeamHistory(
          homeData.team,
          homeData.matches
        ),

        away: buildSportTeamHistory(
          awayData.team,
          awayData.matches
        )
      }
    };
  }

  /*
   * Combine both teams' matches and remove duplicates.
   */

  const allMatches = [
    ...homeData.matches,
    ...awayData.matches
  ];

  const uniqueMatches = [
    ...new Map(
      allMatches.map(match => [
        String(sportMatchId(match)),
        match
      ])
    ).values()
  ].sort((a, b) => {
    const dateA = new Date(sportMatchDate(a) || 0).getTime();
    const dateB = new Date(sportMatchDate(b) || 0).getTime();

    return dateB - dateA;
  });

  if (!uniqueMatches.length) {
    return [];
  }

  /*
   * Retrieve the requested information from
   * every available past match.
   */

  const results = await runWithConcurrency(
    uniqueMatches,
    SPORTAPI_CONCURRENCY,
    async match => {
      const matchId = sportMatchId(match);

      const pastFixture = {
        id: matchId,

        home_team: sportMatchHomeName(match),
        away_team: sportMatchAwayName(match),

        home_id: sportMatchHomeId(match),
        away_id: sportMatchAwayId(match),

        home_score: sportMatchHomeScore(match),
        away_score: sportMatchAwayScore(match),

        league_name:
          match.league_name ||
          match.league?.name ||
          "Unknown",

        kickoff_utc: sportMatchDate(match),
        date: sportMatchDate(match),
        status: match.status
      };

      const encodedId = encodeURIComponent(matchId);

      let response;

      if (section === "statistics") {
        response = await sportApiRequest(
          env,
          `/fixtures/${encodedId}/stats`
        );

        return normalizeSportStats(
          response,
          pastFixture
        ).map(item => ({
          ...item,

          fixtureId: matchId,
          matchDate: pastFixture.kickoff_utc,

          opponent:
            item.team.name === pastFixture.home_team
              ? pastFixture.away_team
              : pastFixture.home_team,

          score:
            `${pastFixture.home_score}-${pastFixture.away_score}`,

          competition: pastFixture.league_name
        }));
      }

      if (section === "events") {
        response = await sportApiRequest(
          env,
          `/fixtures/${encodedId}/events`
        );

        return normalizeSportEvents(
          response,
          pastFixture
        ).map(event => ({
          ...event,

          fixtureId: matchId,
          matchDate: pastFixture.kickoff_utc,

          score:
            `${pastFixture.home_score}-${pastFixture.away_score}`,

          competition: pastFixture.league_name,
          homeTeam: pastFixture.home_team,
          awayTeam: pastFixture.away_team
        }));
      }

      if (section === "lineups") {
        response = await sportApiRequest(
          env,
          `/fixtures/${encodedId}/lineups`
        );

        return normalizeSportLineups(
          response,
          pastFixture
        ).map(item => ({
          ...item,

          fixtureId: matchId,
          matchDate: pastFixture.kickoff_utc,

          score:
            `${pastFixture.home_score}-${pastFixture.away_score}`,

          competition: pastFixture.league_name
        }));
      }

      return [];
    }
  );

  const output = [];

  for (const result of results) {
    if (result.status === "fulfilled") {
      output.push(...result.value);
    } else {
      console.warn(
        `SportAPI ${section} request failed for a past match:`,
        getErrorMessage(result.reason)
      );
    }
  }

  return output;
}

/* API-FOOTBALL RESEARCH */

async function runApiFootballResearch(
  env,
  fixtureId,
  section
) {
  const requestApi = createRequestController();

  if (section === "history") {
    const fixtures = await requestApi(
      env,
      `/fixtures?id=${encodeURIComponent(fixtureId)}`
    );

    const fixture = fixtures[0];

    if (!fixture) {
      throw new Error(
        "The requested fixture was not found on API-Football."
      );
    }

    const home = fixture.teams?.home;
    const away = fixture.teams?.away;

    if (!home?.id || !away?.id) {
      throw new Error(
        "Home or away team information is missing."
      );
    }

    const homeMatches = await requestApi(
      env,
      `/fixtures?team=${encodeURIComponent(home.id)}&last=${RECENT_MATCH_LIMIT}&status=FT`
    );

    const awayMatches = await requestApi(
      env,
      `/fixtures?team=${encodeURIComponent(away.id)}&last=${RECENT_MATCH_LIMIT}&status=FT`
    );

    return {
      upcomingMatch: {
        home: home.name,
        away: away.name,
        competition: fixture.league?.name,
        date: fixture.fixture?.date
      },

      history: {
        home: buildTeamHistory(home, homeMatches),
        away: buildTeamHistory(away, awayMatches)
      }
    };
  }

  const paths = {
    fixture:
      `/fixtures?id=${encodeURIComponent(fixtureId)}`,

    statistics:
      `/fixtures/statistics?fixture=${encodeURIComponent(fixtureId)}`,

    events:
      `/fixtures/events?fixture=${encodeURIComponent(fixtureId)}`,

    lineups:
      `/fixtures/lineups?fixture=${encodeURIComponent(fixtureId)}`,

    injuries:
      `/injuries?fixture=${encodeURIComponent(fixtureId)}`
  };

  return requestApi(
    env,
    paths[section]
  );
}

/* MATCH API-FOOTBALL FIXTURE TO SPORTAPI */

function normalizeTeamName(value = "") {
  return String(value)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\b(fc|cf|sc|afc|club)\b/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function sameTeamName(a, b) {
  const first = normalizeTeamName(a);
  const second = normalizeTeamName(b);

  return Boolean(
    first &&
    second &&
    (
      first === second ||
      first.includes(second) ||
      second.includes(first)
    )
  );
}

async function getSavedFixtureFromD1(
  env,
  fixtureId
) {
  if (!env.DB) return null;

  try {
    const row = await env.DB.prepare(`
      SELECT fixture_json
      FROM research_fixture_store
      WHERE fixture_id = ?
      LIMIT 1
    `).bind(String(fixtureId)).first();

    if (!row?.fixture_json) return null;

    const saved = JSON.parse(row.fixture_json);

    if (
      saved?.teams?.home?.name &&
      saved?.teams?.away?.name
    ) {
      return saved;
    }

    if (saved?.research?.fixture?.[0]) {
      return saved.research.fixture[0];
    }

    if (saved?.fixture?.[0]?.teams?.home?.name) {
      return saved.fixture[0];
    }

    console.warn(
      "Saved D1 fixture has an unexpected structure."
    );

    return null;
  } catch (error) {
    console.error(
      "Could not read saved fixture from D1:",
      getErrorMessage(error)
    );

    return null;
  }
}

async function getSavedFixtureFromCache(
  cache,
  origin,
  fixtureId
) {
  try {
    const fixtureUrl = new URL(
      "/api/research",
      origin
    );

    fixtureUrl.searchParams.set(
      "fixture",
      fixtureId
    );

    fixtureUrl.searchParams.set(
      "section",
      "fixture"
    );

    const saved = await cache.match(
      new Request(fixtureUrl.toString())
    );

    if (!saved) return null;

    const savedData = await saved.json();

    return savedData.research?.fixture?.[0] || null;
  } catch (error) {
    console.error(
      "Could not read saved fixture from cache:",
      getErrorMessage(error)
    );

    return null;
  }
}

async function findSportFixtureForBackup(
  env,
  cache,
  origin,
  fixtureId
) {
  const fixture =
    await getSavedFixtureFromD1(env, fixtureId) ||
    await getSavedFixtureFromCache(
      cache,
      origin,
      fixtureId
    );

  if (!fixture) {
    throw new Error(
      "Saved fixture details were not found in D1 or cache. Open the match again to save its fixture details, then retry."
    );
  }

  const home = fixture.teams?.home?.name;
  const away = fixture.teams?.away?.name;
  const competition = fixture.league?.name || "";
  const rawDate = fixture.fixture?.date;

  const date = rawDate
    ? String(rawDate).slice(0, 10)
    : "";

  if (!home || !away || !date) {
    throw new Error(
      "Saved fixture is missing team names or match date."
    );
  }

  const result = await sportApiRequest(
    env,
    `/fixtures/date/${encodeURIComponent(date)}`
  );

  const fixtures = Array.isArray(result.data)
    ? result.data
    : Array.isArray(result.data?.fixtures)
      ? result.data.fixtures
      : [];

  const candidates = fixtures.filter(item => {
    const sportHome =
      item.home_team ||
      item.home?.name ||
      "";

    const sportAway =
      item.away_team ||
      item.away?.name ||
      "";

    const sportCompetition =
      item.league_name ||
      item.league?.name ||
      "";

    return (
      sameTeamName(home, sportHome) &&
      sameTeamName(away, sportAway) &&
      (
        !competition ||
        !sportCompetition ||
        sameTeamName(competition, sportCompetition)
      )
    );
  });

  if (candidates.length === 0) {
    throw new Error(
      "SportAPI could not find the same fixture."
    );
  }

  if (candidates.length > 1) {
    throw new Error(
      "SportAPI found multiple possible fixtures."
    );
  }

  if (!sportMatchId(candidates[0])) {
    throw new Error(
      "SportAPI found the match but did not return a fixture ID."
    );
  }

  return candidates[0];
}

/* CACHE */

async function readCache(cache, key) {
  try {
    const cached = await cache.match(key);

    if (!cached) return null;

    return await cached.json();
  } catch (error) {
    console.error(
      "Deep Research cache read failed:",
      getErrorMessage(error)
    );

    return null;
  }
}

async function writeCache(
  cache,
  key,
  data,
  seconds
) {
  try {
    await cache.put(
      key,
      new Response(
        JSON.stringify(data),
        {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": `public, max-age=${seconds}`
          }
        }
      )
    );
  } catch (error) {
    console.error(
      "Deep Research cache save failed:",
      getErrorMessage(error)
    );
  }
}

/* MAIN REQUEST HANDLER */

export async function onRequest(context) {
  const { request, env } = context;

  const reference = crypto.randomUUID();

  let currentSection = "unknown";
  let currentProvider = "unknown";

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
      error: "GET requests only.",
      reference
    }, 405);
  }

  try {
    const access = await requirePremium(
      request,
      env
    );

    if (!access.allowed) {
      return json({
        success: false,
        error:
          access.error ||
          "Premium access required.",
        reference
      }, access.status || 403);
    }

    if (!env.DB) {
      throw new Error(
        "D1 database binding DB is missing. Check your Cloudflare Pages settings."
      );
    }

    const url = new URL(request.url);

    const fixtureId =
      url.searchParams.get("fixture") || "";

    const section =
      url.searchParams.get("section") || "";

    currentSection = section;

    const isSportApiFixture =
      /^sportapi:\d+$/.test(fixtureId);

    const isApiFootballFixture =
      /^\d+$/.test(fixtureId);

    if (
      !isSportApiFixture &&
      !isApiFootballFixture
    ) {
      return json({
        success: false,
        error: "A valid fixture ID is required.",
        reference
      }, 400);
    }

    if (!ALLOWED_SECTIONS.includes(section)) {
      return json({
        success: false,
        error: "Invalid research section.",
        allowedSections: ALLOWED_SECTIONS,
        reference
      }, 400);
    }

    const cache = caches.default;

    const cacheUrl = new URL(
      "/api/research",
      url.origin
    );

    cacheUrl.searchParams.set(
      "fixture",
      fixtureId
    );

    cacheUrl.searchParams.set(
      "section",
      section
    );

    const cacheKey = new Request(
      cacheUrl.toString()
    );

    const cached = await readCache(
      cache,
      cacheKey
    );

    if (cached) {
      return json({
        ...cached,
        reused: true
      });
    }

    let data;
    let unavailable = false;
    let unavailableMessage = "";

    if (isSportApiFixture) {
      currentProvider = "SportAPI";

      if (section === "injuries") {
        return json({
          success: true,
          fixture: fixtureId,
          section,
          provider: "sportapi",
          research: {
            injuries: []
          },
          unavailable: true,
          message:
            "Injury information is not currently available through SportAPI.",
          updatedAt: new Date().toISOString(),
          cachedFor: CACHE_TIMES[section],
          reference
        });
      }

      data = await runSportResearch(
        env,
        fixtureId,
        section
      );

    } else {
      currentProvider = "API-Football";

      try {
        if (!env.API_FOOTBALL_KEY) {
          throw new Error(
            "API_FOOTBALL_KEY is missing from Cloudflare environment secrets."
          );
        }

        data = await runApiFootballResearch(
          env,
          fixtureId,
          section
        );

      } catch (error) {
        if (!error.rateLimit) {
          throw error;
        }

        console.warn(
          `API-Football limit reached for ${section}. Switching to SportAPI.`
        );

        currentProvider = "SportAPI backup";

        if (section === "injuries") {
          data = [];
          unavailable = true;

          unavailableMessage =
            "API-Football reached its limit. SportAPI does not provide an injuries endpoint.";

        } else {
          const sportFixture =
            await findSportFixtureForBackup(
              env,
              cache,
              url.origin,
              fixtureId
            );

          data = await runSportResearch(
            env,
            `sportapi:${sportMatchId(sportFixture)}`,
            section
          );
        }
      }
    }

    /*
     * Prepare the response.
     */

    let research;

    if (section === "history") {
      research = {
        history: data.history || data
      };

      if (data.upcomingMatch) {
        research.upcomingMatch = data.upcomingMatch;
      }

    } else {
      research = {
        [section]: data
      };
    }

    /*
     * Report missing data honestly.
     */

    if (
      Array.isArray(data) &&
      data.length === 0 &&
      !unavailable
    ) {
      unavailable = true;

      if (section === "statistics") {
        unavailableMessage =
          "No statistics were returned for the completed matches checked. The provider may not have statistics for these matches.";

      } else if (section === "events") {
        unavailableMessage =
          "No event records were returned for the completed matches checked.";

      } else if (section === "lineups") {
        unavailableMessage =
          "No lineup records were returned for the completed matches checked.";

      } else if (section === "fixture") {
        unavailableMessage =
          "Fixture information was not returned by the provider.";
      }
    }

    if (
      section === "history" &&
      data.history &&
      (
        !data.history.home?.matchesPlayed ||
        !data.history.away?.matchesPlayed
      )
    ) {
      unavailable = true;

      unavailableMessage =
        "Recent-match history is incomplete for one or both teams. Only completed matches returned by the provider are included.";
    }

    const result = {
      success: true,
      fixture: fixtureId,
      section,

      provider:
        currentProvider === "API-Football"
          ? "api-football"
          : "sportapi",

      research,
      unavailable,

      message:
        unavailableMessage || undefined,

      updatedAt: new Date().toISOString(),
      cachedFor: CACHE_TIMES[section],
      reference
    };

    await writeCache(
      cache,
      cacheKey,
      result,
      CACHE_TIMES[section]
    );

    return json(result);

  } catch (error) {
    const message = getErrorMessage(error);

    console.error(
      `[${reference}] Deep Research failure | Provider: ${currentProvider} | Section: ${currentSection} | Error: ${message}`
    );

    if (error.rateLimit) {
      return json({
        success: false,
        rateLimit: true,
        provider:
          error.provider || currentProvider,
        section: currentSection,
        retryAfter:
          error.retryAfter || DEFAULT_COOLDOWN,
        error: message,
        reference
      }, 429, {
        "Retry-After": String(
          error.retryAfter || DEFAULT_COOLDOWN
        )
      });
    }

    return json({
      success: false,
      error: `Deep Research failed: ${message}`,
      provider: currentProvider,
      section: currentSection,
      reference
    }, 500);
  }
}
