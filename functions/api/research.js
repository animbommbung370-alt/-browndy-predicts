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
function average(values) {
  if (!values.length) return 0;
  return Number(
    (values.reduce((total, value) => total + value, 0) / values.length)
      .toFixed(2)
  );
}
function hasApiErrors(errors) {
  if (!errors) return false;
  if (Array.isArray(errors)) return errors.length > 0;
  if (typeof errors === "object") return Object.keys(errors).length > 0;
  return Boolean(errors);
}
function isRateLimitMessage(message) {
  return /rate.?limit|too many requests|requests per minute|requests per day|quota exceeded/i
    .test(String(message || ""));
}
async function getCooldown(env, service) {
  const row = await env.DB.prepare(
    "SELECT blocked_until FROM api_cooldowns WHERE service = ?"
  ).bind(service).first();
  if (!row) return 0;
  return Math.max(
    0,
    Number(row.blocked_until) - Math.floor(Date.now() / 1000)
  );
}
async function saveCooldown(env, service, seconds) {
  const now = Math.floor(Date.now() / 1000);
  const duration = Math.min(
    86400,
    Math.max(60, Number(seconds) || DEFAULT_COOLDOWN)
  );
  const blockedUntil = now + duration;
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
      return Math.max(1, Math.ceil((date - Date.now()) / 1000));
    }
  }
  return DEFAULT_COOLDOWN;
}
function createRateLimitError(seconds, provider = "API-Football") {
  const error = new Error(
    `${provider} rate limit reached. Please try again later.`
  );
  error.rateLimit = true;
  error.retryAfter = seconds;
  error.provider = provider;
  return error;
}
function createRequestController() {
  let lastRequestAt = 0;
  return async function requestApi(env, path) {
    const remaining = await getCooldown(env, COOLDOWN_SERVICE);
    if (remaining > 0) {
      throw createRateLimitError(remaining);
    }
    const elapsed = Date.now() - lastRequestAt;
    const wait = Math.max(0, REQUEST_GAP - elapsed);
    if (wait > 0) await sleep(wait);
    const remainingAfterWait = await getCooldown(env, COOLDOWN_SERVICE);
    if (remainingAfterWait > 0) {
      throw createRateLimitError(remainingAfterWait);
    }
    lastRequestAt = Date.now();
    const response = await fetch(`${API_BASE}${path}`, {
      headers: {
        "x-apisports-key": env.API_FOOTBALL_KEY
      }
    });
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error("API-Football returned an invalid response.");
    }
    const errorText = JSON.stringify(data.errors || {});
    if (response.status === 429 || isRateLimitMessage(errorText)) {
      const seconds = getRetrySeconds(response);
      try {
        await saveCooldown(env, COOLDOWN_SERVICE, seconds);
      } catch (error) {
        console.error("Could not save API-Football cooldown:", error);
      }
      throw createRateLimitError(seconds);
    }
    if (!response.ok) {
      throw new Error(`API-Football request failed (${response.status}).`);
    }
    if (hasApiErrors(data.errors)) {
      throw new Error(errorText);
    }
    return Array.isArray(data.response) ? data.response : [];
  };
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
    const isHome = Number(match.teams.home.id) === teamId;
    const goalsFor = Number(
      isHome ? match.goals?.home : match.goals?.away
    );
    const goalsAgainst = Number(
      isHome ? match.goals?.away : match.goals?.home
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
  const homeMatches = results.filter(m => m.venue === "HOME");
  const awayMatches = results.filter(m => m.venue === "AWAY");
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
async function sportApiRequest(env, path) {
  if (!env.SPORTAPI_KEY) {
    throw new Error("SportAPI backup key is missing.");
  }
  const remaining = await getCooldown(env, SPORTAPI_SERVICE);
  if (remaining > 0) {
    throw createRateLimitError(remaining, "SportAPI");
  }
  const response = await fetch(`${SPORT_API_BASE}${path}`, {
    headers: {
      "X-Api-Key": env.SPORTAPI_KEY,
      "Accept": "application/json"
    }
  });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("SportAPI returned an invalid response.");
  }
  if (response.status === 429 || isRateLimitMessage(
    data.message || data.error || ""
  )) {
    const seconds = getRetrySeconds(response);
    try {
      await saveCooldown(env, SPORTAPI_SERVICE, seconds);
    } catch (error) {
      console.error("Could not save SportAPI cooldown:", error);
    }
    throw createRateLimitError(seconds, "SportAPI");
  }
  if (!response.ok || data.success === false) {
    throw new Error(
      data.message || data.error ||
      `SportAPI request failed (${response.status}).`
    );
  }
  return data;
}
function getSportTeams(fixture) {
  return {
    home: fixture.home_team || fixture.home?.name || "Home",
    away: fixture.away_team || fixture.away?.name || "Away"
  };
}
function normalizeSportFixture(fixture) {
  const teams = getSportTeams(fixture);
  return {
    fixture: {
      id: fixture.id,
      date: fixture.kickoff_utc || fixture.date || null,
      timestamp: fixture.kickoff_utc
        ? Math.floor(new Date(fixture.kickoff_utc).getTime() / 1000)
        : null,
      status: {
        short: fixture.status || "NS",
        long: fixture.status || "Unavailable",
        elapsed: null
      },
      venue: { name: null, city: null }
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
      home: { id: fixture.home_id || null, name: teams.home },
      away: { id: fixture.away_id || null, name: teams.away }
    },
    goals: {
      home: fixture.home_score ?? null,
      away: fixture.away_score ?? null
    },
    score: {
      halftime: { home: null, away: null },
      fulltime: {
        home: fixture.home_score ?? null,
        away: fixture.away_score ?? null
      }
    }
  };
}
function normalizeSportStats(data, fixture) {
  if (data.available === false || !data.data) return [];
  const teams = getSportTeams(fixture);
  const output = [];
  for (const side of ["home", "away"]) {
    const stats = data.data[side];
    if (!stats) continue;
    output.push({
      team: {
        name: teams[side]
      },
      statistics: Object.entries(stats).map(([type, value]) => ({
        type: type.replace(/_/g, " "),
        value
      }))
    });
  }
  return output;
}
function normalizeSportEvents(data, fixture) {
  const teams = getSportTeams(fixture);
  const events = Array.isArray(data.data) ? data.data : [];
  return events.map(event => {
    const side = String(event.team_side || "").toLowerCase();
    return {
      time: {
        elapsed: event.minute ?? null,
        extra: null
      },
      team: {
        name: side === "home"
          ? teams.home
          : side === "away"
            ? teams.away
            : "Unknown"
      },
      player: {
        name: event.player_name || "Unknown"
      },
      assist: {
        name: null
      },
      type: event.event_type || "Event",
      detail: event.extra_info || event.event_type || "Match event"
    };
  });
}
function normalizeSportLineups(data, fixture) {
  if (data.available === false || !data.data) return [];
  const teams = getSportTeams(fixture);
  return ["home", "away"].map(side => {
    const lineup = data.data[side] || {};
    const players = list => (Array.isArray(list) ? list : []).map(item => ({
      player: {
        name: typeof item === "string"
          ? item
          : item.player_name || item.name || item.player?.name || "Unknown"
      }
    }));
    return {
      team: {
        name: teams[side]
      },
      formation: "Unavailable",
      coach: {
        name: "Unavailable"
      },
      startXI: players(lineup.starters),
      substitutes: players(lineup.subs)
    };
  });
}
async function getSportFixture(env, id) {
  const result = await sportApiRequest(
    env,
    `/fixtures/${encodeURIComponent(id)}`
  );
  const fixture = result.fixture || result.data;
  if (!fixture) {
    throw new Error("SportAPI fixture details were not found.");
  }
  return fixture;
}
async function runSportResearch(env, fixtureId, section) {
  const id = fixtureId.replace(/^sportapi:/, "");
  const fixture = await getSportFixture(env, id);
  if (section === "fixture") {
    return [normalizeSportFixture(fixture)];
  }
  if (section === "injuries") {
    return [];
  }
  if (section === "history") {
    return {
      unavailable: true,
      message: "Last-10-match team history is not available through this SportAPI backup."
    };
  }
  if (section === "statistics") {
    const data = await sportApiRequest(
      env,
      `/fixtures/${encodeURIComponent(id)}/stats`
    );
    return normalizeSportStats(data, fixture);
  }
  if (section === "events") {
    const data = await sportApiRequest(
      env,
      `/fixtures/${encodeURIComponent(id)}/events`
    );
    return normalizeSportEvents(data, fixture);
  }
  if (section === "lineups") {
    const data = await sportApiRequest(
      env,
      `/fixtures/${encodeURIComponent(id)}/lineups`
    );
    return normalizeSportLineups(data, fixture);
  }
  return [];
}
async function runApiFootballResearch(env, fixtureId, section) {
  const requestApi = createRequestController();
  if (section === "history") {
    const fixtures = await requestApi(
      env,
      `/fixtures?id=${encodeURIComponent(fixtureId)}`
    );
    const fixture = fixtures[0];
    if (!fixture) {
      return {
        success: false,
        status: 404,
        error: "The requested fixture was not found."
      };
    }
    const home = fixture.teams?.home;
    const away = fixture.teams?.away;
    if (!home?.id || !away?.id) {
      throw new Error("Team information is missing from the fixture.");
    }
    const homeMatches = await requestApi(
      env,
      `/fixtures?team=${encodeURIComponent(home.id)}&last=10&status=FT`
    );
    const awayMatches = await requestApi(
      env,
      `/fixtures?team=${encodeURIComponent(away.id)}&last=10&status=FT`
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
    fixture: `/fixtures?id=${encodeURIComponent(fixtureId)}`,
    statistics: `/fixtures/statistics?fixture=${encodeURIComponent(fixtureId)}`,
    events: `/fixtures/events?fixture=${encodeURIComponent(fixtureId)}`,
    lineups: `/fixtures/lineups?fixture=${encodeURIComponent(fixtureId)}`,
    injuries: `/injuries?fixture=${encodeURIComponent(fixtureId)}`
  };
  return requestApi(env, paths[section]);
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
    if (!env.DB) {
      return json({
        success: false,
        error: "D1 database binding DB is missing."
      }, 500);
    }
    const url = new URL(request.url);
    const fixtureId = url.searchParams.get("fixture") || "";
    const section = url.searchParams.get("section");
    const isSportApiFixture = /^sportapi:\d+$/.test(fixtureId);
    const isApiFootballFixture = /^\d+$/.test(fixtureId);
    if (!isSportApiFixture && !isApiFootballFixture) {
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
    const cache = caches.default;
    const cacheUrl = new URL("/api/research", url.origin);
    cacheUrl.searchParams.set("fixture", fixtureId);
    cacheUrl.searchParams.set("section", section);
    const cacheKey = new Request(cacheUrl.toString());
    const cached = await cache.match(cacheKey);
    if (cached) {
      return json({
        ...(await cached.json()),
        reused: true
      });
    }
    let provider;
    let data;
    if (isSportApiFixture) {
      provider = "sportapi";
      if (section === "injuries") {
        data = [];
      } else {
        data = await runSportResearch(env, fixtureId, section);
      }
    } else {
      provider = "api-football";
      if (!env.API_FOOTBALL_KEY) {
        return json({
          success: false,
          error: "API-Football key is missing."
        }, 500);
      }
      data = await runApiFootballResearch(
        env,
        fixtureId,
        section
      );
      if (data?.success === false && data.status) {
        return json({
          success: false,
          error: data.error
        }, data.status);
      }
    }
    let research;
    if (section === "history") {
      research = {
        history: data.history || data
      };
      if (data.unavailable) {
        research.history = data;
      }
    } else {
      research = {
        [section]: data
      };
    }
    const result = {
      success: true,
      fixture: fixtureId,
      section,
      provider,
      research,
      updatedAt: new Date().toISOString(),
      cachedFor: CACHE_TIMES[section]
    };
    await cache.put(
      cacheKey,
      new Response(JSON.stringify(result), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": `public, max-age=${CACHE_TIMES[section]}`
        }
      })
    );
    return json(result);
  } catch (error) {
    if (error.rateLimit) {
      return json({
        success: false,
        rateLimit: true,
        provider: error.provider || "API-Football",
        retryAfter: error.retryAfter || DEFAULT_COOLDOWN,
        error: error.message
      }, 429, {
        "Retry-After": String(error.retryAfter || DEFAULT_COOLDOWN)
      });
    }
    console.error("Deep Research error:", error);
    return json({
      success: false,
      error: error.message || "Research request failed."
    }, 500);
  }
}
