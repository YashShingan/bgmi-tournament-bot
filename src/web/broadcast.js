import { config } from '../config.js';
import { q } from '../db.js';
import { getGuildSettings } from '../settings.js';
import { activeStage, activeTournament, formatWhen, standingsRows } from '../shared.js';

/**
 * Return sanitized public live snapshot (zero room credentials, zero PII/Discord IDs).
 */
export async function buildLiveBroadcastPayload(guildId = config.guildId) {
  const settings = await getGuildSettings(guildId);
  const tournament = await activeTournament(guildId);
  if (!tournament) {
    return {
      active: false,
      tournament: null,
      stage: null,
      streamUrl: settings.streamUrl || '',
      timezone: settings.timezone,
      standings: [],
      lobbies: [],
      updatedAt: new Date().toISOString()
    };
  }

  const stage = await activeStage(tournament.id);
  const standings = stage
    ? await standingsRows(stage.id, tournament.id, undefined, stage.round_number)
    : [];

  const matches = stage
    ? await q(
        `SELECT id, match_number, lobby_name, scheduled_at, notes
         FROM matches
         WHERE stage_id = $1 AND status = 'PUBLISHED'
         ORDER BY day_date, match_number, lobby_name`,
        [stage.id]
      )
    : [];

  const matchIds = matches.map(m => m.id);
  const slots = matchIds.length
    ? await q(
        `SELECT mt.match_id, mt.slot, mt.check_in_status, t.tag, t.name
         FROM match_teams mt
         JOIN teams t ON t.id = mt.team_id
         WHERE mt.match_id = ANY($1::text[])
         ORDER BY mt.match_id, mt.slot`,
        [matchIds]
      )
    : [];

  const byMatch = new Map();
  for (const s of slots) {
    if (!byMatch.has(s.match_id)) byMatch.set(s.match_id, []);
    byMatch.get(s.match_id).push({
      slot: s.slot,
      tag: s.tag,
      name: s.name,
      checkedIn: s.check_in_status === 'CHECKED_IN'
    });
  }

  return {
    active: true,
    tournament: {
      name: tournament.name,
      status: tournament.status,
      teamSize: tournament.team_size,
      maxSubs: tournament.max_subs
    },
    stage: stage
      ? {
          id: stage.id,
          name: stage.name,
          roundNumber: stage.round_number,
          status: stage.status
        }
      : null,
    streamUrl: settings.streamUrl || '',
    timezone: settings.timezone,
    standings: standings.map((r, idx) => ({
      rank: idx + 1,
      tag: r.tag,
      name: r.name,
      matchesPlayed: r.matches_played || 0,
      wwcd: r.wwcd || 0,
      placementPoints: r.placement_points || 0,
      killPoints: r.kill_points || 0,
      kills: r.total_kills || 0,
      totalPoints: r.cumulative_points || 0
    })),
    lobbies: matches.map(m => ({
      matchNumber: m.match_number,
      lobbyName: m.lobby_name,
      scheduledAt: m.scheduled_at,
      whenText: formatWhen(m.scheduled_at, settings.timezone),
      notes: m.notes || '',
      teams: byMatch.get(m.id) || []
    })),
    updatedAt: new Date().toISOString()
  };
}

function renderOverlayHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>BGMI Live Broadcast Overlay</title>
  <style>
    :root {
      --glass: rgba(11, 15, 25, 0.86);
      --border: rgba(255, 255, 255, 0.14);
      --gold: #f5b942;
      --accent: #5865f2;
      --green: #23a55a;
      --text: #f8fafc;
      --muted: #94a3b8;
      --sans: "Segoe UI", system-ui, -apple-system, sans-serif;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: transparent;
      font-family: var(--sans);
      color: var(--text);
      overflow: hidden;
    }
    body.preview {
      background: radial-gradient(circle at top left, #1b2440, #0b0e16 65%);
      min-height: 100vh;
      padding: 24px;
    }
    .board {
      width: 680px;
      max-width: 96vw;
      margin: 18px;
      background: var(--glass);
      backdrop-filter: blur(12px);
      border: 1px solid var(--border);
      border-radius: 14px;
      overflow: hidden;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55);
      animation: slideIn 0.45s cubic-bezier(0.22, 1, 0.36, 1);
    }
    @keyframes slideIn {
      from { opacity: 0; transform: translateY(14px); }
      to { opacity: 1; transform: translateY(0); }
    }
    .board-head {
      padding: 14px 18px;
      background: linear-gradient(90deg, rgba(88, 101, 242, 0.35), rgba(245, 185, 66, 0.18));
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
    }
    .board-head h1 { margin: 0; font-size: 1.08rem; letter-spacing: 0.03em; text-transform: uppercase; }
    .live-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 0.72rem;
      font-weight: 800;
      padding: 4px 10px;
      border-radius: 999px;
      background: rgba(239, 68, 68, 0.22);
      border: 1px solid rgba(239, 68, 68, 0.65);
      color: #fecaca;
    }
    .live-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #ef4444;
      animation: blink 1.2s infinite;
    }
    @keyframes blink { 0%, 100% { opacity: 1; } 50% { opacity: 0.25; } }

    table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
    th {
      text-align: left;
      padding: 9px 12px;
      color: var(--muted);
      font-size: 0.72rem;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      border-bottom: 1px solid var(--border);
    }
    td { padding: 8px 12px; border-bottom: 1px solid rgba(255, 255, 255, 0.06); }
    tr.top-1 td:first-child { color: #ffd700; font-weight: 800; }
    tr.top-2 td:first-child { color: #e2e8f0; font-weight: 800; }
    tr.top-3 td:first-child { color: #f59e0b; font-weight: 800; }
    .tag {
      display: inline-block;
      padding: 2px 7px;
      border-radius: 5px;
      background: rgba(88, 101, 242, 0.28);
      border: 1px solid rgba(88, 101, 242, 0.5);
      font-weight: 800;
      font-size: 0.76rem;
      margin-right: 6px;
    }
    .pts { font-weight: 800; color: var(--gold); text-align: right; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }

    /* Ticker mode for OBS bottom lower-third */
    .ticker-bar {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      height: 48px;
      background: var(--glass);
      border-top: 2px solid var(--gold);
      display: flex;
      align-items: center;
      padding: 0 18px;
      gap: 18px;
    }
    .ticker-label {
      font-weight: 800;
      font-size: 0.78rem;
      text-transform: uppercase;
      background: var(--gold);
      color: #111827;
      padding: 4px 10px;
      border-radius: 6px;
      white-space: nowrap;
    }
    .ticker-track {
      flex: 1;
      overflow: hidden;
      white-space: nowrap;
      font-size: 0.9rem;
    }
    .ticker-items {
      display: inline-block;
      animation: marquee 28s linear infinite;
    }
    @keyframes marquee {
      0% { transform: translateX(0); }
      100% { transform: translateX(-50%); }
    }
    .lobby-grid {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 6px;
      padding: 12px 14px;
    }
    .slot-chip {
      background: rgba(255,255,255,0.05);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 6px 10px;
      display: flex;
      justify-content: space-between;
      font-size: 0.82rem;
    }
  </style>
</head>
<body>
  <div id="root"></div>
  <script>
    const params = new URLSearchParams(location.search);
    const mode = params.get('mode') || 'leaderboard';
    const limit = Math.max(4, Math.min(25, Number(params.get('limit')) || 16));
    const refreshSec = Math.max(2, Math.min(60, Number(params.get('refresh')) || 5));
    const matchFilter = Number(params.get('match')) || 1;
    if (params.get('bg') === 'dark') document.body.classList.add('preview');

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    async function load() {
      const res = await fetch('/api/live');
      const data = await res.json();
      const root = document.getElementById('root');

      if (!data.active) {
        root.innerHTML = '<div class="board"><div class="board-head"><h1>BGMI Live Broadcast</h1><span class="live-pill"><span class="live-dot"></span>STANDBY</span></div><div style="padding:18px;color:#94a3b8;">Waiting for active tournament...</div></div>';
        return;
      }

      if (mode === 'ticker') {
        const items = data.standings.slice(0, 12).map(r =>
          '<span style="margin-right:28px;"><strong>#' + r.rank + ' [' + esc(r.tag) + ']</strong> ' + esc(r.name) + ' — <span style="color:#f5b942;font-weight:700;">' + r.totalPoints + ' pts</span> (' + r.kills + ' kills)</span>'
        ).join('');
        root.innerHTML = '<div class="ticker-bar"><span class="ticker-label">' + esc(data.stage?.name || data.tournament.name) + '</span><div class="ticker-track"><div class="ticker-items">' + items + items + '</div></div></div>';
        return;
      }

      if (mode === 'lobby') {
        const lobby = data.lobbies.find(l => l.matchNumber === matchFilter) || data.lobbies[0];
        if (!lobby) {
          root.innerHTML = '<div class="board"><div class="board-head"><h1>' + esc(data.tournament.name) + '</h1></div><div style="padding:18px;color:#94a3b8;">No published lobbies yet.</div></div>';
          return;
        }
        root.innerHTML = '<div class="board"><div class="board-head"><h1>M' + lobby.matchNumber + ' • Lobby ' + esc(lobby.lobbyName) + (lobby.notes ? ' • ' + esc(lobby.notes) : '') + '</h1><span class="live-pill"><span class="live-dot"></span>LIVE</span></div><div class="lobby-grid">' +
          lobby.teams.map(t => '<div class="slot-chip"><span><strong>#' + t.slot + '</strong> <span class="tag">' + esc(t.tag) + '</span>' + esc(t.name) + '</span><span>' + (t.checkedIn ? '✅' : '⏳') + '</span></div>').join('') +
        '</div></div>';
        return;
      }

      const rows = data.standings.slice(0, limit);
      root.innerHTML = '<div class="board">' +
        '<div class="board-head"><div><h1>' + esc(data.tournament.name) + ' — ' + esc(data.stage?.name || '') + '</h1></div><span class="live-pill"><span class="live-dot"></span>LIVE</span></div>' +
        '<table><thead><tr><th>#</th><th>Team</th><th class="num">M</th><th class="num">🍗</th><th class="num">Place</th><th class="num">Kills</th><th class="num">Total</th></tr></thead><tbody>' +
        rows.map(r => '<tr class="top-' + r.rank + '"><td>' + r.rank + '</td><td><span class="tag">' + esc(r.tag) + '</span>' + esc(r.name) + '</td><td class="num">' + r.matchesPlayed + '</td><td class="num">' + r.wwcd + '</td><td class="num">' + r.placementPoints + '</td><td class="num">' + r.kills + '</td><td class="pts">' + r.totalPoints + '</td></tr>').join('') +
        '</tbody></table></div>';
    }

    load().catch(() => {});
    setInterval(() => load().catch(() => {}), refreshSec * 1000);
  </script>
</body>
</html>`;
}

function renderSpectatorHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>BGMI Tournament — Live Standings &amp; Brackets</title>
  <style>
    :root {
      --bg: #0b0f19;
      --card: #151b2b;
      --border: #273047;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #5865f2;
      --gold: #f5b942;
      --green: #23a55a;
      --sans: "Segoe UI", system-ui, -apple-system, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: var(--sans);
      background: radial-gradient(circle at top right, #1b2546, var(--bg) 52%);
      color: var(--text);
      min-height: 100vh;
    }
    header {
      max-width: 1160px;
      margin: 0 auto;
      padding: 24px 20px 12px;
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 14px;
    }
    h1 { margin: 0; font-size: 1.45rem; }
    .sub { color: var(--muted); font-size: 0.9rem; margin-top: 4px; }
    .actions { display: flex; gap: 10px; flex-wrap: wrap; }
    a.btn {
      text-decoration: none;
      color: #fff;
      background: var(--accent);
      padding: 9px 14px;
      border-radius: 8px;
      font-weight: 700;
      font-size: 0.86rem;
    }
    a.btn.secondary { background: var(--card); border: 1px solid var(--border); color: var(--text); }
    main {
      max-width: 1160px;
      margin: 12px auto 40px;
      padding: 0 20px;
      display: grid;
      grid-template-columns: 1.25fr 0.85fr;
      gap: 18px;
    }
    @media (max-width: 900px) { main { grid-template-columns: 1fr; } }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 18px;
    }
    .card h2 { margin: 0 0 12px; font-size: 1.05rem; }
    table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
    th {
      text-align: left;
      padding: 8px 10px;
      color: var(--muted);
      font-size: 0.74rem;
      text-transform: uppercase;
      border-bottom: 1px solid var(--border);
    }
    td { padding: 9px 10px; border-bottom: 1px solid rgba(255,255,255,0.06); }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .pts { text-align: right; font-weight: 800; color: var(--gold); }
    .tag {
      display: inline-block;
      padding: 2px 7px;
      border-radius: 5px;
      background: rgba(88,101,242,0.22);
      border: 1px solid rgba(88,101,242,0.45);
      font-weight: 700;
      font-size: 0.76rem;
      margin-right: 6px;
    }
    .lobby {
      background: #101522;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
      margin-bottom: 10px;
    }
    .lobby strong { display: block; margin-bottom: 4px; }
    .lobby small { color: var(--muted); display: block; margin-bottom: 8px; }
    .teams { display: flex; flex-wrap: wrap; gap: 6px; font-size: 0.78rem; }
    .chip { background: #1a2234; border: 1px solid var(--border); border-radius: 6px; padding: 3px 7px; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1 id="title">BGMI Live Standings</h1>
      <div class="sub" id="subtitle">Auto-refreshing every 10 seconds</div>
    </div>
    <div class="actions" id="links">
      <a class="btn secondary" href="/overlay?bg=dark" target="_blank">OBS Leaderboard Overlay</a>
      <a class="btn secondary" href="/overlay?mode=ticker&bg=dark" target="_blank">OBS Ticker</a>
    </div>
  </header>
  <main>
    <section class="card">
      <h2>Live Standings</h2>
      <div id="standings">Loading...</div>
    </section>
    <section class="card">
      <h2>Published Lobbies</h2>
      <div id="lobbies">Loading...</div>
    </section>
  </main>
  <script>
    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }
    async function refresh() {
      const res = await fetch('/api/live');
      const data = await res.json();
      if (!data.active) {
        document.getElementById('title').textContent = 'No Active Tournament';
        document.getElementById('standings').textContent = 'Waiting for staff to start an event.';
        document.getElementById('lobbies').textContent = '—';
        return;
      }
      document.getElementById('title').textContent = data.tournament.name + ' — ' + (data.stage?.name || '');
      document.getElementById('subtitle').textContent = 'Last updated: ' + new Date(data.updatedAt).toLocaleTimeString() + ' • ' + data.standings.length + ' teams';
      if (data.streamUrl && /^https?:\\/\\//i.test(data.streamUrl) && !document.getElementById('streamBtn')) {
        const a = document.createElement('a');
        a.id = 'streamBtn';
        a.className = 'btn';
        a.href = data.streamUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = 'Watch Live Stream';
        document.getElementById('links').prepend(a);
      }
      document.getElementById('standings').innerHTML = data.standings.length
        ? '<table><thead><tr><th>#</th><th>Team</th><th class="num">M</th><th class="num">🍗</th><th class="num">Place</th><th class="num">Kills</th><th class="num">Total</th></tr></thead><tbody>' +
          data.standings.map(r => '<tr><td>' + r.rank + '</td><td><span class="tag">' + esc(r.tag) + '</span>' + esc(r.name) + '</td><td class="num">' + r.matchesPlayed + '</td><td class="num">' + r.wwcd + '</td><td class="num">' + r.placementPoints + '</td><td class="num">' + r.kills + '</td><td class="pts">' + r.totalPoints + '</td></tr>').join('') +
          '</tbody></table>'
        : 'No locked teams yet.';

      document.getElementById('lobbies').innerHTML = data.lobbies.length
        ? data.lobbies.map(l => '<div class="lobby"><strong>M' + l.matchNumber + ' • Lobby ' + esc(l.lobbyName) + (l.notes ? ' — ' + esc(l.notes) : '') + '</strong><small>' + esc(l.whenText) + '</small><div class="teams">' +
            l.teams.map(t => '<span class="chip">' + t.slot + '. [' + esc(t.tag) + '] ' + (t.checkedIn ? '✅' : '⏳') + '</span>').join('') +
          '</div></div>').join('')
        : 'No published lobbies yet.';
    }
    refresh().catch(() => {});
    setInterval(() => refresh().catch(() => {}), 10000);
  </script>
</body>
</html>`;
}

/**
 * Register live stream / OBS overlay / public spectator routes on Express app.
 */
export function registerBroadcastRoutes(app) {
  app.get('/api/live', async (req, res) => {
    try {
      const guildId = req.query.guildId ? String(req.query.guildId) : config.guildId;
      const data = await buildLiveBroadcastPayload(guildId);
      res.json(data);
    } catch (error) {
      console.error('Live API error:', error);
      res.status(500).json({ ok: false, error: 'Could not load live data' });
    }
  });

  app.get('/overlay', (_req, res) => {
    res.type('html').send(renderOverlayHtml());
  });

  app.get(['/', '/standings'], (_req, res) => {
    res.type('html').send(renderSpectatorHtml());
  });
}
