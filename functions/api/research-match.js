
import { requirePremium } from "./premium.js";

const API_FOOTBALL = "https://v3.football.api-sports.io";
const SPORT_API = "https://sportapi.ai/api";
const DEFAULT_COOLDOWN = 3600;
const CACHE_TTL = 21600;

async function ensureFixtureTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS research_fixture_store (
      fixture_id TEXT PRIMARY KEY,
      fixture_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `).run();
}

async function saveFixtureToD1(env, fixtureId, fixture) {
  await ensureFixtureTable(env);

  await env.DB.prepare(`
    INSERT INTO research_fixture_store
      (fixture_id, fixture_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(fixture_id) DO UPDATE SET
      fixture_json = excluded.fixture_json,
      updated_at = excluded.updated_at
  `).bind(
    String(fixtureId),
    JSON.stringify(fixture),
    Math.floor(Date.now() / 1000)
  ).run();
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "GET, OPTIONS"
    }
  });
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error || "Unexpected error.");
}

function normalize(value = "") {
  return String(value)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\b(fc|cf|sc|afc|club|osc|aj)\b/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function teamMatches(requested, actual) {
  const a = normalize(requested);
  const b = normalize(actual);
  return Boolean(a && b && (a === b || a.includes(b) || b.includes(a)));
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value;
}

function isRateLimitMessage(message = "") {
  return /rate.?limit|too many requests|quota exceeded|limit reached/i.test(String(message));
}

function getRetrySeconds(response) {
  const value = response.headers.get("Retry-After");
  if (!value) return DEFAULT_COOLDOWN;

  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(60, seconds);

  const date = Date.parse(value);
  return Number.isNaN(date)
    ? DEFAULT_COOLDOWN
    : Math.max(60, Math.ceil((date - Date.now()) / 1000));
}

async function getCooldown(env, service) {
  const row = await env.DB.prepare(
    "SELECT blocked_until FROM api_cooldowns WHERE service = ?"
  ).bind(service).first();

  if (!row) return 0;
  return Math.max(0, Number(row.blocked_until) - Math.floor(Date.now() / 1000));
}

async function saveCooldown(env, service, seconds) {
  const now = Math.floor(Date.now() / 1000);
  const blockedUntil = now + Math.max(60, Number(seconds) || DEFAULT_COOLDOWN);

  await env.DB.prepare(`
    INSERT INTO api_cooldowns (service, blocked_until, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(service) DO UPDATE SET
      blocked_until = MAX(api_cooldowns.blocked_until, excluded.blocked_until),
      updated_at = excluded.updated_at
  `).bind(service, blockedUntil, now).run();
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
        id: item.home_id || item.home?.id || null,
        name: homeName,
        logo: null,
        winner: null
      },
      away: {
        id: item.away_id || item.away?.id || null,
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

  const cooldown = await getCooldown(env, "sportapi");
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
        headers: {
          "X-Api-Key": env.SPORTAPI_KEY,
          "Accept": "application/json"
        }
      }
    );
  } catch (error) {
    return {
      error: `Could not connect to SportAPI: ${errorMessage(error)}`,
      status: 503
    };
  }

  if (response.status === 429) {
    const retryAfter = getRetrySeconds(response);
    await saveCooldown(env, "sportapi", retryAfter);
    return {
      error: "SportAPI has reached its request limit.",
      status: 429,
      retryAfter
    };
  }

  if (!response.ok) {
    return {
      error: `SportAPI returned HTTP ${response.status}.`,
      status: 502
    };
  }

  let result;
  try {
    result = await response.json();
  } catch {
    return {
      error: "SportAPI returned invalid JSON.",
      status: 502
    };
  }

  if (result.success === false) {
    const message = result.message || result.error || "SportAPI request failed.";

    if (isRateLimitMessage(message)) {
      await saveCooldown(env, "sportapi", DEFAULT_COOLDOWN);
      return {
        error: message,
        status: 429,
        retryAfter: DEFAULT_COOLDOWN
      };
    }

    return { error: String(message), status: 502 };
  }

  const fixtures = Array.isArray(result.data)
    ? result.data
    : Array.isArray(result.data?.fixtures)
      ? result.data.fixtures
      : Array.isArray(result.fixtures)
        ? result.fixtures
        : [];

  const candidates = fixtures.filter(item => {
    const homeName = item.home_team || item.home?.name || "";
    const awayName = item.away_team || item.away?.name || "";
    const leagueName = item.league_name || "";

    return (
      teamMatches(home, homeName) &&
      teamMatches(away, awayName) &&
      (
        !competition ||
        !leagueName ||
        teamMatches(competition, leagueName)
      )
    );
  });

  if (candidates.length === 0) {
    return { error: "No matching fixture was found using SportAPI.", status: 404 };
  }

  if (candidates.length > 1) {
    return {
      error: "Multiple matching fixtures were found. Please provide the competition.",
      status: 409
    };
  }

  const match = candidates[0];
  if (!match.id) {
    return {
      error: "SportAPI found the match but did not return a fixture ID.",
      status: 502
    };
  }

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
      error: "API_FOOTBALL_KEY is missing from server secrets.",
      status: 503
    };
  }

  const cooldown = await getCooldown(env, "api-football");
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
    return {
      error: `Could not connect to API-Football: ${errorMessage(error)}`,
      status: 503
    };
  }

  if (response.status === 429) {
    const retryAfter = getRetrySeconds(response);
    await saveCooldown(env, "api-football", retryAfter);
    return {
      error: "API-Football rate limit reached.",
      status: 429,
      retryAfter
    };
  }

  if (!response.ok) {
    return {
      error: `API-Football returned HTTP ${response.status}.`,
      status: 502
    };
  }

  let result;
  try {
    result = await response.json();
  } catch {
    return {
      error: "API-Football returned invalid JSON.",
      status: 502
    };
  }

  if (result.errors && Object.keys(result.errors).length > 0) {
    const message = Object.values(result.errors)
      .flat()
      .map(value => typeof value === "string" ? value : JSON.stringify(value))
      .join("; ") || "API-Football returned an API error.";

    if (isRateLimitMessage(message)) {
      await saveCooldown(env, "api-football", DEFAULT_COOLDOWN);
      return {
        error: message,
        status: 429,
        retryAfter: DEFAULT_COOLDOWN
      };
    }

    return { error: message, status: 502 };
  }

  const fixtures = Array.isArray(result.response) ? result.response : [];

  const candidates = fixtures.filter(match => {
    const homeName = match.teams?.home?.name || "";
    const awayName = match.teams?.away?.name || "";
    const leagueName = match.league?.name || "";

    return (
      teamMatches(home, homeName) &&
      teamMatches(away, awayName) &&
      (!competition || teamMatches(competition, leagueName))
    );
  });

  if (candidates.length === 0) {
    return { error: "No matching fixture was found using API-Football.", status: 404 };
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
      return json({ success: false, error: "Method not allowed.", reference }, 405);
    }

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
        error: "Database binding DB is missing.",
        reference
      }, 500);
    }

    const url = new URL(request.url);
    const home = (url.searchParams.get("home") || "").trim();
    const away = (url.searchParams.get("away") || "").trim();
    const date = (url.searchParams.get("date") || "").trim();
    const competition = (url.searchParams.get("competition") || "").trim();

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

    let match = await findWithApiFootball(
      env, home, away, date, competition
    );

    if (!match.success && [429, 502, 503].includes(match.status)) {
      const backup = await findWithSportAPI(
        env, home, away, date, competition
      );

      if (backup.success) {
        match = backup;
      } else {
        return json({
          success: false,
          error: `API-Football: ${match.error} SportAPI backup: ${backup.error}`,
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

    const fixtureId = String(match.fixture);

    // Save the exact fixture details for Deep Match Research.
    await saveFixtureToD1(env, fixtureId, match.normalizedFixture);

    const responseData = {
      success: true,
      fixture: fixtureId,
      provider: match.provider,
      home: match.home,
      away: match.away,
      date: match.date,
      competition: match.competition
    };

    // Keep the existing temporary cache as an additional fallback.
    try {
      const cacheUrl = new URL("/api/research", url.origin);
      cacheUrl.searchParams.set("fixture", fixtureId);
      cacheUrl.searchParams.set("section", "fixture");

      const payload = {
        success: true,
        fixture: fixtureId,
        section: "fixture",
        provider: match.provider,
        research: {
          fixture: [match.normalizedFixture]
        },
        updatedAt: new Date().toISOString(),
        cachedFor: 3600
      };

      await caches.default.put(
        new Request(cacheUrl.toString()),
        new Response(JSON.stringify(payload), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=3600"
          }
        })
      );
    } catch (error) {
      console.error("Temporary fixture cache save failed:", errorMessage(error));
    }

    return json(responseData);

  } catch (error) {
    const message = errorMessage(error);
    console.error(`[${reference}] Research-match error:`, message);

    return json({
      success: false,
      error: `Research-match server error: ${message}`,
      reference
    }, 500);
  }
}
