// PitchLens v2 - Backend Proxy (Modul 1)
// Versi bersih siap tempel langsung di Cloudflare Workers Dashboard

const DEFAULT_BASE_URL = 'https://api.football-data.org/v4';

const SUPPORTED_LEAGUES = {
  premier_league: { code: 'PL', label: 'Premier League' },
  la_liga: { code: 'PD', label: 'La Liga' },
  serie_a: { code: 'SA', label: 'Serie A' },
  bundesliga: { code: 'BL1', label: 'Bundesliga' },
  ligue_1: { code: 'FL1', label: 'Ligue 1' },
  uefa_cl: { code: 'CL', label: 'UEFA Champions League' },
  eredivisie: { code: 'DED', label: 'Eredivisie' },
  primeira_liga: { code: 'PPL', label: 'Primeira Liga' },
  championship: { code: 'ELC', label: 'EFL Championship' },
  brasileirao: { code: 'BSA', label: 'Brasileirao' },
  world_cup: { code: 'WC', label: 'FIFA World Cup' },
  euro: { code: 'EC', label: 'European Championship' },
};

const KNOWN_UNSUPPORTED_LEAGUES = {
  bri_liga_1: 'BRI Liga 1 (Indonesia)',
  j1_league: 'J1 League (Jepang)',
  mls: 'Major League Soccer (AS)',
  liga_mx: 'Liga MX (Meksiko)',
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function buildMeta({ source, cached, fetchedAt, confidence }) {
  return {
    source,
    confidence,
    cached: !!cached,
    fetchedAt,
  };
}

async function fetchFromFootballData(env, ctx, path, ttlSeconds) {
  const apiKey = (env.FOOTBALL_DATA_API_KEY || '').trim();
  if (!apiKey) {
    return {
      error: 'MISSING_API_KEY',
      message: 'Secret FOOTBALL_DATA_API_KEY belum dipasang di Settings > Variables and Secrets.',
      status: 500,
    };
  }

  const baseUrl = (env.FOOTBALL_DATA_BASE_URL || DEFAULT_BASE_URL).trim();
  const upstreamUrl = `${baseUrl}${path}`;
  const cacheKey = new Request(upstreamUrl, { method: 'GET' });
  let cache = null;

  try {
    cache = caches.default;
    const cachedRes = await cache.match(cacheKey);
    if (cachedRes) {
      const body = await cachedRes.json();
      return { body, cached: true, status: 200 };
    }
  } catch (_) {
    cache = null;
  }

  const upstreamRes = await fetch(upstreamUrl, {
    headers: { 'X-Auth-Token': apiKey },
  });

  if (upstreamRes.status === 429) {
    return {
      error: 'RATE_LIMITED',
      message: 'Kuota gratis Football-Data.org (10 req/menit) sedang habis. Coba lagi sebentar.',
      retryAfter: upstreamRes.headers.get('Retry-After') || '60',
      status: 429,
    };
  }

  if (!upstreamRes.ok) {
    return {
      error: 'UPSTREAM_ERROR',
      message: `Football-Data.org merespons status ${upstreamRes.status}.`,
      status: upstreamRes.status,
    };
  }

  const body = await upstreamRes.json();

  if (cache) {
    try {
      const resToCache = new Response(JSON.stringify(body), {
        headers: {
          'Cache-Control': `max-age=${ttlSeconds}`,
          'Content-Type': 'application/json',
        },
      });
      const putPromise = cache.put(cacheKey, resToCache).catch(() => {});
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(putPromise);
      } else {
        await putPromise;
      }
    } catch (_) {
      // Abaikan jika environment preview tidak mendukung cache
    }
  }

  return { body, cached: false, status: 200 };
}

function normalizeMatch(m) {
  return {
    id: m.id,
    utcDate: m.utcDate,
    status: m.status,
    matchday: m.matchday,
    homeTeam: {
      id: m.homeTeam?.id,
      name: m.homeTeam?.name,
      crest: m.homeTeam?.crest,
    },
    awayTeam: {
      id: m.awayTeam?.id,
      name: m.awayTeam?.name,
      crest: m.awayTeam?.crest,
    },
    score: {
      fullTime: m.score?.fullTime,
      halfTime: m.score?.halfTime,
    },
  };
}

