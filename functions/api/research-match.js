
import { requirePremium } from "./premium.js";

const API_FOOTBALL = "https://v3.football.api-sports.io";
const SPORT_API = "https://sportapi.ai/api";

const DEFAULT_COOLDOWN = 3600;
const CACHE_TTL = 21600;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      ...headers
    }
  });
}

function errorMessage(error) {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  if (typeof error === "string") return error;

  return "An unexpected server error occurred.";
}

function normalize(value = "") {
  return String(value)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\b(fc|cf|sc|afc|club|osc|aj)\b/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return false;

  const date = new Date(`${value}T00:00:00Z`);

  return !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value;
}

function teamMatches(requested, actual) {
  const a = normalize(requested);
  const b = normalize(actual);

  return Boolean(a && b && (a === b || a.includes(b) || b.includes(a)));
}

function isRateLimitMessage(message = "") {
  return /rate.?limit|too many requests|quota exceeded|limit reached/i.test(
    String(message)
  );
}

function getRetrySeconds(response) {
  const retryAfter = response.headers.get("Retry-After");

  if (!retryAfter) return DEFAULT_COOLDOWN;

  const seconds = Number(retryAfter);

  if (Number.isFinite(seconds)) return Math.max(60, seconds);

  const date = Date.parse(retryAfter);

  if (!Number.isNaN(date)) {
    return Math.max(60, Math.ceil((date - Date.now()) / 1000));
  }

  return DEFAULT_COOLDOWN;
}

async function getApiCooldown(env, service) {
  try {
    const row = await env.DB.prepare(
      "SELECT blocked_until FROM api_cooldowns WHERE service = ?"
    ).bind(service).first();

    if (!row) return 0;

    const remaining =
      Number(row.blocked_until) - Math.floor(Date.now() / 1000);

    return Math.max(0, remaining);
  } catch (error) {
    console.error(`[${service}] Cooldown read failed:`, errorMessage(error));
    return 0;
  }
}

async function saveApiCooldown(env, service, seconds) {
  const now = Math.floor(Date.now() / 1000);
  const blockedUntil =
    now + Math.max(60, Number(seconds) || DEFAULT_COOLDOWN);

  try {
    await env.DB.prepare(`
      INSERT INTO api_cooldowns (service, blocked_until, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(service) DO UPDATE SET
        blocked_until = MAX(api_cooldowns.blocked_until, excluded.blocked_until),
        updated_at = excluded.updated_at
    `).bind(service, blockedUntil, now).run();
  } catch (error) {
    console.error(`[${service}] Cooldown save failed:`, errorMessage(error));
  }
}

function cacheKey(url) {
  return new Request(url.toString(), { method: "GET" });
}

async function getCachedMatch(cache, key) {
  try {
    const response = await cache.match(key);
    if (!response) return null;

    return await response.json();
  } catch (error) {
    console.error("Fixture cache read failed:", errorMessage(error));
    return null;
  }
}

async function saveMatchCache(cache, key, data) {
  try {
    await cache.put(
      key,
      new Response(JSON.stringify(data), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": `public, max-age=${CACHE_TTL}`
        }
      })
    );
  } catch (error) {
    console.error("Fixture cache save failed:", errorMessage(error));
  }
}

function normalizeSportFixture(item) {
  const homeName = item.home_team || item.home?.name || "";
  const awayName = item.away_team || item.away?.name || "";

  return {
    fixture: {
      id: item.id,
      date: item.kickoff_utc || item.date || null,
      timestamp: item.kickoff_utc
        ? Math.floor(new Date(item.kickoff_utc).getTime() / 1000)
        : null,
      status: {
        short: item.status || "NS",
        long: item.status || "Not available",
        elapsed: null
      },
      venue: { name: null, city: null }
    },
    league: {
      id: item.league_id || null,
      name: item.league_name || "",
      country: item.country || "",
      logo: null,
      flag: null,
      season: null,
      round: null
    },
    teams: {
      home: {
        id: item.home_id || null,
        name: homeName,
        logo: null,
        winner: null
      },
      away: {
        id: item.away_id || null,
        name: awayName,
        logo: null,
        winner: null
      }
    },
    goals: {
      home: item.home_score ?? null,
      away: item.away_score ?? null
    },
    score: {
      halftime: { home: null, away: null },
      fulltime: {
        home: item.home_score ?? null,
        away: item.away_score ?? null
      }
    }
  };
}

