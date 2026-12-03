import { requirePremium } from "./premium.js";

const API_FOOTBALL = "https://v3.football.api-sports.io";
const SPORT_API = "https://sportapi.ai/api";

const DEFAULT_COOLDOWN = 3600;
const CACHE_TTL = 21600;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...headers
    }
  });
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

  if (Number.isFinite(seconds)) {
    return Math.max(60, seconds);
  }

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

    const remaining = Number(row.blocked_until) - Math.floor(Date.now() / 1000);

    return Math.max(0, remaining);
  } catch {
    return 0;
  }
}

async function saveApiCooldown(env, service, seconds) {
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

function cacheKey(url) {
  return new Request(url.toString(), { method: "GET" });
}

async function getCachedMatch(cache, key) {
  if (!cache) return null;

  const response = await cache.match(key);

  if (!response) return null;

  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function saveMatchCache(cache, key, data) {
  if (!cache) return;

  await cache.put(
    key,
    new Response(JSON.stringify(data), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${CACHE_TTL}`
      }
    })
  );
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
      venue: {
        name: null,
        city: null
      }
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
      halftime: {
        home: null,
        away: null
      },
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
      error: "SportAPI backup is not configured.",
      status: 503
    };
  }

  const cooldown = await getApiCooldown(env, "sportapi");

  if (cooldown > 0) {
    return {
      error: "SportAPI backup is temporarily cooling down.",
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
  } catch {
    return {
      error: "SportAPI backup could not be reached.",
      status: 503
    };
  }

  if (response.status === 429) {
    const retryAfter = getRetrySeconds(response);
    await saveApiCooldown(env, "sportapi", retryAfter);

    return {
      error: "SportAPI backup has reached its request limit.",
      status: 429,
      retryAfter
    };
  }

  if (!response.ok) {
    return {
      error: `SportAPI backup returned HTTP ${response.status}.`,
      status: 502
    };
  }

  let result;

  try {
    result = await response.json();
  } catch {
    return {
      error: "SportAPI returned an invalid response.",
      status: 502
    };
  }

  if (result.success === false) {
    const message = result.message || result.error || "SportAPI request failed.";

    if (isRateLimitMessage(message)) {
      await saveApiCooldown(env, "sportapi", DEFAULT_COOLDOWN);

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
      error: "No matching fixture was found using either provider.",
      status: 404
    };
  }

  if (candidates.length > 1) {
    return {
      error: "More than one matching fixture was found. Please provide the competition.",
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
      error: "API-Football key is not configured.",
      status: 503
    };
  }

  const cooldown = await getApiCooldown(env, "api-football");

  if (cooldown > 0) {
    return {
      error: "API-Football is cooling down.",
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
  } catch {
    return {
      error: "API-Football could not be reached.",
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
      error: `API-Football returned HTTP ${response.status}.`,
      status: 502
    };
  }

  let result;

  try {
    result = await response.json();
  } catch {
    return {
      error: "API-Football returned an invalid response.",
      status: 502
    };
  }

  if (result.errors && Object.keys(result.errors).length > 0) {
    const message = JSON.stringify(result.errors);

    if (isRateLimitMessage(message)) {
      await saveApiCooldown(env, "api-football", DEFAULT_COOLDOWN);

      return {
        error: "API-Football rate limit reached.",
        status: 429,
        retryAfter: DEFAULT_COOLDOWN
      };
    }

    return {
      error: "API-Football returned an API error.",
      status: 502
    };
  }

  const fixtures = Array.isArray(result.response) ? result.response : [];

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
      error: "No matching fixture was found.",
      status: 404
    };
  }

  if (candidates.length > 1) {
    return {
      error: "More than one matching fixture was found. Please provide the competition.",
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

  const cache = caches.default;

  await cache.put(
    new Request(url.toString()),
    new Response(JSON.stringify(payload), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=3600"
      }
    })
  );
}

export async function onRequest({ request, env }) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  if (request.method !== "GET") {
    return json({ success: false, error: "Method not allowed." }, 405);
  }

  const premiumResponse = await requirePremium(request, env);

  if (premiumResponse) {
    return premiumResponse;
  }

  if (!env.DB) {
    return json({
      success: false,
      error: "Database binding DB is missing."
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
      error: "Home team, away team and date are required."
    }, 400);
  }

  if (!validDate(date)) {
    return json({
      success: false,
      error: "Invalid date. Use YYYY-MM-DD."
    }, 400);
  }

  const cacheUrl = new URL(request.url);
  cacheUrl.searchParams.sort();

  const cache = caches.default;
  const key = cacheKey(cacheUrl);

  const cached = await getCachedMatch(cache, key);

  if (cached) {
    return json(cached);
  }

  // Try API-Football first.
  let match = await findWithApiFootball(
    env,
    home,
    away,
    date,
    competition
  );

  // Use SportAPI when API-Football is unavailable or rate-limited.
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
      return json({
        success: false,
        error: backup.error || match.error,
        provider: "sportapi",
        retryAfter: backup.retryAfter || match.retryAfter || null
      }, backup.status || match.status || 503);
    }
  }

  if (!match.success) {
    return json({
      success: false,
      error: match.error || "Unable to find this fixture."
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

  // Cache the normalized fixture for the next research request.
  await seedFixtureResearch(request, match.fixture, match);

  return json(responseData);
}
