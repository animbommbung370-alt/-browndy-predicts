import { requirePremium } from "./premium.js";

const SERVICE = "api-football";
const DEFAULT_COOLDOWN = 3600;

const json = (data, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });

function normalize(name) {
  return String(name || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\b(fc|cf|sc|afc|club|osc|aj)\b/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function validDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;

  const parsed = new Date(`${date}T00:00:00Z`);

  return !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === date;
}

function teamMatches(requested, actual) {
  const a = normalize(requested);
  const b = normalize(actual);

  if (!a || !b) return false;
  if (a === b) return true;

  return Math.min(a.length, b.length) >= 5 &&
    (a.includes(b) || b.includes(a));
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

async function getApiCooldown(env) {
  const row = await env.DB.prepare(
    "SELECT blocked_until FROM api_cooldowns WHERE service = ?"
  )
    .bind(SERVICE)
    .first();

  if (!row) return 0;

  return Math.max(
    0,
    Number(row.blocked_until) -
      Math.floor(Date.now() / 1000)
  );
}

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
    .bind(SERVICE, blockedUntil, now)
    .run();

  return duration;
}

function rateLimitResponse(seconds) {
  return json({
    success: false,
    rateLimit: true,
    retryAfter: seconds,
    error: "API-Football request limit reached. Please try again later."
  }, 429, {
    "Retry-After": String(seconds)
  });
}

export async function onRequest({ request, env }) {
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

    const home = (url.searchParams.get("home") || "").trim();
    const away = (url.searchParams.get("away") || "").trim();
    const date = (url.searchParams.get("date") || "").trim();
    const competition = (url.searchParams.get("competition") || "").trim();

    if (
      !home ||
      !away ||
      !date ||
      home.length > 100 ||
      away.length > 100 ||
      competition.length > 100 ||
      !validDate(date)
    ) {
      return json({
        success: false,
        error: "Valid home team, away team and date are required."
      }, 400);
    }

    const wantedHome = normalize(home);
    const wantedAway = normalize(away);

    if (!wantedHome || !wantedAway || wantedHome === wantedAway) {
      return json({
        success: false,
        error: "The team names are invalid."
      }, 400);
    }

    const cache = caches.default;

    const cacheUrl = new URL(
      "/api/research-match",
      url.origin
    );

    cacheUrl.searchParams.set("home", wantedHome);
    cacheUrl.searchParams.set("away", wantedAway);
    cacheUrl.searchParams.set("date", date);
    cacheUrl.searchParams.set("competition", normalize(competition));

    const cacheKey = new Request(cacheUrl.toString());

    // Reuse an existing fixture match before checking cooldown.
    const cached = await cache.match(cacheKey);

    if (cached) {
      return new Response(cached.body, {
        status: cached.status,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store"
        }
      });
    }

    // Check the shared D1 cooldown.
    const remaining = await getApiCooldown(env);

    if (remaining > 0) {
      return rateLimitResponse(remaining);
    }

    const apiUrl = new URL(
      "https://v3.football.api-sports.io/fixtures"
    );

    apiUrl.searchParams.set("date", date);

    const response = await fetch(apiUrl, {
      headers: {
        "x-apisports-key": env.API_FOOTBALL_KEY
      }
    });

    let data;

    try {
      data = await response.json();
    } catch {
      return json({
        success: false,
        error: "API-Football returned an invalid response."
      }, 502);
    }

    if (
      response.status === 429 ||
      isRateLimitMessage(JSON.stringify(data.errors || {}))
    ) {
      const seconds = getRetrySeconds(response);

      try {
        await saveApiCooldown(env, seconds);
      } catch (dbError) {
        console.error("Could not save API cooldown:", dbError);
      }

      return rateLimitResponse(seconds);
    }

    if (!response.ok || hasApiErrors(data.errors)) {
      return json({
        success: false,
        error: data.errors || "API-Football request failed."
      }, 502);
    }

    const fixtures = Array.isArray(data.response)
      ? data.response
      : [];

    const candidates = fixtures.filter(item => {
      const correctTeams =
        teamMatches(home, item.teams?.home?.name) &&
        teamMatches(away, item.teams?.away?.name);

      if (!correctTeams || !item.fixture?.id) return false;

      if (competition) {
        const wantedCompetition = normalize(competition);
        const actualCompetition = normalize(item.league?.name);

        if (
          actualCompetition &&
          !actualCompetition.includes(wantedCompetition) &&
          !wantedCompetition.includes(actualCompetition)
        ) {
          return false;
        }
      }

      return true;
    });

    if (candidates.length === 0) {
      return json({
        success: false,
        error: "No matching fixture was found. Check the teams, competition and date.",
        home,
        away,
        competition,
        date
      }, 404);
    }

    if (candidates.length > 1) {
      return json({
        success: false,
        error: "More than one matching fixture was found. Please verify the match.",
        candidates: candidates.map(item => ({
          fixture: item.fixture?.id,
          home: item.teams?.home?.name,
          away: item.teams?.away?.name,
          competition: item.league?.name
        }))
      }, 409);
    }

    const match = candidates[0];

    const result = {
      success: true,
      fixture: match.fixture.id,
      home: match.teams.home.name,
      away: match.teams.away.name,
      date: match.fixture.date,
      competition: match.league?.name || "Unknown competition"
    };

    // Save fixture matching for six hours.
    await cache.put(
      cacheKey,
      new Response(JSON.stringify(result), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=21600"
        }
      })
    );

    // Save fixture details for the research fixture section.
    const researchCacheUrl = new URL(
      "/api/research",
      url.origin
    );

    researchCacheUrl.searchParams.set(
      "fixture",
      String(match.fixture.id)
    );

    researchCacheUrl.searchParams.set(
      "section",
      "fixture"
    );

    const researchCacheKey = new Request(
      researchCacheUrl.toString()
    );

    const fixtureResearch = {
      success: true,
      fixture: String(match.fixture.id),
      section: "fixture",
      research: {
        fixture: [match]
      },
      updatedAt: new Date().toISOString(),
      cachedFor: 3600
    };

    await cache.put(
      researchCacheKey,
      new Response(JSON.stringify(fixtureResearch), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=3600"
        }
      })
    );

    return json(result);

  } catch (error) {
    console.error("Research match error:", error);

    return json({
      success: false,
      error: error.message || "Fixture matching failed."
    }, 500);
  }
}