async function findWithSportAPI(env, home, away, date, competition) {
  if (!env.SPORTAPI_KEY) {
    return {
      error: "SportAPI backup is not configured. Add SPORTAPI_KEY to your server secrets.",
      status: 503
    };
  }

  const cooldown = await getApiCooldown(env, "sportapi");

  if (cooldown > 0) {
    return {
      error: `SportAPI backup is cooling down. Try again in ${cooldown} seconds.`,
      status: 429,
      retryAfter: cooldown
    };
  }

  let response;

  try {
    response = await fetch(
      `${SPORT_API}/fixtures/date/${encodeURIComponent(date)}`,
      {
        method: "GET",
        headers: {
          "X-Api-Key": env.SPORTAPI_KEY,
          "Accept": "application/json"
        }
      }
    );
  } catch (error) {
    console.error("SportAPI connection error:", errorMessage(error));

    return {
      error: "Could not connect to SportAPI. Check the server network or provider availability.",
      status: 503
    };
  }

  if (response.status === 429) {
    const retryAfter = getRetrySeconds(response);
    await saveApiCooldown(env, "sportapi", retryAfter);

    return {
      error: "SportAPI has reached its request limit.",
      status: 429,
      retryAfter
    };
  }

  if (!response.ok) {
    console.error(`SportAPI returned HTTP ${response.status}.`);

    return {
      error: `SportAPI returned HTTP ${response.status}. Check the SportAPI account, endpoint and subscription.`,
      status: 502
    };
  }

  let result;

  try {
    result = await response.json();
  } catch {
    return {
      error: "SportAPI returned a response that was not valid JSON.",
      status: 502
    };
  }

  if (result.success === false) {
    const message =
      result.message || result.error || "SportAPI request failed.";

    if (isRateLimitMessage(message)) {
      await saveApiCooldown(env, "sportapi", DEFAULT_COOLDOWN);

      return {
        error: String(message),
        status: 429,
        retryAfter: DEFAULT_COOLDOWN
      };
    }

    return {
      error: String(message),
      status: 502
    };
  }

  const fixtures = Array.isArray(result.data)
    ? result.data
    : Array.isArray(result.data?.fixtures)
      ? result.data.fixtures
      : [];

  const candidates = fixtures.filter(item => {
    const homeName = item.home_team || item.home?.name || "";
    const awayName = item.away_team || item.away?.name || "";
    const leagueName = item.league_name || "";

    const teamsMatch =
      teamMatches(home, homeName) &&
      teamMatches(away, awayName);

    const competitionMatch =
      !competition || !leagueName ||
      teamMatches(competition, leagueName);

    return teamsMatch && competitionMatch;
  });

  if (candidates.length === 0) {
    return {
      error: "No matching fixture was found using SportAPI.",
      status: 404
    };
  }

  if (candidates.length > 1) {
    return {
      error: "Multiple matching fixtures were found. Please provide the competition.",
      status: 409
    };
  }

  const match = candidates[0];
  const normalized = normalizeSportFixture(match);

  return {
    success: true,
    provider: "sportapi",
    fixture: `sportapi:${match.id}`,
    home: normalized.teams.home.name,
    away: normalized.teams.away.name,
    date,
    competition: normalized.league.name,
    normalizedFixture: normalized
  };
}

async function findWithApiFootball(env, home, away, date, competition) {
  if (!env.API_FOOTBALL_KEY) {
    return {
      error: "API-Football key is not configured. Add API_FOOTBALL_KEY to your server secrets.",
      status: 503
    };
  }

  const cooldown = await getApiCooldown(env, "api-football");

  if (cooldown > 0) {
    return {
      error: `API-Football is cooling down. Try again in ${cooldown} seconds.`,
      status: 429,
      retryAfter: cooldown
    };
  }

  let response;

  try {
    response = await fetch(
      `${API_FOOTBALL}/fixtures?date=${encodeURIComponent(date)}`,
      {
        headers: {
          "x-apisports-key": env.API_FOOTBALL_KEY
        }
      }
    );
  } catch (error) {
    console.error("API-Football connection error:", errorMessage(error));

    return {
      error: "Could not connect to API-Football. Check the network or provider availability.",
      status: 503
    };
  }

  if (response.status === 429) {
    const retryAfter = getRetrySeconds(response);
    await saveApiCooldown(env, "api-football", retryAfter);

    return {
      error: "API-Football rate limit reached.",
      status: 429,
      retryAfter
    };
  }

  if (!response.ok) {
    return {
      error: `API-Football returned HTTP ${response.status}. Check your API subscription and key.`,
      status: 502
    };
  }

  let result;

  try {
    result = await response.json();
  } catch {
    return {
      error: "API-Football returned a response that was not valid JSON.",
      status: 502
    };
  }

  if (result.errors && Object.keys(result.errors).length > 0) {
    const message = Object.values(result.errors)
      .flat()
      .map(value => typeof value === "string" ? value : JSON.stringify(value))
      .join("; ") || "API-Football returned an API error.";

    if (isRateLimitMessage(message)) {
      await saveApiCooldown(env, "api-football", DEFAULT_COOLDOWN);

      return {
        error: message,
        status: 429,
        retryAfter: DEFAULT_COOLDOWN
      };
    }

    return {
      error: message,
      status: 502
    };
  }

  const fixtures = Array.isArray(result.response)
    ? result.response
    : [];

  const candidates = fixtures.filter(match => {
    const homeName = match.teams?.home?.name || "";
    const awayName = match.teams?.away?.name || "";
    const leagueName = match.league?.name || "";

    const teamsMatch =
      teamMatches(home, homeName) &&
      teamMatches(away, awayName);

    const competitionMatch =
      !competition || teamMatches(competition, leagueName);

    return teamsMatch && competitionMatch;
  });

  if (candidates.length === 0) {
    return {
      error: "No matching fixture was found using API-Football.",
      status: 404
    };
  }

  if (candidates.length > 1) {
    return {
      error: "Multiple matching fixtures were found. Please provide the competition.",
      status: 409
    };
  }

  const match = candidates[0];

  return {
    success: true,
    provider: "api-football",
    fixture: String(match.fixture.id),
    home: match.teams.home.name,
    away: match.teams.away.name,
    date,
    competition: match.league?.name || "",
    normalizedFixture: match
  };
}

