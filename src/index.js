/**
 * PitchLens v3 - Backend Proxy (Cloudflare Worker)
 * -------------------------------------------------
 * File ini FULL REPLACEMENT untuk src/index.js (bukan patch).
 *
 * Endpoint aktif (Tahap 1 - diimplementasikan penuh sekarang):
 *   GET /api/health
 *   GET /api/standings?league={slug}
 *   GET /api/fixtures?date=YYYY-MM-DD&league={slug}
 *   GET /api/match-context?matchId=&homeId=&awayId=&league={slug}   (ON-DEMAND, upstream berat)
 *
 * Endpoint cadangan (Tahap 2/3 - struktur siap, TIDAK wajib dipakai sekarang):
 *   GET  /api/odds?matchKey=            -> baca snapshot D1, available:false jika belum ada data
 *   POST /api/analyze                   -> narator Workers AI (env.AI), fallback prompt teks jika AI belum aktif
 *   GET  /api/signals                   -> baca histori sinyal dari D1
 *   POST /api/signals                   -> simpan sinyal baru ke D1
 *
 * PRINSIP ANTI-HALUSINASI:
 *  - Tidak ada angka yang dikarang. Kalau upstream gagal/kosong, field terkait
 *    dikembalikan sebagai null/available:false/pesan eksplisit, bukan angka
 *    palsu yang terlihat valid.
 *  - D1 (env.DB) BERSIFAT OPSIONAL. Semua query D1 dibungkus try/catch dan
 *    selalu punya jalur fallback (Cache API biasa / available:false) supaya
 *    Worker ini TIDAK CRASH walau kamu belum sempat bind D1 dari dashboard.
 */

// ---------------------------------------------------------------------------
// MAPPING LIGA: slug frontend -> kode kompetisi Football-Data.org.
// Disamakan dengan slug yang SUDAH dipakai frontend index.html (penting:
// sebelumnya backend memakai "uefa_cl", frontend memakai "champions_league"
// -> MISMATCH ini diperbaiki di sini).
// Cek ulang cakupan tier gratis di https://www.football-data.org/coverage
// ---------------------------------------------------------------------------
const SUPPORTED_LEAGUES = {
  premier_league: { code: 'PL', label: 'Premier League' },
  champions_league: { code: 'CL', label: 'UEFA Champions League' },
  la_liga: { code: 'PD', label: 'La Liga' },
  serie_a: { code: 'SA', label: 'Serie A' },
  bundesliga: { code: 'BL1', label: 'Bundesliga' },
  ligue_1: { code: 'FL1', label: 'Ligue 1' },
  eredivisie: { code: 'DED', label: 'Eredivisie' },
  primeira_liga: { code: 'PPL', label: 'Primeira Liga' },
  championship: { code: 'ELC', label: 'EFL Championship' },
  brasileirao: { code: 'BSA', label: 'Brasileirão' },
  world_cup: { code: 'WC', label: 'FIFA World Cup' },
  euro: { code: 'EC', label: 'European Championship' },
};

