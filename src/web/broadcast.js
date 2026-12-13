import { EventEmitter } from 'node:events';
import { config } from '../config.js';
import { one, q } from '../db.js';
import { getGuildSettings } from '../settings.js';
import { activeStage, activeTournament, formatWhen, standingsRows } from '../shared.js';
import { fetchBracketTreeData } from '../ui/bracket-diagram.js';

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
      lastMatch: null,
      lobbies: [],
      updatedAt: new Date().toISOString()
    };
  }

  const stages = await q(
    `SELECT id, round_number, name, status, qualification_rule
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

  const lastMatchRow = stage
    ? await one(
        `SELECT m.id, m.match_number, m.lobby_name, m.scheduled_at, m.notes,
                MAX(r.published_at) AS result_published_at
         FROM matches m
         JOIN results r ON r.match_id = m.id AND r.status = 'PUBLISHED'
         WHERE m.stage_id = $1 AND m.status = 'PUBLISHED'
         GROUP BY m.id, m.match_number, m.lobby_name, m.scheduled_at, m.notes
         ORDER BY MAX(r.published_at) DESC NULLS LAST, m.day_date DESC, m.match_number DESC
         LIMIT 1`,
        [stage.id]
      )
    : null;

  const lastMatchResults = lastMatchRow
    ? await q(
        `SELECT r.rank, r.kills, r.placement_points, r.kill_points, r.total_points, t.tag, t.name
         FROM results r
         JOIN teams t ON t.id = r.team_id
         WHERE r.match_id = $1 AND r.status = 'PUBLISHED'
         ORDER BY r.rank ASC`,
        [lastMatchRow.id]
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
          status: stage.status,
          qualificationTopN: Number(stage.qualification_rule?.topN) || null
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
    lastMatch: lastMatchRow
      ? {
          matchNumber: lastMatchRow.match_number,
          lobbyName: lastMatchRow.lobby_name,
          whenText: formatWhen(lastMatchRow.scheduled_at, settings.timezone),
          notes: lastMatchRow.notes || '',
          publishedAt: lastMatchRow.result_published_at,
          results: lastMatchResults.map(r => ({
            rank: r.rank,
            tag: r.tag,
            name: r.name,
            kills: r.kills,
            placementPoints: r.placement_points,
            killPoints: r.kill_points,
            totalPoints: r.total_points
          }))
        }
      : null,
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
      border-top: 3px solid var(--accent);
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
      background: linear-gradient(90deg, color-mix(in srgb, var(--accent) 32%, transparent), rgba(245, 185, 66, 0.16));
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
      background: color-mix(in srgb, var(--accent) 26%, transparent);
      border: 1px solid color-mix(in srgb, var(--accent) 60%, transparent);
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
    .wwcd-hero {
      margin: 14px 16px 8px;
      padding: 14px 16px;
      border-radius: 12px;
      background: linear-gradient(120deg, rgba(245, 185, 66, 0.22), rgba(88, 101, 242, 0.16));
      border: 1px solid rgba(245, 185, 66, 0.55);
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
    }
    .wwcd-badge { font-size: 0.72rem; font-weight: 900; letter-spacing: 0.08em; color: var(--gold); text-transform: uppercase; }
    .wwcd-name { font-size: 1.25rem; font-weight: 900; margin-top: 2px; }
    .wwcd-score { text-align: right; }
    .wwcd-score .big { font-size: 1.45rem; font-weight: 900; color: var(--gold); }
    tr.cutline-row td {
      padding: 4px 12px;
      font-size: 0.72rem;
      font-weight: 800;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: #4ade80;
      border-top: 2px dashed rgba(74, 222, 128, 0.75);
      border-bottom: 1px solid rgba(74, 222, 128, 0.25);
      background: rgba(34, 197, 94, 0.08);
      text-align: center;
    }
    .hud-foot {
      padding: 6px 16px;
      font-size: 0.72rem;
      color: var(--muted);
      border-top: 1px solid rgba(255, 255, 255, 0.06);
      display: flex;
      justify-content: space-between;
    }
    .bracket-flow {
      display: flex;
      gap: 14px;
      padding: 16px;
      align-items: flex-start;
      overflow-x: auto;
    }
    .b-stage {
      min-width: 205px;
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px;
    }
    .b-stage.active { border-color: var(--accent); }
    .b-stage h4 { margin: 0 0 8px; font-size: 0.85rem; text-transform: uppercase; }
    .b-box {
      background: rgba(15, 20, 34, 0.8);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 7px;
      padding: 6px 8px;
      font-size: 0.75rem;
      margin-bottom: 6px;
    }
    .b-arrow { align-self: center; font-size: 1.3rem; color: var(--gold); font-weight: 900; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script>
    const params = new URLSearchParams(location.search);
    const mode = params.get('mode') || 'leaderboard';
    const limit = Math.max(4, Math.min(25, Number(params.get('limit')) || 16));
    const refreshSec = Math.max(2, Math.min(60, Number(params.get('refresh')) || 10));
    const cycleSec = Math.max(4, Math.min(60, Number(params.get('cycle')) || 12));
    const matchFilter = Number(params.get('match')) || 1;
    const lobbyFilter = (params.get('lobby') || '').toUpperCase();
    const stageFilter = params.get('stageId') || '';
    const cutlineOverride = Number(params.get('cutline')) || 0;
    const accentParam = (params.get('accent') || '').replace(/^#/, '');
    if (/^[0-9a-f]{6}$/i.test(accentParam)) {
      document.documentElement.style.setProperty('--accent', '#' + accentParam);
    }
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
    let lastBracket = null;
    let hudIndex = 0;

    function getHudScenes(data) {
      const scenes = ['leaderboard'];
      if (data?.lastMatch?.results?.length) scenes.push('match_result');
      scenes.push('fraggers');
      if (data?.lobbies?.length) scenes.push('lobby');
      return scenes;
    }

    function renderScene(data, activeMode, hudMeta) {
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
      const hudFooter = hudMeta
        ? '<div class="hud-foot"><span>HUD • ' + esc(hudMeta.label) + '</span><span>Scene ' + (hudMeta.index + 1) + '/' + hudMeta.total + '</span></div>'
        : '';

      if (activeMode === 'bracket') {
        const b = lastBracket;
        if (!b || !b.tournament || !b.stages?.length) {
          return '<div class="board" style="width:940px;"><div class="board-head"><h1>' + esc(data.tournament.name) + ' — Visual Bracket</h1><span class="live-pill"><span class="live-dot"></span>' + statusBadge + '</span></div><div style="padding:18px;color:#94a3b8;">Waiting for tournament stages...</div></div>';
        }
        const cols = b.stages.map((s, idx) => {
          const cards = s.lobbies.slice(0, 4).map(l =>
            '<div class="b-box"><strong>Lobby ' + esc(l.lobbyName) + '</strong> (' + l.matchCount + 'M)<div style="color:#94a3b8;margin-top:2px;">' + l.teams.slice(0, 4).map(t => '[' + esc(t.tag) + ']').join(' ') + '</div></div>'
          ).join('') || '<div class="b-box" style="color:#94a3b8;">Lobbies TBA</div>';
          const topList = s.topStandings.slice(0, 3).map(r => '#' + r.rank + ' [' + esc(r.tag) + '] ' + r.totalPoints + 'p').join(' • ');
          const arrow = '<div class="b-arrow">➔</div>';
          return '<div class="b-stage ' + (s.status === 'ACTIVE' ? 'active' : '') + '"><h4>R' + s.roundNumber + ': ' + esc(s.name) + '</h4>' + cards + (topList ? '<div style="font-size:0.7rem;color:#f5b942;margin-top:4px;">' + topList + '</div>' : '') + '</div>' + (idx < b.stages.length ? arrow : '');
        }).join('');
        const champBox = '<div class="b-stage" style="border-color:#f5b942;"><h4>🏆 Champion</h4>' +
          (b.champion ? '<div class="b-box" style="text-align:center;"><strong style="color:#f5b942;">[' + esc(b.champion.tag) + ']</strong><br/>' + esc(b.champion.name) + '<br/>' + b.champion.totalPoints + ' pts</div>' : '<div class="b-box" style="color:#94a3b8;">TBD (Finals)</div>') +
        '</div>';
        return '<div class="board" style="width:960px;"><div class="board-head"><h1>🏆 ' + esc(b.tournament.name) + ' — Stage Progression</h1><span class="live-pill"><span class="live-dot"></span>' + statusBadge + '</span></div><div class="bracket-flow">' + cols + champBox + '</div>' + hudFooter + '</div>';
      }

      if (activeMode === 'match_result') {
        const lm = data.lastMatch;
        if (!lm || !lm.results?.length) {
          return '<div class="board"><div class="board-head"><h1>' + esc(data.tournament.name) + ' — Latest Match</h1><span class="live-pill"><span class="live-dot"></span>' + statusBadge + '</span></div><div style="padding:18px;color:#94a3b8;">Waiting for published match results...</div>' + hudFooter + '</div>';
        }
        const winner = lm.results[0];
        const rows = lm.results.slice(0, Math.min(limit, 10));
        return '<div class="board">' +
          '<div class="board-head"><h1>🍗 Match ' + lm.matchNumber + ' • Lobby ' + esc(lm.lobbyName) + (lm.notes ? ' • ' + esc(lm.notes) : '') + '</h1><span class="live-pill"><span class="live-dot"></span>WWCD RECAP</span></div>' +
          '<div class="wwcd-hero"><div><div class="wwcd-badge">🍗 Winner Winner Chicken Dinner</div><div class="wwcd-name"><span class="tag">' + esc(winner.tag) + '</span>' + esc(winner.name) + '</div></div><div class="wwcd-score"><div class="big">' + winner.totalPoints + ' pts</div><div style="font-size:0.78rem;color:#cbd5e1;">' + winner.kills + ' kills • ' + winner.placementPoints + ' place</div></div></div>' +
          '<table><thead><tr><th>#</th><th>Team</th><th class="num">Place</th><th class="num">Kills</th><th class="num">Total</th></tr></thead><tbody>' +
          rows.map(r => '<tr class="top-' + r.rank + '"><td>' + r.rank + '</td><td><span class="tag">' + esc(r.tag) + '</span>' + esc(r.name) + '</td><td class="num">' + r.placementPoints + '</td><td class="num">' + r.kills + '</td><td class="pts">' + r.totalPoints + '</td></tr>').join('') +
          '</tbody></table>' + hudFooter + '</div>';
      }

      if (activeMode === 'podium') {
        const medals = ['🥇 #1', '🥈 #2', '🥉 #3'];
        const top3 = filteredStandings.slice(0, 3);
        return '<div class="board"><div class="board-head"><h1>🏆 ' + esc(data.tournament.name) + lobbyTitleSuffix + ' — Top 3</h1><span class="live-pill"><span class="live-dot"></span>' + statusBadge + '</span></div><div class="podium-grid">' +
          top3.map((r, i) => '<div class="podium-card p' + (i + 1) + '"><div>' + medals[i] + '</div><h3>[' + esc(r.tag) + '] ' + esc(r.name) + '</h3><div class="big">' + r.totalPoints + ' pts</div><div style="font-size:0.78rem;color:#94a3b8;">🍗 ' + r.wwcd + ' • ' + r.kills + ' kills</div></div>').join('') +
        '</div>' + hudFooter + '</div>';
      }

      if (activeMode === 'fraggers') {
        const fraggers = [...filteredStandings]
          .sort((a, b) => b.kills - a.kills || b.wwcd - a.wwcd || b.totalPoints - a.totalPoints)
          .slice(0, Math.min(limit, 12));
        return '<div class="board">' +
          '<div class="board-head"><div><h1>🔥 Kill Leaders — ' + esc(data.stage?.name || data.tournament.name) + lobbyTitleSuffix + '</h1></div><span class="live-pill"><span class="live-dot"></span>' + statusBadge + '</span></div>' +
          '<table><thead><tr><th>#</th><th>Team</th><th class="num">M</th><th class="num">🍗</th><th class="num">Kills</th><th class="num">Total Pts</th></tr></thead><tbody>' +
          fraggers.map((r, idx) => '<tr class="top-' + (idx + 1) + '"><td>' + (idx + 1) + '</td><td><span class="tag">' + esc(r.tag) + '</span>' + esc(r.name) + '</td><td class="num">' + r.matchesPlayed + '</td><td class="num">' + r.wwcd + '</td><td class="pts">' + r.kills + '</td><td class="num">' + r.totalPoints + '</td></tr>').join('') +
          '</tbody></table>' + hudFooter + '</div>';
      }

      if (activeMode === 'ticker') {
        const items = filteredStandings.slice(0, 12).map(r =>
          '<span style="margin-right:28px;"><strong>#' + r.rank + ' [' + esc(r.tag) + ']</strong> ' + esc(r.name) + ' — <span style="color:#f5b942;font-weight:700;">' + r.totalPoints + ' pts</span> (🍗' + r.wwcd + ' • ' + r.kills + ' kills)</span>'
        ).join('');
        return '<div class="ticker-bar"><span class="ticker-label">' + esc(data.stage?.name || data.tournament.name) + lobbyTitleSuffix + '</span><div class="ticker-track"><div class="ticker-items">' + items + items + '</div></div></div>';
      }

      if (activeMode === 'lobby') {
        const lobby = lobbyFilter
          ? data.lobbies.find(l => l.matchNumber === matchFilter && l.lobbyName.toUpperCase() === lobbyFilter)
            || data.lobbies.find(l => l.lobbyName.toUpperCase() === lobbyFilter)
          : (data.lobbies.find(l => l.matchNumber === matchFilter) || data.lobbies[0]);
        if (!lobby) {
          const emptyMsg = lobbyFilter
            ? 'No published matches for Lobby ' + esc(lobbyFilter) + ' yet.'
            : 'No published lobbies yet.';
          return '<div class="board"><div class="board-head"><h1>' + esc(data.tournament.name) + '</h1></div><div style="padding:18px;color:#94a3b8;">' + emptyMsg + '</div>' + hudFooter + '</div>';
        }
        const readyCount = lobby.teams.filter(t => t.checkedIn).length;
        const timerText = formatCountdown(lobby.scheduledAt);
        return '<div class="board"><div class="board-head"><h1>M' + lobby.matchNumber + ' • Lobby ' + esc(lobby.lobbyName) + (lobby.notes ? ' • ' + esc(lobby.notes) : '') + ' (' + readyCount + '/' + lobby.teams.length + ' ready)</h1><span class="live-pill"><span class="live-dot"></span>' + esc(timerText || statusBadge) + '</span></div><div class="lobby-grid">' +
          lobby.teams.map(t => '<div class="slot-chip"><span><strong>#' + t.slot + '</strong> <span class="tag">' + esc(t.tag) + '</span>' + esc(t.name) + '</span><span>' + (t.checkedIn ? '✅' : '⏳') + '</span></div>').join('') +
        '</div>' + hudFooter + '</div>';
      }

      const cutline = cutlineOverride || data.stage?.qualificationTopN || 0;
      const rows = filteredStandings.slice(0, limit);
      const tbody = rows.map((r, i) => {
        const displayRank = lobbyFilter ? (i + 1) : r.rank;
        const rowHtml = '<tr class="top-' + displayRank + '"><td>' + displayRank + '</td><td><span class="tag">' + esc(r.tag) + '</span>' + esc(r.name) + '</td><td class="num">' + r.matchesPlayed + '</td><td class="num">' + r.wwcd + '</td><td class="num">' + r.placementPoints + '</td><td class="num">' + r.kills + '</td><td class="pts">' + r.totalPoints + '</td></tr>';
        if (cutline > 0 && displayRank === cutline && i < rows.length - 1) {
          return rowHtml + '<tr class="cutline-row"><td colspan="7">▲ Top ' + cutline + ' Qualification Cutline ▲</td></tr>';
        }
        return rowHtml;
      }).join('');

      return '<div class="board">' +
        '<div class="board-head"><div><h1>' + esc(data.tournament.name) + ' — ' + esc(data.stage?.name || '') + lobbyTitleSuffix + '</h1></div><span class="live-pill"><span class="live-dot"></span>' + statusBadge + '</span></div>' +
        '<table><thead><tr><th>#</th><th>Team</th><th class="num">M</th><th class="num">🍗</th><th class="num">Place</th><th class="num">Kills</th><th class="num">Total</th></tr></thead><tbody>' +
        tbody +
        '</tbody></table>' + hudFooter + '</div>';
    }

    function render(data) {
      lastData = data;
      const root = document.getElementById('root');

      if (!data.tournament) {
        root.innerHTML = '<div class="board"><div class="board-head"><h1>BGMI Live Broadcast</h1><span class="live-pill"><span class="live-dot"></span>STANDBY</span></div><div style="padding:18px;color:#94a3b8;">Waiting for tournament...</div></div>';
        return;
      }

      if (mode === 'hud') {
        const scenes = getHudScenes(data);
        const idx = hudIndex % scenes.length;
        const labels = {
          leaderboard: 'Overall Standings',
          match_result: 'Latest WWCD Recap',
          fraggers: 'Kill Leaders',
          lobby: 'Next Match Check-In'
        };
        const activeMode = scenes[idx];
        root.innerHTML = renderScene(data, activeMode, {
          index: idx,
          total: scenes.length,
          label: labels[activeMode] || activeMode
        });
        return;
      }

      root.innerHTML = renderScene(data, mode, null);
    }

    async function load() {
      const url = stageFilter ? '/api/live?stageId=' + encodeURIComponent(stageFilter) : '/api/live';
      const [liveRes, brRes] = await Promise.all([
        fetch(url),
        mode === 'bracket' ? fetch('/api/brackets') : Promise.resolve(null)
      ]);
      const data = await liveRes.json();
      if (brRes) lastBracket = await brRes.json();
      render(data);
    }

    load().catch(() => {});
    if (window.EventSource) {
      const es = new EventSource('/api/stream');
      es.onmessage = () => load().catch(() => {});
    }
    if (mode === 'hud') {
      setInterval(() => {
        hudIndex += 1;
        if (lastData) render(lastData);
      }, cycleSec * 1000);
    }
    if (mode === 'lobby' || mode === 'hud') {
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
      <a class="btn secondary" href="/brackets" target="_blank">Visual Bracket Diagram</a>
      <a class="btn secondary" href="/studio" target="_blank">OBS Studio Room</a>
      <a class="btn secondary" href="/casters" target="_blank">Caster Sheet</a>
      <a class="btn secondary" href="/overlay?mode=hud&bg=dark" target="_blank">OBS Auto HUD</a>
      <a class="btn secondary" href="/overlay?mode=match_result&bg=dark" target="_blank">WWCD Recap</a>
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
        <a class="btn" href="/brackets">Visual Bracket Diagram</a>
        <a class="btn" href="/studio">OBS Studio Room</a>
        <a class="btn" href="/standings">Public Standings</a>
        <a class="btn" href="/overlay?mode=match_result&bg=dark" target="_blank">WWCD Recap</a>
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

function renderStudioHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>OBS Studio Control Room — BGMI Live Broadcast</title>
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
    body { margin: 0; font-family: var(--sans); background: radial-gradient(circle at top left, #1c2444, var(--bg) 55%); color: var(--text); min-height: 100vh; padding: 20px; }
    .wrap { max-width: 1240px; margin: 0 auto; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 18px; }
    h1 { margin: 0; font-size: 1.4rem; }
    .sub { color: var(--muted); font-size: 0.88rem; }
    .nav { display: flex; gap: 8px; flex-wrap: wrap; }
    a.nav-btn { text-decoration: none; color: var(--text); background: var(--card); border: 1px solid var(--border); padding: 8px 12px; border-radius: 8px; font-weight: 700; font-size: 0.84rem; }
    .grid { display: grid; grid-template-columns: 360px 1fr; gap: 18px; align-items: start; }
    @media (max-width: 960px) { .grid { grid-template-columns: 1fr; } }
    .panel { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 16px; }
    .field { margin-bottom: 12px; }
    label { display: block; font-size: 0.78rem; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 5px; }
    select, input { width: 100%; padding: 9px 10px; border-radius: 8px; border: 1px solid var(--border); background: #0f1422; color: var(--text); font-size: 0.9rem; }
    .presets { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px; }
    .swatch { width: 26px; height: 26px; border-radius: 6px; border: 2px solid transparent; cursor: pointer; }
    .swatch.active { border-color: #fff; }
    .url-box { background: #0b0f19; border: 1px solid var(--border); border-radius: 8px; padding: 10px; font-family: ui-monospace, Consolas, monospace; font-size: 0.78rem; word-break: break-all; margin-bottom: 10px; color: #cbd5e1; }
    .btn-row { display: flex; gap: 8px; }
    button.primary { flex: 1; padding: 10px 12px; border-radius: 8px; border: 0; background: var(--accent); color: #fff; font-weight: 800; cursor: pointer; }
    button.secondary { padding: 10px 12px; border-radius: 8px; border: 1px solid var(--border); background: #1a2235; color: var(--text); font-weight: 700; cursor: pointer; }
    iframe { width: 100%; height: 560px; border: 1px solid var(--border); border-radius: 14px; background: #0b0e16; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>🎬 OBS Broadcast Studio Room</h1>
        <div class="sub">Configure live overlays, preview in real time, and copy clean transparent Browser Source URLs for OBS Studio (1920×1080)</div>
      </div>
      <div class="nav">
        <a class="nav-btn" href="/brackets" target="_blank">Visual Bracket Diagram</a>
        <a class="nav-btn" href="/standings" target="_blank">Public Standings</a>
        <a class="nav-btn" href="/casters" target="_blank">Caster Prep Sheet</a>
      </div>
    </header>
    <div class="grid">
      <div class="panel">
        <div class="field">
          <label for="modeSel">Overlay Scene Mode</label>
          <select id="modeSel">
            <option value="hud">Auto-Rotating Broadcast HUD</option>
            <option value="bracket">Visual Bracket Tree</option>
            <option value="match_result">Latest Match WWCD Recap</option>
            <option value="leaderboard">Overall Standings Table</option>
            <option value="fraggers">Top Kill Leaders (Fraggers)</option>
            <option value="podium">Top 3 Champions Podium</option>
            <option value="lobby">Lobby Check-In &amp; Countdown</option>
            <option value="ticker">Bottom Live Ticker Bar</option>
          </select>
        </div>
        <div class="field">
          <label for="lobbyIn">Lobby Filter (Optional, e.g. A, B)</label>
          <input id="lobbyIn" type="text" placeholder="Leave blank for all lobbies" maxlength="8" />
        </div>
        <div class="field">
          <label for="matchIn">Match # (for Lobby mode)</label>
          <input id="matchIn" type="number" min="1" max="50" value="1" />
        </div>
        <div class="field">
          <label for="cutlineIn">Qualification Cutline (Top N, 0 = auto)</label>
          <input id="cutlineIn" type="number" min="0" max="50" value="0" />
        </div>
        <div class="field">
          <label for="limitIn">Max Teams Shown (4–25)</label>
          <input id="limitIn" type="number" min="4" max="25" value="16" />
        </div>
        <div class="field">
          <label for="cycleIn">HUD Rotation Seconds</label>
          <input id="cycleIn" type="number" min="4" max="60" value="12" />
        </div>
        <div class="field">
          <label for="accentIn">Brand Accent Color (Hex)</label>
          <input id="accentIn" type="text" value="5865f2" maxlength="7" />
          <div class="presets">
            <span class="swatch active" data-color="5865f2" style="background:#5865f2" title="Discord Blurple"></span>
            <span class="swatch" data-color="ff4655" style="background:#ff4655" title="Esports Red"></span>
            <span class="swatch" data-color="f5b942" style="background:#f5b942" title="Championship Gold"></span>
            <span class="swatch" data-color="22c55e" style="background:#22c55e" title="Emerald"></span>
            <span class="swatch" data-color="06b6d4" style="background:#06b6d4" title="Cyan"></span>
          </div>
        </div>
        <label>Transparent OBS Browser Source URL</label>
        <div class="url-box" id="obsUrl"></div>
        <div class="btn-row">
          <button class="primary" id="copyBtn" type="button">Copy OBS URL</button>
          <button class="secondary" id="openBtn" type="button">Open Tab</button>
        </div>
      </div>
      <div>
        <iframe id="previewFrame" title="OBS Overlay Preview"></iframe>
      </div>
    </div>
  </div>
  <script>
    const els = {
      mode: document.getElementById('modeSel'),
      lobby: document.getElementById('lobbyIn'),
      match: document.getElementById('matchIn'),
      cutline: document.getElementById('cutlineIn'),
      limit: document.getElementById('limitIn'),
      cycle: document.getElementById('cycleIn'),
      accent: document.getElementById('accentIn'),
      urlBox: document.getElementById('obsUrl'),
      copyBtn: document.getElementById('copyBtn'),
      openBtn: document.getElementById('openBtn'),
      frame: document.getElementById('previewFrame')
    };

    function buildQuery(isPreview) {
      const q = new URLSearchParams();
      q.set('mode', els.mode.value);
      const lobby = els.lobby.value.trim().toUpperCase();
      if (lobby) q.set('lobby', lobby);
      if (els.mode.value === 'lobby') q.set('match', els.match.value || '1');
      if (Number(els.cutline.value) > 0) q.set('cutline', els.cutline.value);
      if (Number(els.limit.value) !== 16) q.set('limit', els.limit.value);
      if (els.mode.value === 'hud') q.set('cycle', els.cycle.value || '12');
      const hex = els.accent.value.trim().replace(/^#/, '');
      if (/^[0-9a-f]{6}$/i.test(hex)) q.set('accent', hex);
      if (isPreview) q.set('bg', 'dark');
      return '/overlay?' + q.toString();
    }

    function sync() {
      const obsRel = buildQuery(false);
      els.urlBox.textContent = location.origin + obsRel;
      els.frame.src = buildQuery(true);
    }

    Object.values(els).forEach(el => {
      if (el && (el.tagName === 'INPUT' || el.tagName === 'SELECT')) {
        el.addEventListener('change', sync);
        if (el.tagName === 'INPUT') el.addEventListener('input', sync);
      }
    });

    document.querySelectorAll('.swatch').forEach(sw => {
      sw.addEventListener('click', () => {
        document.querySelectorAll('.swatch').forEach(s => s.classList.remove('active'));
        sw.classList.add('active');
        els.accent.value = sw.dataset.color;
        sync();
      });
    });

    els.copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(els.urlBox.textContent);
        els.copyBtn.textContent = 'Copied!';
        setTimeout(() => { els.copyBtn.textContent = 'Copy OBS URL'; }, 1500);
      } catch {
        els.copyBtn.textContent = 'Select & Copy Above';
      }
    });

    els.openBtn.addEventListener('click', () => {
      window.open(buildQuery(true), '_blank');
    });

    sync();
  </script>
</body>
</html>`;
}

function renderBracketsHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>BGMI Tournament — Visual Bracket Progression Diagram</title>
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
      --red: #ef4444;
      --sans: "Segoe UI", system-ui, -apple-system, sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: var(--sans); background: radial-gradient(circle at top left, #1c2444, var(--bg) 58%); color: var(--text); min-height: 100vh; padding: 20px; }
    .wrap { max-width: 1320px; margin: 0 auto; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 18px; }
    h1 { margin: 0; font-size: 1.45rem; }
    .sub { color: var(--muted); font-size: 0.88rem; }
    .nav { display: flex; gap: 8px; flex-wrap: wrap; }
    a.btn { text-decoration: none; color: var(--text); background: var(--card); border: 1px solid var(--border); padding: 8px 12px; border-radius: 8px; font-weight: 700; font-size: 0.84rem; }
    .tree-shell { position: relative; background: rgba(15, 20, 34, 0.72); border: 1px solid var(--border); border-radius: 16px; padding: 24px; overflow-x: auto; }
    .tree-grid { position: relative; display: flex; align-items: flex-start; gap: 56px; min-width: max-content; z-index: 2; }
    svg.connectors { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; z-index: 1; }
    .stage-col { width: 290px; background: var(--card); border: 2px solid var(--border); border-radius: 14px; overflow: hidden; }
    .stage-col.active { border-color: var(--accent); box-shadow: 0 0 24px rgba(88, 101, 242, 0.25); }
    .stage-col.completed { border-color: rgba(34, 197, 94, 0.65); }
    .stage-head { padding: 12px 14px; background: #1a2236; border-bottom: 1px solid var(--border); }
    .stage-head h2 { margin: 0; font-size: 0.98rem; }
    .stage-meta { font-size: 0.76rem; color: var(--muted); margin-top: 3px; }
    .stage-body { padding: 12px; display: flex; flex-direction: column; gap: 10px; }
    .lobby-card { background: #101522; border: 1px solid var(--border); border-radius: 10px; padding: 10px; cursor: pointer; transition: border-color 0.15s ease; }
    .lobby-card:hover, .lobby-card.selected { border-color: var(--gold); }
    .lobby-top { display: flex; justify-content: space-between; font-size: 0.84rem; font-weight: 700; margin-bottom: 6px; }
    .chips { display: flex; flex-wrap: wrap; gap: 4px; }
    .chip { background: rgba(88, 101, 242, 0.2); border: 1px solid rgba(88, 101, 242, 0.45); border-radius: 5px; padding: 2px 6px; font-size: 0.72rem; font-weight: 700; }
    .qual-box { background: #0e1320; border: 1px solid var(--border); border-radius: 10px; padding: 10px; font-size: 0.78rem; }
    .qual-box h3 { margin: 0 0 6px; font-size: 0.75rem; color: var(--gold); text-transform: uppercase; letter-spacing: 0.04em; }
    .q-row { display: flex; justify-content: space-between; padding: 3px 0; border-bottom: 1px solid rgba(255,255,255,0.05); }
    .q-ok { color: #4ade80; }
    .q-out { color: #f87171; }
    .champ-card { width: 260px; background: linear-gradient(135deg, rgba(245, 185, 66, 0.2), rgba(21, 27, 43, 0.95)); border: 2px solid var(--gold); border-radius: 14px; padding: 20px 16px; text-align: center; }
    .champ-card.pending { border-style: dashed; border-color: var(--border); background: var(--card); }
    .inspector { margin-top: 18px; background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 16px; display: none; }
    .inspector h3 { margin: 0 0 8px; font-size: 1rem; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1 id="brTitle">🏆 Visual Bracket Progression Diagram</h1>
        <div class="sub" id="brSub">Click any lobby card to inspect full team slots &amp; live check-ins • Auto-updates via SSE</div>
      </div>
      <div class="nav">
        <a class="btn" href="/standings">Public Standings</a>
        <a class="btn" href="/casters">Caster Sheet</a>
        <a class="btn" href="/studio">OBS Studio Room</a>
      </div>
    </header>
    <div class="tree-shell" id="treeShell">
      <svg class="connectors" id="connectorsSvg"></svg>
      <div class="tree-grid" id="treeGrid">Loading diagram...</div>
    </div>
    <div class="inspector" id="inspector"></div>
  </div>
  <script>
    let treeState = null;
    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }
    function drawConnectors() {
      const shell = document.getElementById('treeShell');
      const svg = document.getElementById('connectorsSvg');
      const cols = [...shell.querySelectorAll('[data-col-node]')];
      svg.setAttribute('width', shell.scrollWidth);
      svg.setAttribute('height', shell.scrollHeight);
      if (cols.length < 2) { svg.innerHTML = ''; return; }
      const shellRect = shell.getBoundingClientRect();
      const paths = [];
      for (let i = 0; i < cols.length - 1; i += 1) {
        const a = cols[i].getBoundingClientRect();
        const b = cols[i + 1].getBoundingClientRect();
        const x1 = a.right - shellRect.left + shell.scrollLeft;
        const y1 = a.top - shellRect.top + Math.min(120, a.height / 2);
        const x2 = b.left - shellRect.left + shell.scrollLeft;
        const y2 = b.top - shellRect.top + Math.min(120, b.height / 2);
        const cx1 = x1 + (x2 - x1) * 0.5;
        const cx2 = x2 - (x2 - x1) * 0.5;
        const ok = cols[i].dataset.completed === '1';
        const color = ok ? '#22c55e' : '#5865f2';
        paths.push('<path d="M ' + x1 + ' ' + y1 + ' C ' + cx1 + ' ' + y1 + ', ' + cx2 + ' ' + y2 + ', ' + x2 + ' ' + y2 + '" fill="none" stroke="' + color + '" stroke-width="3" stroke-dasharray="' + (ok ? '0' : '6 5') + '"/>');
      }
      svg.innerHTML = paths.join('');
    }
    function showLobby(stageIdx, lobbyIdx) {
      const s = treeState?.stages?.[stageIdx];
      const l = s?.lobbies?.[lobbyIdx];
      const panel = document.getElementById('inspector');
      if (!l) { panel.style.display = 'none'; return; }
      panel.style.display = 'block';
      panel.innerHTML = '<h3>Round ' + s.roundNumber + ': ' + esc(s.name) + ' — Lobby ' + esc(l.lobbyName) + ' (' + l.matchCount + ' match(es), ' + l.checkedInCount + '/' + (l.totalSlots || 0) + ' check-ins)</h3>' +
        '<div class="chips">' + (l.teams.length ? l.teams.map(t => '<span class="chip">#' + t.slot + ' [' + esc(t.tag) + '] ' + esc(t.name) + ' ' + (t.checkedIn ? '✅' : '⏳') + '</span>').join('') : '<span style="color:#94a3b8;">No teams slotted yet.</span>') + '</div>';
    }
    function renderTree() {
      const grid = document.getElementById('treeGrid');
      if (!treeState?.tournament || !treeState.stages?.length) {
        document.getElementById('brTitle').textContent = '🏆 Visual Bracket Diagram';
        grid.innerHTML = '<div style="color:#94a3b8;padding:12px;">No active tournament stages yet. Create an event in Discord to generate the bracket tree.</div>';
        document.getElementById('connectorsSvg').innerHTML = '';
        return;
      }
      document.getElementById('brTitle').textContent = '🏆 ' + treeState.tournament.name + ' — Visual Bracket Diagram';
      const stageHtml = treeState.stages.map((s, sIdx) => {
        const cls = s.status === 'ACTIVE' ? 'active' : s.status === 'COMPLETED' ? 'completed' : '';
        const lobbiesHtml = s.lobbies.length
          ? s.lobbies.map((l, lIdx) => '<div class="lobby-card" data-s="' + sIdx + '" data-l="' + lIdx + '"><div class="lobby-top"><span>Lobby ' + esc(l.lobbyName) + ' (' + l.matchCount + 'M)</span><span style="color:#94a3b8;">' + l.checkedInCount + '/' + (l.totalSlots || 0) + ' ✅</span></div><div class="chips">' + l.teams.slice(0, 8).map(t => '<span class="chip">[' + esc(t.tag) + ']</span>').join('') + (l.teams.length > 8 ? '<span class="chip">+' + (l.teams.length - 8) + '</span>' : '') + '</div></div>').join('')
          : '<div class="lobby-card" style="cursor:default;color:#94a3b8;">Matches not generated yet</div>';

        const listRows = s.qualifications.length ? s.qualifications.slice(0, 8) : s.topStandings.slice(0, 8);
        const qualHtml = listRows.length
          ? '<div class="qual-box"><h3>' + (s.qualifications.length ? 'Qualification Cutoff' : 'Top Standings') + (s.topN ? ' (Top ' + s.topN + ')' : '') + '</h3>' +
            listRows.map((r, i) => '<div class="q-row"><span class="' + (r.status === 'QUALIFIED' ? 'q-ok' : r.status === 'ELIMINATED' ? 'q-out' : '') + '">#' + (r.position || r.rank || (i + 1)) + ' [' + esc(r.tag) + ']</span><span>' + r.totalPoints + ' pts</span></div>').join('') +
            '</div>'
          : '';
        return '<div class="stage-col ' + cls + '" data-col-node="1" data-completed="' + (s.qualifiedCount > 0 ? '1' : '0') + '"><div class="stage-head"><h2>Round ' + s.roundNumber + ': ' + esc(s.name) + '</h2><div class="stage-meta">' + esc(s.status) + ' • ' + s.lobbies.length + ' lobby group(s)</div></div><div class="stage-body">' + lobbiesHtml + qualHtml + '</div></div>';
      }).join('');

      const c = treeState.champion;
      const champHtml = '<div class="champ-card ' + (c ? '' : 'pending') + '" data-col-node="1"><div style="color:#f5b942;font-weight:800;font-size:0.85rem;text-transform:uppercase;">🏆 Champion</div>' +
        (c ? '<h2 style="margin:10px 0 4px;">[' + esc(c.tag) + '] ' + esc(c.name) + '</h2><div style="color:#f5b942;font-weight:800;font-size:1.15rem;">' + c.totalPoints + ' pts • ' + c.kills + ' kills</div>' : '<div style="margin-top:10px;color:#94a3b8;font-size:0.88rem;">Crown awarded after Finals</div>') +
        '</div>';

      grid.innerHTML = stageHtml + champHtml;
      grid.querySelectorAll('.lobby-card[data-s]').forEach(el => {
        el.addEventListener('click', () => {
          grid.querySelectorAll('.lobby-card').forEach(x => x.classList.remove('selected'));
          el.classList.add('selected');
          showLobby(Number(el.dataset.s), Number(el.dataset.l));
        });
      });
      requestAnimationFrame(drawConnectors);
    }
    async function loadTree() {
      const res = await fetch('/api/brackets');
      treeState = await res.json();
      renderTree();
    }
    window.addEventListener('resize', drawConnectors);
    loadTree().catch(() => {});
    if (window.EventSource) {
      const es = new EventSource('/api/stream');
      es.onmessage = () => loadTree().catch(() => {});
    }
    setInterval(() => loadTree().catch(() => {}), 20000);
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

  app.get('/api/brackets', async (req, res) => {
    try {
      const guildId = req.query.guildId ? String(req.query.guildId) : config.guildId;
      const data = await fetchBracketTreeData(guildId, { includeDraft: false });
      res.json(data);
    } catch (error) {
      console.error('Brackets API error:', error);
      res.status(500).json({ ok: false, error: 'Could not load bracket tree' });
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

  app.get('/studio', (_req, res) => {
    res.type('html').send(renderStudioHtml());
  });

  app.get('/brackets', (_req, res) => {
    res.type('html').send(renderBracketsHtml());
  });
}