async function handleFixtures(request, env, ctx) {
  const url = new URL(request.url);
  const date = url.searchParams.get('date');
  const leagueKey = url.searchParams.get('league');

  if (!date) {
    return jsonResponse(
      { error: 'MISSING_PARAM', message: 'Parameter "date" (YYYY-MM-DD) wajib diisi.' },
      400
    );
  }

  if (leagueKey && KNOWN_UNSUPPORTED_LEAGUES[leagueKey]) {
    return jsonResponse({
      league: leagueKey,
      leagueLabel: KNOWN_UNSUPPORTED_LEAGUES[leagueKey],
      matches: [],
      meta: buildMeta({
        source: 'NOT_COVERED_FREE_TIER',
        confidence: 'UNAVAILABLE',
        fetchedAt: new Date().toISOString(),
      }),
      note: 'Liga ini belum tersedia di tier gratis Football-Data.org. Gunakan alur Tier 2 atau Tier 3 di frontend.',
    });
  }

  if (leagueKey) {
    const league = SUPPORTED_LEAGUES[leagueKey];
    if (!league) {
      return jsonResponse(
        { error: 'UNKNOWN_LEAGUE', message: `Kunci liga "${leagueKey}" tidak dikenali.` },
        400
      );
    }
    const result = await fetchFromFootballData(
      env,
      ctx,
      `/competitions/${league.code}/matches?dateFrom=${date}&dateTo=${date}`,
      60
    );
    if (result.error) return jsonResponse(result, result.status);

    return jsonResponse({
      league: leagueKey,
      leagueLabel: league.label,
      matches: (result.body.matches || []).map(normalizeMatch),
      meta: buildMeta({
        source: 'FOOTBALL_DATA_ORG',
        confidence: 'FEED',
        cached: result.cached,
        fetchedAt: new Date().toISOString(),
      }),
    });
  }

  const allResults = await Promise.all(
    Object.entries(SUPPORTED_LEAGUES).map(async ([key, league]) => {
      const result = await fetchFromFootballData(
        env,
        ctx,
        `/competitions/${league.code}/matches?dateFrom=${date}&dateTo=${date}`,
        60
      );
      if (result.error) {
        return { league: key, leagueLabel: league.label, matches: [], error: result.error };
      }
      return {
        league: key,
        leagueLabel: league.label,
        matches: (result.body.matches || []).map(normalizeMatch),
        cached: result.cached,
      };
    })
  );

  return jsonResponse({
    date,
    leagues: allResults,
    unsupportedLeagues: Object.entries(KNOWN_UNSUPPORTED_LEAGUES).map(([key, label]) => ({
      league: key,
      leagueLabel: label,
    })),
    meta: buildMeta({
      source: 'FOOTBALL_DATA_ORG',
      confidence: 'FEED',
      fetchedAt: new Date().toISOString(),
    }),
  });
}

async function handleStandings(request, env, ctx) {
  const url = new URL(request.url);
  const leagueKey = url.searchParams.get('league');

  if (!leagueKey) {
    return jsonResponse(
      { error: 'MISSING_PARAM', message: 'Parameter "league" wajib diisi.' },
      400
    );
  }

  if (KNOWN_UNSUPPORTED_LEAGUES[leagueKey]) {
    return jsonResponse({
      league: leagueKey,
      leagueLabel: KNOWN_UNSUPPORTED_LEAGUES[leagueKey],
      standings: [],
      meta: buildMeta({
        source: 'NOT_COVERED_FREE_TIER',
        confidence: 'UNAVAILABLE',
        fetchedAt: new Date().toISOString(),
      }),
    });
  }

  const league = SUPPORTED_LEAGUES[leagueKey];
  if (!league) {
    return jsonResponse(
      { error: 'UNKNOWN_LEAGUE', message: `Kunci liga "${leagueKey}" tidak dikenali.` },
      400
    );
  }

  const result = await fetchFromFootballData(
    env,
    ctx,
    `/competitions/${league.code}/standings`,
    300
  );
  if (result.error) return jsonResponse(result, result.status);

  const table = result.body.standings?.find((s) => s.type === 'TOTAL')?.table || [];

  return jsonResponse({
    league: leagueKey,
    leagueLabel: league.label,
    standings: table.map((row) => ({
      position: row.position,
      team: row.team?.name,
      crest: row.team?.crest,
      playedGames: row.playedGames,
      won: row.won,
      draw: row.draw,
      lost: row.lost,
      points: row.points,
      goalsFor: row.goalsFor,
      goalsAgainst: row.goalsAgainst,
      goalDifference: row.goalDifference,
      form: row.form,
    })),
    meta: buildMeta({
      source: 'FOOTBALL_DATA_ORG',
      confidence: 'FEED',
      cached: result.cached,
      fetchedAt: new Date().toISOString(),
    }),
  });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    try {
      if (url.pathname === '/' || url.pathname === '/api/health') {
        return jsonResponse({
          status: 'ok',
          service: 'pitchlens-backend',
          apiKeySet: !!(env.FOOTBALL_DATA_API_KEY || '').trim(),
          time: new Date().toISOString(),
          examples: [
            '/api/fixtures?date=2026-12-20&league=premier_league',
            '/api/standings?league=premier_league',
            '/api/fixtures?date=2026-12-20&league=bri_liga_1',
          ],
        });
      }
      if (url.pathname === '/api/fixtures') {
        return await handleFixtures(request, env, ctx);
      }
      if (url.pathname === '/api/standings') {
        return await handleStandings(request, env, ctx);
      }
      return jsonResponse(
        { error: 'NOT_FOUND', message: `Rute ${url.pathname} tidak ada.` },
        404
      );
    } catch (err) {
      return jsonResponse(
        { error: 'INTERNAL_ERROR', message: err.message || 'Terjadi kesalahan tak terduga.' },
        500
      );
    }
  },
};