// Liga yang DIMINTA user tapi TIDAK ada di tier gratis Football-Data.org.
const KNOWN_UNSUPPORTED_LEAGUES = {
  bri_liga_1: 'BRI Liga 1 (Indonesia)',
  j1_league: 'J1 League (Jepang)',
  mls: 'Major League Soccer (AS)',
  liga_mx: 'Liga MX (Meksiko)',
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const HOME_ADV = 1.10; // faktor keunggulan kandang, dipakai model match-context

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

// ---------------------------------------------------------------------------
// LAPIS CACHE: D1 kalau env.DB ter-bind, else Cache API bawaan Cloudflare.
// Semua operasi dibungkus try/catch -> gagal = cache miss, TIDAK melempar
// error ke pemanggil, supaya Worker tetap jalan walau tabel D1 belum dibuat.
// ---------------------------------------------------------------------------
async function cacheGet(env, key) {
  if (env.DB) {
    try {
      const row = await env.DB
        .prepare('SELECT payload, expires_at FROM api_cache WHERE cache_key = ?')
        .bind(key)
        .first();
      if (row && Number(row.expires_at) > Date.now()) {
        return JSON.parse(row.payload);
      }
      return null;
    } catch (e) {
      return null; // tabel belum ada / query gagal -> anggap cache miss
    }
  }
  try {
    const cache = caches.default;
    const req = new Request('https://pitchlens-cache.local/' + encodeURIComponent(key));
    const res = await cache.match(req);
    if (!res) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
}

async function cacheSet(env, key, value, ttlSeconds) {
  const expiresAt = Date.now() + ttlSeconds * 1000;
  if (env.DB) {
    try {
      await env.DB
        .prepare(
          `INSERT INTO api_cache (cache_key, payload, fetched_at, expires_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(cache_key) DO UPDATE SET
             payload = excluded.payload,
             fetched_at = excluded.fetched_at,
             expires_at = excluded.expires_at`
        )
        .bind(key, JSON.stringify(value), Date.now(), expiresAt)
        .run();
    } catch (e) {
      // tabel api_cache belum dibuat -> lewati saja, jangan crash
    }
    return;
  }
  try {
    const cache = caches.default;
    const req = new Request('https://pitchlens-cache.local/' + encodeURIComponent(key));
    const res = new Response(JSON.stringify(value), {
      headers: { 'Cache-Control': `max-age=${ttlSeconds}`, 'Content-Type': 'application/json' },
    });
    await cache.put(req, res);
  } catch (e) {
    // Cache API gagal -> abaikan, bukan fatal
  }
}

// ---------------------------------------------------------------------------
// Panggilan mentah ke Football-Data.org (tanpa cache)
// ---------------------------------------------------------------------------
async function footballDataGet(env, path) {
  const upstreamUrl = `${env.FOOTBALL_DATA_BASE_URL}${path}`;
  let res;
  try {
    res = await fetch(upstreamUrl, { headers: { 'X-Auth-Token': env.FOOTBALL_DATA_API_KEY } });
  } catch (e) {
    return { ok: false, status: 0, error: 'NETWORK_ERROR', message: 'Gagal menghubungi Football-Data.org.' };
  }

  if (res.status === 429) {
    return {
      ok: false,
      status: 429,
      error: 'RATE_LIMITED',
      message: 'Kuota gratis Football-Data.org (10 req/menit) sedang habis. Coba lagi sebentar.',
      retryAfter: res.headers.get('Retry-After') || '60',
    };
  }
  if (res.status === 403 || res.status === 404) {
    return {
      ok: false,
      status: res.status,
      error: res.status === 403 ? 'FORBIDDEN' : 'NOT_FOUND',
      message: `Football-Data.org merespons ${res.status} untuk ${path}. Kemungkinan data tidak tersedia di tier gratis.`,
    };
  }
  if (!res.ok) {
    return { ok: false, status: res.status, error: 'UPSTREAM_ERROR', message: `Football-Data.org merespons status ${res.status}.` };
  }

  try {
    const body = await res.json();
    return { ok: true, status: 200, body };
  } catch (e) {
    return { ok: false, status: 502, error: 'PARSE_ERROR', message: 'Gagal mem-parsing respons Football-Data.org.' };
  }
}

async function cachedFootballDataGet(env, path, cacheKey, ttlSeconds) {
  const cached = await cacheGet(env, cacheKey);
  if (cached) return { ok: true, status: 200, body: cached, cached: true };
  const result = await footballDataGet(env, path);
  if (result.ok) {
    await cacheSet(env, cacheKey, result.body, ttlSeconds);
  }
  return { ...result, cached: false };
}

function buildMeta({ source, cached, fetchedAt, confidence }) {
  return { source, confidence, cached: !!cached, fetchedAt };
}

// Normalisasi 1 objek match mentah Football-Data.org -> bentuk ringkas untuk Match Picker
function normalizeMatch(m) {
  return {
    id: m.id,
    utcDate: m.utcDate,
    status: m.status,
    matchday: m.matchday,
    homeTeam: { id: m.homeTeam?.id, name: m.homeTeam?.name, crest: m.homeTeam?.crest },
    awayTeam: { id: m.awayTeam?.id, name: m.awayTeam?.name, crest: m.awayTeam?.crest },
    score: { fullTime: m.score?.fullTime, halfTime: m.score?.halfTime },
  };
}

function isTodayUTC(dateStr) {
  const todayUTC = new Date().toISOString().slice(0, 10);
  return dateStr === todayUTC;
}

// ---------------------------------------------------------------------------
// Handler: GET /api/fixtures?date=YYYY-MM-DD&league=premier_league
// ---------------------------------------------------------------------------
async function handleFixtures(request, env) {
  const url = new URL(request.url);
  const date = url.searchParams.get('date');
  const leagueKey = url.searchParams.get('league');

  if (!date) {
    return jsonResponse({ error: 'MISSING_PARAM', message: 'Parameter "date" (YYYY-MM-DD) wajib diisi.' }, 400);
  }

  const ttl = isTodayUTC(date) ? 90 : 900; // 90s untuk hari ini, 15 menit untuk tanggal lain

  if (leagueKey && KNOWN_UNSUPPORTED_LEAGUES[leagueKey]) {
    return jsonResponse({
      league: leagueKey,
      leagueLabel: KNOWN_UNSUPPORTED_LEAGUES[leagueKey],
      matches: [],
      meta: buildMeta({ source: 'NOT_COVERED_FREE_TIER', confidence: 'UNAVAILABLE', fetchedAt: new Date().toISOString() }),
      note: 'Liga ini belum tersedia di tier gratis Football-Data.org. Gunakan alur Tier 2 (artikel + AI) atau Tier 3 (manual).',
    });
  }

  if (leagueKey) {
    const league = SUPPORTED_LEAGUES[leagueKey];
    if (!league) {
      return jsonResponse({ error: 'UNKNOWN_LEAGUE', message: `Kunci liga "${leagueKey}" tidak dikenali.` }, 400);
    }
    const cacheKey = `fixtures:${league.code}:${date}`;
    const result = await cachedFootballDataGet(env, `/competitions/${league.code}/matches?dateFrom=${date}&dateTo=${date}`, cacheKey, ttl);
    if (!result.ok) return jsonResponse(result, result.status || 500);

    return jsonResponse({
      league: leagueKey,
      leagueLabel: league.label,
      matches: (result.body.matches || []).map(normalizeMatch),
      meta: buildMeta({ source: 'FOOTBALL_DATA_ORG', confidence: 'FEED', cached: result.cached, fetchedAt: new Date().toISOString() }),
    });
  }

  // Tanpa filter liga -> loop semua liga yang didukung (hati-hati kuota; tiap liga dicache terpisah)
  const allResults = await Promise.all(
    Object.entries(SUPPORTED_LEAGUES).map(async ([key, league]) => {
      const cacheKey = `fixtures:${league.code}:${date}`;
      const result = await cachedFootballDataGet(env, `/competitions/${league.code}/matches?dateFrom=${date}&dateTo=${date}`, cacheKey, ttl);
      if (!result.ok) {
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
    unsupportedLeagues: Object.entries(KNOWN_UNSUPPORTED_LEAGUES).map(([key, label]) => ({ league: key, leagueLabel: label })),
    meta: buildMeta({ source: 'FOOTBALL_DATA_ORG', confidence: 'FEED', fetchedAt: new Date().toISOString() }),
  });
}

// ---------------------------------------------------------------------------
// Handler: GET /api/standings?league=premier_league
// ---------------------------------------------------------------------------
async function handleStandings(request, env) {
  const url = new URL(request.url);
  const leagueKey = url.searchParams.get('league');

  if (!leagueKey) {
    return jsonResponse({ error: 'MISSING_PARAM', message: 'Parameter "league" wajib diisi.' }, 400);
  }

  if (KNOWN_UNSUPPORTED_LEAGUES[leagueKey]) {
    return jsonResponse({
      league: leagueKey,
      leagueLabel: KNOWN_UNSUPPORTED_LEAGUES[leagueKey],
      standings: [],
      meta: buildMeta({ source: 'NOT_COVERED_FREE_TIER', confidence: 'UNAVAILABLE', fetchedAt: new Date().toISOString() }),
    });
  }

  const league = SUPPORTED_LEAGUES[leagueKey];
  if (!league) {
    return jsonResponse({ error: 'UNKNOWN_LEAGUE', message: `Kunci liga "${leagueKey}" tidak dikenali.` }, 400);
  }

  const cacheKey = `standings:${league.code}`;
  const result = await cachedFootballDataGet(env, `/competitions/${league.code}/standings`, cacheKey, 1800); // 30 menit
  if (!result.ok) return jsonResponse(result, result.status || 500);

  const table = result.body.standings?.find((s) => s.type === 'TOTAL')?.table || [];

  return jsonResponse({
    league: leagueKey,
    leagueLabel: league.label,
    standings: table.map((row) => ({
      position: row.position,
      team: row.team?.name,
      teamId: row.team?.id ?? null, // BARU: ditambahkan, field "team" lama tetap dipertahankan
      crest: row.team?.crest,
      playedGames: row.playedGames,
      won: row.won,
      draw: row.draw,
      lost: row.lost,
      points: row.points,
      goalsFor: row.goalsFor,
      goalsAgainst: row.goalsAgainst,
      goalDifference: row.goalDifference,
      form: row.form, // CATATAN: selalu null di tier gratis saat ini, jangan diandalkan
    })),
    meta: buildMeta({ source: 'FOOTBALL_DATA_ORG', confidence: 'FEED', cached: result.cached, fetchedAt: new Date().toISOString() }),
  });
}

// =============================================================================
// MESIN POISSON (dipakai khusus oleh /api/match-context)
// =============================================================================
function factorial(n) {
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}
function poissonPMF(k, lambda) {
  return (Math.pow(lambda, k) * Math.exp(-lambda)) / factorial(k);
}

function buildPoissonMatrix(lamH, lamA, maxG = 6) {
  const matrix = [];
  let total = 0;
  for (let i = 0; i <= maxG; i++) {
    matrix[i] = [];
    const pi = poissonPMF(i, lamH);
    for (let j = 0; j <= maxG; j++) {
      const pj = poissonPMF(j, lamA);
      const p = pi * pj;
      matrix[i][j] = p;
      total += p;
    }
  }
  for (let i = 0; i <= maxG; i++) {
    for (let j = 0; j <= maxG; j++) {
      matrix[i][j] /= total;
    }
  }
  return matrix;
}

function fairOddsFromProb(p) {
  if (!p || p <= 0.0005) return null;
  return Math.round((1 / p) * 100) / 100;
}

// Probabilitas home/draw/away/O-U/BTTS dari matriks Poisson 0..6
function deriveMarketProbs(matrix) {
  const maxG = matrix.length - 1;
  let pH = 0, pD = 0, pA = 0, pO15 = 0, pO25 = 0, pO35 = 0, pBTTS = 0;
  const flat = [];
  for (let i = 0; i <= maxG; i++) {
    for (let j = 0; j <= maxG; j++) {
      const p = matrix[i][j];
      flat.push({ h: i, a: j, p });
      if (i > j) pH += p; else if (i === j) pD += p; else pA += p;
      const tot = i + j;
      if (tot > 1.5) pO15 += p;
      if (tot > 2.5) pO25 += p;
      if (tot > 3.5) pO35 += p;
      if (i > 0 && j > 0) pBTTS += p;
    }
  }
  flat.sort((a, b) => b.p - a.p);
  return {
    pH, pD, pA,
    pO15, pU15: 1 - pO15,
    pO25, pU25: 1 - pO25,
    pO35, pU35: 1 - pO35,
    pBTTS, pBTTSNo: 1 - pBTTS,
    topScores: flat.slice(0, 6).map((s) => ({ score: `${s.h}-${s.a}`, prob: Math.round(s.p * 10000) / 10000 })),
  };
}

// Asian Handicap garis bulat/setengah (push ditangani otomatis karena (i-j)+line
// hanya bisa persis 0 pada garis bulat). Mengembalikan probabilitas home/away
// yang SUDAH dinormalisasi tanpa push (dipakai untuk fair odds).
function calcAH(matrix, lineHome) {
  const maxG = matrix.length - 1;
  let winH = 0, push = 0, winA = 0;
  for (let i = 0; i <= maxG; i++) {
    for (let j = 0; j <= maxG; j++) {
      const p = matrix[i][j];
      const adj = (i - j) + lineHome;
      if (Math.abs(adj) < 1e-9) push += p;
      else if (adj > 0) winH += p;
      else winA += p;
    }
  }
  const active = winH + winA;
  return {
    line: lineHome,
    winHProb: active > 0 ? winH / active : 0.5,
    winAProb: active > 0 ? winA / active : 0.5,
    pushProb: push,
  };
}

// Garis quarter (.25/.75) didekati sebagai rata-rata fair odds dua garis
// tetangga (pendekatan standar yang umum dipakai, BUKAN dekomposisi unit
// stake yang presisi penuh - didokumentasikan apa adanya untuk tool pribadi).
function buildAsianHandicapOdds(matrix) {
  const l05 = calcAH(matrix, -0.5);
  const l10 = calcAH(matrix, -1.0);
  const l15 = calcAH(matrix, -1.5);

  const h_minus05 = fairOddsFromProb(l05.winHProb);
  const h_minus10 = fairOddsFromProb(l10.winHProb);
  const h_minus15 = fairOddsFromProb(l15.winHProb);
  const a_plus05 = fairOddsFromProb(l05.winAProb);
  const a_plus10 = fairOddsFromProb(l10.winAProb);

  const avg = (x, y) => (x != null && y != null ? Math.round(((x + y) / 2) * 100) / 100 : null);

  return {
    h_minus05, h_minus10, h_minus15,
    h_minus075: avg(h_minus05, h_minus10),
    a_plus05, a_plus10,
    a_plus075: avg(a_plus05, a_plus10),
  };
}

function resultLetter(gf, ga) {
  if (gf > ga) return 'W';
  if (gf === ga) return 'D';
  return 'L';
}

// Agregasi daftar match FINISHED jadi {played,w,d,l,gf,ga,ppg} dari sudut
// pandang teamId. Dipakai untuk overall & untuk split venue (karena
// upstream sudah difilter venue=HOME/AWAY sebelum dipanggil fungsi ini).
function aggregateMatches(matches, teamId) {
  let w = 0, d = 0, l = 0, gf = 0, ga = 0, played = 0;
  for (const m of matches) {
    const ft = m.score?.fullTime;
    if (m.status !== 'FINISHED' || ft?.home == null || ft?.away == null) continue;
    const isHome = m.homeTeam?.id === teamId;
    const myGoals = isHome ? ft.home : ft.away;
    const oppGoals = isHome ? ft.away : ft.home;
    played++;
    gf += myGoals;
    ga += oppGoals;
    const res = resultLetter(myGoals, oppGoals);
    if (res === 'W') w++; else if (res === 'D') d++; else l++;
  }
  const points = w * 3 + d;
  return {
    played, w, d, l, gf, ga,
    gfAvg: played > 0 ? gf / played : 0,
    gaAvg: played > 0 ? ga / played : 0,
    ppg: played > 0 ? points / played : 0,
  };
}

function getTeamName(matches, teamId) {
  for (const m of matches) {
    if (m.homeTeam?.id === teamId) return m.homeTeam.name;
    if (m.awayTeam?.id === teamId) return m.awayTeam.name;
  }
  return null;
}

function buildFormAndRecent(matchesSortedDesc, teamId, limit) {
  const finished = matchesSortedDesc.filter((m) => m.status === 'FINISHED' && m.score?.fullTime?.home != null);
  const slice = finished.slice(0, limit);
  const form = slice.map((m) => {
    const isHome = m.homeTeam?.id === teamId;
    const gf = isHome ? m.score.fullTime.home : m.score.fullTime.away;
    const ga = isHome ? m.score.fullTime.away : m.score.fullTime.home;
    return resultLetter(gf, ga);
  });
  const recentMatches = slice.map((m) => {
    const isHome = m.homeTeam?.id === teamId;
    const gf = isHome ? m.score.fullTime.home : m.score.fullTime.away;
    const ga = isHome ? m.score.fullTime.away : m.score.fullTime.home;
    return {
      date: m.utcDate,
      opponent: isHome ? m.awayTeam?.name : m.homeTeam?.name,
      venue: isHome ? 'H' : 'A',
      gf, ga,
      result: resultLetter(gf, ga),
      competition: m.competition?.name || null,
    };
  });
  let restDays = null;
  if (slice.length > 0) {
    const lastDate = new Date(slice[0].utcDate);
    restDays = Math.max(0, Math.floor((Date.now() - lastDate.getTime()) / (1000 * 60 * 60 * 24)));
  }
  return { form, recentMatches, restDays };
}

function sortMatchesDesc(matches) {
  return [...matches].sort((a, b) => new Date(b.utcDate) - new Date(a.utcDate));
}

function buildRedFlags({ homeOverallPlayed, awayOverallPlayed, homeRestDays, awayRestDays, h2hAvailable }) {
  const flags = [];
  if (homeOverallPlayed < 5 || awayOverallPlayed < 5) flags.push('LOW_SAMPLE');
  const restValues = [homeRestDays, awayRestDays].filter((v) => v != null);
  if (restValues.length && Math.min(...restValues) < 3) flags.push('REST_UNDER_3D');
  if (!h2hAvailable) flags.push('H2H_UNAVAILABLE');
  return flags;
}

function buildLean({ probs, fairOdds, homeName, awayName }, redFlags) {
  const candidates = [
    { label: `${homeName || 'Home'} Menang (1X2)`, prob: probs.pH, fairOdds: fairOdds.oneXTwo.home },
    { label: `${awayName || 'Away'} Menang (1X2)`, prob: probs.pA, fairOdds: fairOdds.oneXTwo.away },
    { label: 'Over 2.5 Gol', prob: probs.pO25, fairOdds: fairOdds.overUnder.o25 },
    { label: 'Under 2.5 Gol', prob: probs.pU25, fairOdds: fairOdds.overUnder.u25 },
    { label: 'BTTS Yes', prob: probs.pBTTS, fairOdds: fairOdds.btts.yes },
  ].filter((c) => c.fairOdds != null);
  candidates.sort((a, b) => b.prob - a.prob);
  const top = candidates[0];

  let primaryMarket = 'Tidak ada pasar dominan — cek manual / tunggu info lineup.';
  if (top && top.prob >= 0.55) {
    primaryMarket = `${top.label} (fair odds >= ${top.fairOdds})`;
  }

  let skipReason = null;
  if (redFlags.includes('LOW_SAMPLE') && redFlags.includes('H2H_UNAVAILABLE')) {
    skipReason = 'Sampel data kecil dan H2H tidak tersedia — rekomendasi model berisiko tinggi, sebaiknya skip atau verifikasi manual.';
  }

  return { primaryMarket, skipReason };
}

function computeH2HSummary(h2hMatches, homeId, awayId) {
  let homeWins = 0, draws = 0, awayWins = 0, totalGoals = 0, btts = 0, over25 = 0, counted = 0;
  const matches = [];
  for (const m of h2hMatches) {
    const ft = m.score?.fullTime;
    if (ft?.home == null || ft?.away == null) continue;
    const hId = m.homeTeam?.id, aId = m.awayTeam?.id;
    // Gol milik tim yang akan menjadi "home" di laga mendatang vs tim "away"
    const goalsForUpcomingHome = hId === homeId ? ft.home : aId === homeId ? ft.away : null;
    const goalsForUpcomingAway = hId === awayId ? ft.home : aId === awayId ? ft.away : null;
    if (goalsForUpcomingHome == null || goalsForUpcomingAway == null) continue;

    counted++;
    totalGoals += ft.home + ft.away;
    if (ft.home > 0 && ft.away > 0) btts++;
    if (ft.home + ft.away > 2.5) over25++;
    if (goalsForUpcomingHome > goalsForUpcomingAway) homeWins++;
    else if (goalsForUpcomingHome === goalsForUpcomingAway) draws++;
    else awayWins++;

    matches.push({
      date: m.utcDate,
      homeTeam: m.homeTeam?.name,
      awayTeam: m.awayTeam?.name,
      scoreHome: ft.home,
      scoreAway: ft.away,
    });
  }
  if (counted === 0) {
    return { available: false, summary: null, matches: [] };
  }
  return {
    available: true,
    summary: {
      total: counted,
      homeWins, draws, awayWins,
      avgGoals: Math.round((totalGoals / counted) * 100) / 100,
      bttsPct: Math.round((btts / counted) * 1000) / 10,
      over25Pct: Math.round((over25 / counted) * 1000) / 10,
    },
    matches,
  };
}

// ---------------------------------------------------------------------------
// Handler: GET /api/match-context?matchId=&homeId=&awayId=&league=
// ON-DEMAND SAJA - jangan dipanggil saat render daftar jadwal.
// ---------------------------------------------------------------------------
async function handleMatchContext(request, env) {
  const url = new URL(request.url);
  const matchId = url.searchParams.get('matchId');
  const homeId = url.searchParams.get('homeId');
  const awayId = url.searchParams.get('awayId');
  const league = url.searchParams.get('league') || null;

  if (!matchId || !homeId || !awayId) {
    return jsonResponse({ error: 'MISSING_PARAM', message: 'Parameter "matchId", "homeId", dan "awayId" wajib diisi.' }, 400);
  }

  const homeIdNum = Number(homeId);
  const awayIdNum = Number(awayId);
  const cacheKey = `match-context:${matchId}`;

  const cached = await cacheGet(env, cacheKey);
  if (cached) {
    return jsonResponse({ ...cached, source: 'cache' });
  }

  // 5 panggilan upstream: overall + split per tim, plus H2H.
  const [homeOverallRes, homeSplitRes, awayOverallRes, awaySplitRes, h2hRes] = await Promise.all([
    footballDataGet(env, `/teams/${homeId}/matches?status=FINISHED&limit=10`),
    footballDataGet(env, `/teams/${homeId}/matches?status=FINISHED&limit=10&venue=HOME`),
    footballDataGet(env, `/teams/${awayId}/matches?status=FINISHED&limit=10`),
    footballDataGet(env, `/teams/${awayId}/matches?status=FINISHED&limit=10&venue=AWAY`),
    footballDataGet(env, `/matches/${matchId}/head2head?limit=10`),
  ]);

  // Data overall home/away WAJIB ada untuk bisa menghitung model; kalau gagal, jangan mengarang.
  if (!homeOverallRes.ok) return jsonResponse(homeOverallRes, homeOverallRes.status || 502);
  if (!awayOverallRes.ok) return jsonResponse(awayOverallRes, awayOverallRes.status || 502);

  const homeOverallMatches = sortMatchesDesc(homeOverallRes.body.matches || []);
  const awayOverallMatches = sortMatchesDesc(awayOverallRes.body.matches || []);

  // Split venue bersifat "nice to have" - kalau gagal, degradasi anggun ke overall saja.
  const homeSplitMatches = homeSplitRes.ok ? (homeSplitRes.body.matches || []) : [];
  const awaySplitMatches = awaySplitRes.ok ? (awaySplitRes.body.matches || []) : [];

  const homeOverallAgg = aggregateMatches(homeOverallMatches, homeIdNum);
  const awayOverallAgg = aggregateMatches(awayOverallMatches, awayIdNum);
  const homeSplitAgg = homeSplitMatches.length ? aggregateMatches(homeSplitMatches, homeIdNum) : homeOverallAgg;
  const awaySplitAgg = awaySplitMatches.length ? aggregateMatches(awaySplitMatches, awayIdNum) : awayOverallAgg;

  const homeFormInfo = buildFormAndRecent(homeOverallMatches, homeIdNum, 10);
  const awayFormInfo = buildFormAndRecent(awayOverallMatches, awayIdNum, 10);

  const homeName = getTeamName(homeOverallMatches, homeIdNum);
  const awayName = getTeamName(awayOverallMatches, awayIdNum);

  // H2H - graceful fallback kalau 403/404/kosong
  let h2h = { available: false, summary: null, matches: [] };
  if (h2hRes.ok) {
    h2h = computeH2HSummary(h2hRes.body.matches || [], homeIdNum, awayIdNum);
  }

  // --- Model Poisson ---
  const recent5 = (agg0, matches, teamId) => {
    const finished = matches.filter((m) => m.status === 'FINISHED' && m.score?.fullTime?.home != null).slice(0, 5);
    return aggregateMatches(finished, teamId);
  };
  const homeRecent5Agg = recent5(homeOverallAgg, homeOverallMatches, homeIdNum);
  const awayRecent5Agg = recent5(awayOverallAgg, awayOverallMatches, awayIdNum);

  const blend = (splitAgg, recentAgg, overallAgg, field) => {
    const splitVal = splitAgg.played >= 3 ? splitAgg[field] : overallAgg[field];
    const recentVal = recentAgg.played > 0 ? recentAgg[field] : overallAgg[field];
    return 0.6 * splitVal + 0.4 * recentVal;
  };

  const homeAttack = blend(homeSplitAgg, homeRecent5Agg, homeOverallAgg, 'gfAvg');
  const homeDefenseAllowed = blend(homeSplitAgg, homeRecent5Agg, homeOverallAgg, 'gaAvg');
  const awayAttack = blend(awaySplitAgg, awayRecent5Agg, awayOverallAgg, 'gfAvg');
  const awayDefenseAllowed = blend(awaySplitAgg, awayRecent5Agg, awayOverallAgg, 'gaAvg');

  let lambdaHome = ((homeAttack + awayDefenseAllowed) / 2) * HOME_ADV;
  let lambdaAway = ((awayAttack + homeDefenseAllowed) / 2) / Math.sqrt(HOME_ADV);
  lambdaHome = Math.max(0.2, Math.min(4.5, lambdaHome));
  lambdaAway = Math.max(0.2, Math.min(4.5, lambdaAway));

  const matrix = buildPoissonMatrix(lambdaHome, lambdaAway);
  const probs = deriveMarketProbs(matrix);
  const ah = buildAsianHandicapOdds(matrix);

  const fairOdds = {
    oneXTwo: { home: fairOddsFromProb(probs.pH), draw: fairOddsFromProb(probs.pD), away: fairOddsFromProb(probs.pA) },
    overUnder: {
      o15: fairOddsFromProb(probs.pO15), u15: fairOddsFromProb(probs.pU15),
      o25: fairOddsFromProb(probs.pO25), u25: fairOddsFromProb(probs.pU25),
      o35: fairOddsFromProb(probs.pO35), u35: fairOddsFromProb(probs.pU35),
    },
    btts: { yes: fairOddsFromProb(probs.pBTTS), no: fairOddsFromProb(probs.pBTTSNo) },
    ah,
    topScores: probs.topScores,
  };

  const redFlags = buildRedFlags({
    homeOverallPlayed: homeOverallAgg.played,
    awayOverallPlayed: awayOverallAgg.played,
    homeRestDays: homeFormInfo.restDays,
    awayRestDays: awayFormInfo.restDays,
    h2hAvailable: h2h.available,
  });

  const lean = buildLean({ probs, fairOdds, homeName, awayName }, redFlags);

  const response = {
    matchId: Number(matchId),
    league,
    source: 'live',
    home: {
      id: homeIdNum,
      name: homeName,
      form5: homeFormInfo.form.slice(0, 5),
      form10: homeFormInfo.form,
      overall: { played: homeOverallAgg.played, w: homeOverallAgg.w, d: homeOverallAgg.d, l: homeOverallAgg.l, gf: homeOverallAgg.gf, ga: homeOverallAgg.ga, ppg: Math.round(homeOverallAgg.ppg * 100) / 100 },
      homeSplit: { played: homeSplitAgg.played, w: homeSplitAgg.w, d: homeSplitAgg.d, l: homeSplitAgg.l, gf: homeSplitAgg.gf, ga: homeSplitAgg.ga, ppg: Math.round(homeSplitAgg.ppg * 100) / 100 },
      restDays: homeFormInfo.restDays,
      recentMatches: homeFormInfo.recentMatches,
    },
    away: {
      id: awayIdNum,
      name: awayName,
      form5: awayFormInfo.form.slice(0, 5),
      form10: awayFormInfo.form,
      overall: { played: awayOverallAgg.played, w: awayOverallAgg.w, d: awayOverallAgg.d, l: awayOverallAgg.l, gf: awayOverallAgg.gf, ga: awayOverallAgg.ga, ppg: Math.round(awayOverallAgg.ppg * 100) / 100 },
      awaySplit: { played: awaySplitAgg.played, w: awaySplitAgg.w, d: awaySplitAgg.d, l: awaySplitAgg.l, gf: awaySplitAgg.gf, ga: awaySplitAgg.ga, ppg: Math.round(awaySplitAgg.ppg * 100) / 100 },
      restDays: awayFormInfo.restDays,
      recentMatches: awayFormInfo.recentMatches,
    },
    h2h,
    model: {
      lambdaHome: Math.round(lambdaHome * 100) / 100,
      lambdaAway: Math.round(lambdaAway * 100) / 100,
      sampleWarning: redFlags.includes('LOW_SAMPLE'),
      fairOdds,
      lean,
      redFlags,
    },
    oddsNote: 'Tahap 2: bandingkan manual fairOdds vs odds bandar sebelum API odds diaktifkan. Gunakan input odds cepat di frontend untuk hitung EV instan.',
  };

  await cacheSet(env, cacheKey, response, 1800); // 30 menit
  return jsonResponse(response);
}

// =============================================================================
// ENDPOINT CADANGAN TAHAP 2/3 (struktur siap, belum wajib aktif)
// =============================================================================

// GET /api/odds?matchKey=... -> baca snapshot D1 (opening vs current per market/selection)
async function handleOddsGet(request, env) {
  const url = new URL(request.url);
  const matchKey = url.searchParams.get('matchKey');
  if (!matchKey) {
    return jsonResponse({ error: 'MISSING_PARAM', message: 'Parameter "matchKey" wajib diisi.' }, 400);
  }
  if (!env.DB) {
    return jsonResponse({
      matchKey, available: false,
      message: 'D1 belum di-bind. Fitur snapshot odds otomatis akan aktif di Tahap 2 setelah provider odds disambungkan.',
    });
  }
  try {
    const { results } = await env.DB
      .prepare('SELECT bookmaker, market, selection, line, price, captured_at FROM odds_snapshots WHERE match_key = ? ORDER BY captured_at ASC')
      .bind(matchKey)
      .all();
    if (!results || results.length === 0) {
      return jsonResponse({ matchKey, available: false, message: 'Belum ada snapshot odds tersimpan untuk match ini.' });
    }
    const groups = {};
    for (const row of results) {
      const gk = `${row.market}|${row.selection}|${row.line ?? ''}`;
      if (!groups[gk]) groups[gk] = { market: row.market, selection: row.selection, line: row.line, bookmaker: row.bookmaker, rows: [] };
      groups[gk].rows.push({ price: row.price, capturedAt: row.captured_at });
    }
    const markets = Object.values(groups).map((g) => ({
      market: g.market,
      selection: g.selection,
      line: g.line,
      bookmaker: g.bookmaker,
      opening: g.rows[0],
      current: g.rows[g.rows.length - 1],
    }));
    return jsonResponse({ matchKey, available: true, markets });
  } catch (e) {
    return jsonResponse({ matchKey, available: false, message: 'Gagal membaca tabel odds_snapshots (kemungkinan belum dibuat via D1 Console).' });
  }
}

function buildFallbackPrompt(body) {
  const d = body?.home?.name && body?.away?.name ? `${body.home.name} vs ${body.away.name}` : 'laga ini';
  return `Analisa singkat ${d} dalam Bahasa Indonesia (4 poin: Gambaran Taktis, Risiko/Red Flag, Pasar Paling Masuk Akal, Skenario Kejutan) berdasarkan data JSON berikut. Jangan mengarang fakta di luar data ini:\n\n${JSON.stringify(body, null, 2)}`;
}

// POST /api/analyze -> narator Workers AI (gratis via env.AI), fallback prompt teks
async function handleAnalyze(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'INVALID_BODY', message: 'Body harus JSON valid.' }, 400);
  }

  if (!env.AI) {
    return jsonResponse({
      available: false,
      message: 'Workers AI (env.AI) belum di-bind. Aktifkan lewat wrangler.toml ([ai] binding="AI") lalu redeploy, atau pakai tombol Salin Prompt di frontend sebagai cadangan.',
      fallbackPrompt: buildFallbackPrompt(body),
    });
  }

  const prompt = buildFallbackPrompt(body);
  try {
    const aiResult = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
      messages: [
        { role: 'system', content: 'Kamu analis sepak bola yang jujur dan hati-hati, tidak pernah mengarang fakta di luar data yang diberikan, dan selalu menyebut ini estimasi statistik bukan jaminan hasil.' },
        { role: 'user', content: prompt },
      ],
    });
    const text = aiResult?.response || aiResult?.result?.response;
    if (!text) throw new Error('Empty AI response');
    return jsonResponse({ available: true, narrative: text, source: 'workers-ai' });
  } catch (e) {
    return jsonResponse({
      available: false,
      message: 'Panggilan Workers AI gagal/limit. Pakai tombol Salin Prompt di frontend sebagai cadangan.',
      fallbackPrompt: prompt,
    });
  }
}

