import { EventEmitter } from 'node:events';
import { config } from '../config.js';
import { one, q } from '../db.js';
import { getGuildSettings } from '../settings.js';
import { activeStage, activeTournament, formatWhen, standingsRows } from '../shared.js';

const bus = new EventEmitter();
bus.setMaxListeners(100);

/**
 * Push a real-time refresh signal to connected OBS overlays & spectator pages.
 */
export function notifyBroadcastUpdate(guildId = config.guildId) {
  bus.emit('update', { guildId, ts: Date.now() });
}

/**
 * Return sanitized public live snapshot (zero room credentials, zero PII/Discord IDs).
 */
export async function buildLiveBroadcastPayload(guildId = config.guildId, stageIdOverride = null) {
  const settings = await getGuildSettings(guildId);
  let tournament = await activeTournament(guildId);
  if (!tournament) {
    tournament = await one(
      `SELECT * FROM tournaments
       WHERE guild_id = $1 AND status = 'COMPLETED'
       ORDER BY created_at DESC LIMIT 1`,
      [guildId]
    );
  }

  if (!tournament) {
    return {
      active: false,
      tournament: null,
      stage: null,
      stages: [],
      streamUrl: settings.streamUrl || '',
      timezone: settings.timezone,
      standings: [],
      lobbies: [],
      updatedAt: new Date().toISOString()
    };
  }

  const stages = await q(
    `SELECT id, round_number, name, status
     FROM stages
     WHERE tournament_id = $1
     ORDER BY round_number`,
    [tournament.id]
  );

  const stage = (stageIdOverride && stages.find(s => s.id === stageIdOverride))
    || await activeStage(tournament.id)
    || stages[stages.length - 1]
    || null;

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
    active: tournament.status === 'ACTIVE',
    completed: tournament.status === 'COMPLETED',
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
    stages: stages.map(s => ({
      id: s.id,
      roundNumber: s.round_number,
      name: s.name,
      status: s.status
    })),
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
      --glass: rgba(11, 15, 25, 0.88);
      --border: rgba(255, 255, 255, 0.14);
      --gold: #f5b942;
      --accent: #5865f2;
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
      width: 700px;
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
    .board-head h1 { margin: 0; font-size: 1.05rem; letter-spacing: 0.03em; text-transform: uppercase; }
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
    .ticker-track { flex: 1; overflow: hidden; white-space: nowrap; font-size: 0.9rem; }
    .ticker-items { display: inline-block; animation: marquee 28s linear infinite; }
    @keyframes marquee { 0% { transform: translateX(0); } 100% { transform: translateX(-50%); } }
    .lobby-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px; padding: 12px 14px; }
    .slot-chip {
      background: rgba(255,255,255,0.05);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 6px 10px;
      display: flex;
      justify-content: space-between;
      font-size: 0.82rem;
    }
    .podium-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 12px;
      padding: 18px;
    }
    .podium-card {
      background: rgba(255,255,255,0.06);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px;
      text-align: center;
    }
    .podium-card.p1 { border-color: rgba(255, 215, 0, 0.7); background: rgba(255, 215, 0, 0.1); }
    .podium-card h3 { margin: 6px 0 4px; font-size: 1rem; }
    .podium-card .big { font-size: 1.35rem; font-weight: 900; color: var(--gold); }
  </style>