async function seedFixtureResearch(request, fixtureId, match) {
  try {
    const url = new URL("/api/research", request.url);
    url.searchParams.set("fixture", fixtureId);
    url.searchParams.set("section", "fixture");

    const payload = {
      success: true,
      fixture: String(fixtureId),
      section: "fixture",
      provider: match.provider,
      research: {
        fixture: [match.normalizedFixture]
      },
      updatedAt: new Date().toISOString(),
      cachedFor: 3600
    };

    await caches.default.put(
      new Request(url.toString()),
      new Response(JSON.stringify(payload), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=3600"
        }
      })
    );
  } catch (error) {
    console.error("Could not seed fixture research cache:", errorMessage(error));
  }
}

export async function onRequest({ request, env }) {
  const reference = crypto.randomUUID();

  try {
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
        error: "Method not allowed.",
        reference
      }, 405);
    }

    // Correct Premium verification for your premium.js.
    const access = await requirePremium(request, env);

    if (!access.allowed) {
      return json({
        success: false,
        error: access.error || "Premium access required.",
        reference
      }, access.status || 403);
    }

    if (!env.DB) {
      return json({
        success: false,
        error: "Database binding DB is missing. Check your Cloudflare D1 binding.",
        reference
      }, 500);
    }

    const url = new URL(request.url);

    const home = (url.searchParams.get("home") || "").trim();
    const away = (url.searchParams.get("away") || "").trim();
    const date = (url.searchParams.get("date") || "").trim();
    const competition =
      (url.searchParams.get("competition") || "").trim();

    if (!home || !away || !date) {
      return json({
        success: false,
        error: "Home team, away team and date are required.",
        reference
      }, 400);
    }

    if (!validDate(date)) {
      return json({
        success: false,
        error: "Invalid date. Use YYYY-MM-DD.",
        reference
      }, 400);
    }

    const cacheUrl = new URL(request.url);
    cacheUrl.searchParams.sort();

    const cache = caches.default;
    const key = cacheKey(cacheUrl);

    const cached = await getCachedMatch(cache, key);

    if (cached) return json(cached);

    let match = await findWithApiFootball(
      env,
      home,
      away,
      date,
      competition
    );

    if (!match.success && [429, 502, 503].includes(match.status)) {
      const backup = await findWithSportAPI(
        env,
        home,
        away,
        date,
        competition
      );

      if (backup.success) {
        match = backup;
      } else {
        const combinedError =
          `API-Football: ${match.error} SportAPI backup: ${backup.error}`;

        console.error(`[${reference}] ${combinedError}`);

        return json({
          success: false,
          error: combinedError,
          provider: "api-football + sportapi",
          retryAfter: backup.retryAfter || match.retryAfter || null,
          reference
        }, backup.status || match.status || 503);
      }
    }

    if (!match.success) {
      return json({
        success: false,
        error: match.error || "Unable to find this fixture.",
        reference
      }, match.status || 500);
    }

    const responseData = {
      success: true,
      fixture: String(match.fixture),
      provider: match.provider,
      home: match.home,
      away: match.away,
      date: match.date,
      competition: match.competition
    };

    await saveMatchCache(cache, key, responseData);
    await seedFixtureResearch(request, match.fixture, match);

    return json(responseData);

  } catch (error) {
    const message = errorMessage(error);

    console.error(`[${reference}] Research-match server error:`, message);

    return json({
      success: false,
      error: `Research-match server error: ${message}`,
      reference
    }, 500);
  }
}