// GET /api/signals -> histori sinyal dari D1
async function handleSignalsGet(request, env) {
  if (!env.DB) {
    return jsonResponse({ available: false, signals: [], message: 'D1 belum di-bind.' });
  }
  try {
    const { results } = await env.DB
      .prepare('SELECT * FROM model_signals ORDER BY created_at DESC LIMIT 50')
      .all();
    return jsonResponse({ available: true, signals: results || [] });
  } catch (e) {
    return jsonResponse({ available: false, signals: [], message: 'Gagal membaca tabel model_signals (kemungkinan belum dibuat).' });
  }
}

// POST /api/signals -> simpan sinyal baru ke D1
async function handleSignalsPost(request, env) {
  if (!env.DB) {
    return jsonResponse({ error: 'DB_NOT_BOUND', message: 'D1 belum di-bind, tidak bisa menyimpan sinyal.' }, 503);
  }
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'INVALID_BODY', message: 'Body harus JSON valid.' }, 400);
  }

  const required = ['match_key', 'league', 'home_team', 'away_team', 'kickoff_utc', 'market', 'selection', 'model_prob', 'fair_odds', 'recommendation'];
  const missing = required.filter((k) => body[k] === undefined || body[k] === null);
  if (missing.length) {
    return jsonResponse({ error: 'MISSING_FIELDS', message: `Field wajib belum diisi: ${missing.join(', ')}` }, 400);
  }

  try {
    const result = await env.DB
      .prepare(
        `INSERT INTO model_signals
          (match_key, league, home_team, away_team, kickoff_utc, market, selection, line,
           model_prob, fair_odds, opening_odds, opening_line, closing_odds, closing_line,
           ev_at_pick, recommendation, red_flags, actual_result, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        body.match_key, body.league, body.home_team, body.away_team, body.kickoff_utc,
        body.market, body.selection, body.line ?? null,
        body.model_prob, body.fair_odds, body.opening_odds ?? null, body.opening_line ?? null,
        body.closing_odds ?? null, body.closing_line ?? null, body.ev_at_pick ?? null,
        body.recommendation, body.red_flags ? JSON.stringify(body.red_flags) : null,
        body.actual_result ?? null, Date.now()
      )
      .run();
    return jsonResponse({ ok: true, id: result.meta?.last_row_id ?? null });
  } catch (e) {
    return jsonResponse({ error: 'DB_WRITE_FAILED', message: 'Gagal menyimpan ke model_signals (cek tabel sudah dibuat via D1 Console).' }, 500);
  }
}

// ---------------------------------------------------------------------------
// Router utama Worker
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    try {
      if (url.pathname === '/api/health') {
        return jsonResponse({ status: 'ok', time: new Date().toISOString(), d1Bound: !!env.DB, workersAiBound: !!env.AI });
      }
      if (url.pathname === '/api/fixtures') return await handleFixtures(request, env);
      if (url.pathname === '/api/standings') return await handleStandings(request, env);
      if (url.pathname === '/api/match-context') return await handleMatchContext(request, env);

      if (url.pathname === '/api/odds' && request.method === 'GET') return await handleOddsGet(request, env);
      if (url.pathname === '/api/analyze' && request.method === 'POST') return await handleAnalyze(request, env);
      if (url.pathname === '/api/signals' && request.method === 'GET') return await handleSignalsGet(request, env);
      if (url.pathname === '/api/signals' && request.method === 'POST') return await handleSignalsPost(request, env);

      return jsonResponse({ error: 'NOT_FOUND', message: `Rute ${url.pathname} (${request.method}) tidak ada.` }, 404);
    } catch (err) {
      return jsonResponse({ error: 'INTERNAL_ERROR', message: err.message || 'Terjadi kesalahan tak terduga.' }, 500);
    }
  },
};