</head>
<body>
  <div id="root"></div>
  <script>
    const params = new URLSearchParams(location.search);
    const mode = params.get('mode') || 'leaderboard';
    const limit = Math.max(4, Math.min(25, Number(params.get('limit')) || 16));
    const refreshSec = Math.max(2, Math.min(60, Number(params.get('refresh')) || 10));
    const matchFilter = Number(params.get('match')) || 1;
    const lobbyFilter = (params.get('lobby') || '').toUpperCase();
    const stageFilter = params.get('stageId') || '';
    if (params.get('bg') === 'dark') document.body.classList.add('preview');

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    function formatCountdown(isoDate) {
      if (!isoDate) return '';
      const diffSec = Math.floor((new Date(isoDate).getTime() - Date.now()) / 1000);
      if (!Number.isFinite(diffSec)) return '';
      if (diffSec <= 0) return 'STARTED';
      const hrs = Math.floor(diffSec / 3600);
      const mins = Math.floor((diffSec % 3600) / 60);
      const secs = diffSec % 60;
      const mm = String(mins).padStart(2, '0');
      const ss = String(secs).padStart(2, '0');
      return hrs > 0 ? 'T-' + hrs + ':' + mm + ':' + ss : 'T-' + mm + ':' + ss;
    }

    let lastData = null;

    function render(data) {
      lastData = data;
      const root = document.getElementById('root');

      if (!data.tournament) {
        root.innerHTML = '<div class="board"><div class="board-head"><h1>BGMI Live Broadcast</h1><span class="live-pill"><span class="live-dot"></span>STANDBY</span></div><div style="padding:18px;color:#94a3b8;">Waiting for tournament...</div></div>';
        return;
      }

      const statusBadge = data.completed ? 'FINAL' : 'LIVE';
      let lobbyTeamTags = null;
      if (lobbyFilter) {
        const matchedLobbies = (data.lobbies || []).filter(l => l.lobbyName.toUpperCase() === lobbyFilter);
        if (matchedLobbies.length) {
          lobbyTeamTags = new Set(matchedLobbies.flatMap(l => l.teams.map(t => t.tag.toUpperCase())));
        }
      }
      const filteredStandings = lobbyTeamTags
        ? data.standings.filter(r => lobbyTeamTags.has(r.tag.toUpperCase()))
        : data.standings;
      const lobbyTitleSuffix = lobbyFilter ? ' • Lobby ' + esc(lobbyFilter) : '';

      if (mode === 'podium') {
        const medals = ['🥇 #1', '🥈 #2', '🥉 #3'];
        const top3 = filteredStandings.slice(0, 3);
        root.innerHTML = '<div class="board"><div class="board-head"><h1>🏆 ' + esc(data.tournament.name) + lobbyTitleSuffix + ' — Top 3</h1><span class="live-pill"><span class="live-dot"></span>' + statusBadge + '</span></div><div class="podium-grid">' +
          top3.map((r, i) => '<div class="podium-card p' + (i + 1) + '"><div>' + medals[i] + '</div><h3>[' + esc(r.tag) + '] ' + esc(r.name) + '</h3><div class="big">' + r.totalPoints + ' pts</div><div style="font-size:0.78rem;color:#94a3b8;">🍗 ' + r.wwcd + ' • ' + r.kills + ' kills</div></div>').join('') +
        '</div></div>';
        return;
      }

      if (mode === 'fraggers') {
        const fraggers = [...filteredStandings]
          .sort((a, b) => b.kills - a.kills || b.wwcd - a.wwcd || b.totalPoints - a.totalPoints)
          .slice(0, Math.min(limit, 12));
        root.innerHTML = '<div class="board">' +
          '<div class="board-head"><div><h1>🔥 Kill Leaders — ' + esc(data.stage?.name || data.tournament.name) + lobbyTitleSuffix + '</h1></div><span class="live-pill"><span class="live-dot"></span>' + statusBadge + '</span></div>' +
          '<table><thead><tr><th>#</th><th>Team</th><th class="num">M</th><th class="num">🍗</th><th class="num">Kills</th><th class="num">Total Pts</th></tr></thead><tbody>' +
          fraggers.map((r, idx) => '<tr class="top-' + (idx + 1) + '"><td>' + (idx + 1) + '</td><td><span class="tag">' + esc(r.tag) + '</span>' + esc(r.name) + '</td><td class="num">' + r.matchesPlayed + '</td><td class="num">' + r.wwcd + '</td><td class="pts">' + r.kills + '</td><td class="num">' + r.totalPoints + '</td></tr>').join('') +
          '</tbody></table></div>';
        return;
      }

      if (mode === 'ticker') {
        const items = filteredStandings.slice(0, 12).map(r =>
          '<span style="margin-right:28px;"><strong>#' + r.rank + ' [' + esc(r.tag) + ']</strong> ' + esc(r.name) + ' — <span style="color:#f5b942;font-weight:700;">' + r.totalPoints + ' pts</span> (🍗' + r.wwcd + ' • ' + r.kills + ' kills)</span>'
        ).join('');
        root.innerHTML = '<div class="ticker-bar"><span class="ticker-label">' + esc(data.stage?.name || data.tournament.name) + lobbyTitleSuffix + '</span><div class="ticker-track"><div class="ticker-items">' + items + items + '</div></div></div>';
        return;
      }

      if (mode === 'lobby') {
        const lobby = lobbyFilter
          ? data.lobbies.find(l => l.matchNumber === matchFilter && l.lobbyName.toUpperCase() === lobbyFilter)
            || data.lobbies.find(l => l.lobbyName.toUpperCase() === lobbyFilter)
          : (data.lobbies.find(l => l.matchNumber === matchFilter) || data.lobbies[0]);
        if (!lobby) {
          const emptyMsg = lobbyFilter
            ? 'No published matches for Lobby ' + esc(lobbyFilter) + ' yet.'
            : 'No published lobbies yet.';
          root.innerHTML = '<div class="board"><div class="board-head"><h1>' + esc(data.tournament.name) + '</h1></div><div style="padding:18px;color:#94a3b8;">' + emptyMsg + '</div></div>';
          return;
        }
        const readyCount = lobby.teams.filter(t => t.checkedIn).length;
        const timerText = formatCountdown(lobby.scheduledAt);
        root.innerHTML = '<div class="board"><div class="board-head"><h1>M' + lobby.matchNumber + ' • Lobby ' + esc(lobby.lobbyName) + (lobby.notes ? ' • ' + esc(lobby.notes) : '') + ' (' + readyCount + '/' + lobby.teams.length + ' ready)</h1><span class="live-pill"><span class="live-dot"></span>' + esc(timerText || statusBadge) + '</span></div><div class="lobby-grid">' +
          lobby.teams.map(t => '<div class="slot-chip"><span><strong>#' + t.slot + '</strong> <span class="tag">' + esc(t.tag) + '</span>' + esc(t.name) + '</span><span>' + (t.checkedIn ? '✅' : '⏳') + '</span></div>').join('') +
        '</div></div>';
        return;
      }

      const rows = filteredStandings.slice(0, limit);
      root.innerHTML = '<div class="board">' +
        '<div class="board-head"><div><h1>' + esc(data.tournament.name) + ' — ' + esc(data.stage?.name || '') + lobbyTitleSuffix + '</h1></div><span class="live-pill"><span class="live-dot"></span>' + statusBadge + '</span></div>' +
        '<table><thead><tr><th>#</th><th>Team</th><th class="num">M</th><th class="num">🍗</th><th class="num">Place</th><th class="num">Kills</th><th class="num">Total</th></tr></thead><tbody>' +
        rows.map(r => '<tr class="top-' + r.rank + '"><td>' + r.rank + '</td><td><span class="tag">' + esc(r.tag) + '</span>' + esc(r.name) + '</td><td class="num">' + r.matchesPlayed + '</td><td class="num">' + r.wwcd + '</td><td class="num">' + r.placementPoints + '</td><td class="num">' + r.kills + '</td><td class="pts">' + r.totalPoints + '</td></tr>').join('') +
        '</tbody></table></div>';
    }

    async function load() {
      const url = stageFilter ? '/api/live?stageId=' + encodeURIComponent(stageFilter) : '/api/live';
      const res = await fetch(url);
      const data = await res.json();
      render(data);
    }

    load().catch(() => {});
    if (window.EventSource) {
      const es = new EventSource('/api/stream');
      es.onmessage = () => load().catch(() => {});
    }
    if (mode === 'lobby') {
      setInterval(() => { if (lastData) render(lastData); }, 1000);
    }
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
    .actions, .stage-tabs { display: flex; gap: 8px; flex-wrap: wrap; }
    .stage-tabs { max-width: 1160px; margin: 0 auto 12px; padding: 0 20px; }
    button.tab {
      background: var(--card);
      border: 1px solid var(--border);
      color: var(--muted);
      border-radius: 8px;
      padding: 7px 12px;
      font-weight: 700;
      font-size: 0.84rem;
      cursor: pointer;
    }
    button.tab.active { background: rgba(88,101,242,0.22); border-color: var(--accent); color: #fff; }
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
      margin: 0 auto 40px;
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
      <div class="sub" id="subtitle">Live SSE + auto-refresh</div>
    </div>
    <div class="actions" id="links">
      <a class="btn secondary" href="/casters" target="_blank">Caster Sheet</a>
      <a class="btn secondary" href="/overlay?bg=dark" target="_blank">OBS Leaderboard</a>
      <a class="btn secondary" href="/overlay?mode=fraggers&bg=dark" target="_blank">OBS Fraggers</a>
      <a class="btn secondary" href="/overlay?mode=ticker&bg=dark" target="_blank">OBS Ticker</a>
      <a class="btn secondary" href="/overlay?mode=podium&bg=dark" target="_blank">OBS Top 3 Podium</a>
    </div>
  </header>
  <div class="stage-tabs" id="stageTabs"></div>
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
    let selectedStageId = '';
    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }
    async function refresh() {
      const url = selectedStageId ? '/api/live?stageId=' + encodeURIComponent(selectedStageId) : '/api/live';
      const res = await fetch(url);
      const data = await res.json();
      if (!data.tournament) {
        document.getElementById('title').textContent = 'No Tournament Yet';
        document.getElementById('standings').textContent = 'Waiting for staff to start an event.';
        document.getElementById('lobbies').textContent = '—';
        document.getElementById('stageTabs').innerHTML = '';
        return;
      }
      document.getElementById('title').textContent = data.tournament.name + ' — ' + (data.stage?.name || '') + (data.completed ? ' (Final)' : '');
      document.getElementById('subtitle').textContent = 'Updated: ' + new Date(data.updatedAt).toLocaleTimeString() + ' • ' + data.standings.length + ' teams';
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

      const tabsEl = document.getElementById('stageTabs');
      tabsEl.innerHTML = (data.stages || []).map(s =>
        '<button class="tab ' + (data.stage && s.id === data.stage.id ? 'active' : '') + '" data-stage="' + esc(s.id) + '">Round ' + s.roundNumber + ': ' + esc(s.name) + ' (' + esc(s.status) + ')</button>'
      ).join('');
      tabsEl.querySelectorAll('button.tab').forEach(btn => {
        btn.onclick = () => { selectedStageId = btn.dataset.stage; refresh(); };
      });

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
    if (window.EventSource) {
      const es = new EventSource('/api/stream');
      es.onmessage = () => refresh().catch(() => {});
    }
    setInterval(() => refresh().catch(() => {}), 15000);
  </script>
</body>
</html>`;
}

function renderCastersHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>BGMI Caster Prep Sheet — Live Match Timers &amp; Storylines</title>
  <style>
    :root {
      --bg: #0b0f19;
      --card: #151b2b;
      --border: #273047;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #5865f2;
      --gold: #f5b942;
      --green: #22c55e;
      --sans: "Segoe UI", system-ui, -apple-system, sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: var(--sans); background: var(--bg); color: var(--text); min-height: 100vh; padding: 20px; }
    .wrap { max-width: 1200px; margin: 0 auto; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 18px; }
    h1 { margin: 0; font-size: 1.4rem; }
    .sub { color: var(--muted); font-size: 0.88rem; }
    .nav { display: flex; gap: 8px; flex-wrap: wrap; }
    a.btn { text-decoration: none; color: var(--text); background: var(--card); border: 1px solid var(--border); padding: 8px 12px; border-radius: 8px; font-weight: 700; font-size: 0.84rem; }
    .grid { display: grid; grid-template-columns: 1.35fr 0.85fr; gap: 18px; }
    @media (max-width: 920px) { .grid { grid-template-columns: 1fr; } }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 16px; margin-bottom: 16px; }
    .card h2 { margin: 0 0 12px; font-size: 1.02rem; }
    .lobby-box { background: #101522; border: 1px solid var(--border); border-radius: 10px; padding: 12px; margin-bottom: 12px; }
    .lobby-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 8px; }
    .timer { font-variant-numeric: tabular-nums; font-weight: 800; font-size: 0.82rem; padding: 4px 9px; border-radius: 999px; background: rgba(88,101,242,0.22); border: 1px solid var(--accent); }
    .bar-wrap { height: 7px; border-radius: 999px; background: #1e263b; overflow: hidden; margin: 6px 0 10px; }
    .bar-fill { height: 100%; background: var(--green); transition: width 0.3s ease; }
    .slot-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(185px, 1fr)); gap: 6px; font-size: 0.8rem; }
    .slot-item { background: #182034; border: 1px solid var(--border); border-radius: 6px; padding: 5px 8px; display: flex; justify-content: space-between; }
    table { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
    th, td { padding: 7px 8px; border-bottom: 1px solid rgba(255,255,255,0.06); text-align: left; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1 id="casterTitle">BGMI Caster Prep Sheet</h1>
        <div class="sub" id="casterSub">Live lobby readiness, countdowns, and storylines (zero credentials exposed)</div>
      </div>
      <div class="nav">
        <a class="btn" href="/standings">Public Standings</a>
        <a class="btn" href="/overlay?mode=fraggers&bg=dark" target="_blank">OBS Fraggers</a>
        <a class="btn" href="/overlay?mode=podium&bg=dark" target="_blank">OBS Podium</a>
      </div>
    </header>
    <div class="grid">
      <section class="card">
        <h2>Upcoming &amp; Published Lobbies</h2>
        <div id="casterLobbies">Loading...</div>
      </section>
      <section>
        <div class="card">
          <h2>Top Standings</h2>
          <div id="casterStandings">Loading...</div>
        </div>
        <div class="card">
          <h2>Top Kill Leaders (Fraggers)</h2>
          <div id="casterFraggers">Loading...</div>
        </div>
      </section>
    </div>
  </div>
  <script>
    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }
    function countdown(iso) {
      if (!iso) return 'TBD';
      const sec = Math.floor((new Date(iso).getTime() - Date.now()) / 1000);
      if (!Number.isFinite(sec)) return 'TBD';
      if (sec <= 0) return 'STARTED';
      const h = Math.floor(sec / 3600);
      const m = Math.floor((sec % 3600) / 60);
      const s = sec % 60;
      const pad = n => String(n).padStart(2, '0');
      return h > 0 ? 'Starts in ' + h + ':' + pad(m) + ':' + pad(s) : 'Starts in ' + pad(m) + ':' + pad(s);
    }
    let snapshot = null;
    function renderCaster() {
      if (!snapshot || !snapshot.tournament) {
        document.getElementById('casterTitle').textContent = 'No Active Event';
        document.getElementById('casterLobbies').textContent = 'Waiting for tournament start.';
        document.getElementById('casterStandings').textContent = '—';
        document.getElementById('casterFraggers').textContent = '—';
        return;
      }
      document.getElementById('casterTitle').textContent = 'Caster Sheet — ' + snapshot.tournament.name + ' (' + (snapshot.stage?.name || '') + ')';
      document.getElementById('casterLobbies').innerHTML = snapshot.lobbies.length
        ? snapshot.lobbies.map(l => {
            const total = l.teams.length || 1;
            const ready = l.teams.filter(t => t.checkedIn).length;
            const pct = Math.round((ready / total) * 100);
            return '<div class="lobby-box">' +
              '<div class="lobby-top"><div><strong>M' + l.matchNumber + ' • Lobby ' + esc(l.lobbyName) + (l.notes ? ' — ' + esc(l.notes) : '') + '</strong><div class="sub">' + esc(l.whenText) + ' • ' + ready + '/' + l.teams.length + ' Checked In</div></div><span class="timer">' + esc(countdown(l.scheduledAt)) + '</span></div>' +
              '<div class="bar-wrap"><div class="bar-fill" style="width:' + pct + '%"></div></div>' +
              '<div class="slot-list">' + l.teams.map(t => '<div class="slot-item"><span>#' + t.slot + ' <strong>[' + esc(t.tag) + ']</strong> ' + esc(t.name) + '</span><span>' + (t.checkedIn ? '✅' : '⏳') + '</span></div>').join('') + '</div>' +
            '</div>';
          }).join('')
        : 'No published lobbies yet.';

      const topStandings = snapshot.standings.slice(0, 8);
      document.getElementById('casterStandings').innerHTML = topStandings.length
        ? '<table><thead><tr><th>#</th><th>Team</th><th class="num">🍗</th><th class="num">Kills</th><th class="num">Pts</th></tr></thead><tbody>' +
          topStandings.map(r => '<tr><td>' + r.rank + '</td><td><strong>[' + esc(r.tag) + ']</strong> ' + esc(r.name) + '</td><td class="num">' + r.wwcd + '</td><td class="num">' + r.kills + '</td><td class="num" style="color:#f5b942;font-weight:800;">' + r.totalPoints + '</td></tr>').join('') +
          '</tbody></table>'
        : 'No locked teams yet.';

      const topFraggers = [...snapshot.standings].sort((a, b) => b.kills - a.kills || b.wwcd - a.wwcd).slice(0, 8);
      document.getElementById('casterFraggers').innerHTML = topFraggers.length
        ? '<table><thead><tr><th>#</th><th>Team</th><th class="num">M</th><th class="num">Kills</th></tr></thead><tbody>' +
          topFraggers.map((r, i) => '<tr><td>' + (i + 1) + '</td><td><strong>[' + esc(r.tag) + ']</strong> ' + esc(r.name) + '</td><td class="num">' + r.matchesPlayed + '</td><td class="num" style="color:#f5b942;font-weight:800;">' + r.kills + '</td></tr>').join('') +
          '</tbody></table>'
        : 'No kills recorded yet.';
    }
    async function loadCaster() {
      const res = await fetch('/api/live');
      snapshot = await res.json();
      renderCaster();
    }
    loadCaster().catch(() => {});
    if (window.EventSource) {
      const es = new EventSource('/api/stream');
      es.onmessage = () => loadCaster().catch(() => {});
    }
    setInterval(() => { if (snapshot) renderCaster(); }, 1000);
    setInterval(() => loadCaster().catch(() => {}), 15000);
  </script>
</body>
</html>`;
}

/**
 * Register live stream / OBS overlay / SSE / public spectator routes on Express app.
 */
export function registerBroadcastRoutes(app) {
  app.get('/api/live', async (req, res) => {
    try {
      const guildId = req.query.guildId ? String(req.query.guildId) : config.guildId;
      const stageId = req.query.stageId ? String(req.query.stageId) : null;
      const data = await buildLiveBroadcastPayload(guildId, stageId);
      res.json(data);
    } catch (error) {
      console.error('Live API error:', error);
      res.status(500).json({ ok: false, error: 'Could not load live data' });
    }
  });

  app.get('/api/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const onUpdate = payload => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    const keepAlive = setInterval(() => {
      res.write(': keepalive\n\n');
    }, 25000);

    bus.on('update', onUpdate);
    req.on('close', () => {
      clearInterval(keepAlive);
      bus.off('update', onUpdate);
    });
  });

  app.get('/overlay', (_req, res) => {
    res.type('html').send(renderOverlayHtml());
  });

  app.get(['/', '/standings'], (_req, res) => {
    res.type('html').send(renderSpectatorHtml());
  });

  app.get('/casters', (_req, res) => {
    res.type('html').send(renderCastersHtml());
  });
}
