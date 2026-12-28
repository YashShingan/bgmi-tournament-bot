import { createHmac, timingSafeEqual } from 'node:crypto';
import express from 'express';

import { config } from '../config.js';
import { encryptSecret } from '../crypto.js';
import { audit, enqueue, one, q, shortId, tx } from '../db.js';
import { getGuildSettings, upsertGuildSettings } from '../settings.js';
import {
  activeStage,
  activeTournament,
  chunk,
  lobbyLabelForIndex,
  parseDateTime,
  parseResultCsv,
  seededOrder,
  standingsRows,
  userError
} from '../shared.js';

const COOKIE_NAME = 'bgmi_admin';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function getAdminSecret() {
  return config.roomEncryptionKey || config.formsSecret || config.token || 'bgmi-dev-fallback';
}

function toBase64Url(input) {
  return Buffer.from(input).toString('base64url');
}

function fromBase64Url(input) {
  return Buffer.from(input, 'base64url').toString('utf8');
}

/**
 * Create a 12-hour HMAC-SHA256 signed magic link token for /admin/auth.
 */
export function signAdminSessionToken(claims, ttlMs = SESSION_TTL_MS) {
  const payload = {
    guildId: String(claims.guildId || config.guildId),
    userId: String(claims.userId || ''),
    username: String(claims.username || 'Staff'),
    isAdmin: Boolean(claims.isAdmin),
    exp: Date.now() + ttlMs
  };
  const encoded = toBase64Url(JSON.stringify(payload));
  const sig = createHmac('sha256', getAdminSecret()).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

/**
 * Verify an HMAC-signed Web Admin session token and return claims or null.
 */
export function verifyAdminSessionToken(token) {
  const raw = String(token || '').trim();
  const parts = raw.split('.');
  if (parts.length !== 2) return null;

  const [encoded, sig] = parts;
  const expected = createHmac('sha256', getAdminSecret()).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(fromBase64Url(encoded));
    if (!parsed || typeof parsed !== 'object' || !parsed.exp || Number(parsed.exp) <= Date.now()) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function parseCookies(headerValue) {
  const out = {};
  for (const part of String(headerValue || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    out[key] = decodeURIComponent(val);
  }
  return out;
}

function requireWebStaff(requireAdminFlag = false) {
  return (req, res, next) => {
    const cookies = parseCookies(req.get('cookie'));
    const claims = verifyAdminSessionToken(cookies[COOKIE_NAME]);
    if (!claims) {
      if (req.path.startsWith('/api/')) {
        return res.status(401).json({
          ok: false,
          error: 'Session missing or expired. Click 🌐 Web Admin inside Discord to open a fresh session.'
        });
      }
      return res.status(401).type('html').send(renderUnauthorizedHtml());
    }
    if (requireAdminFlag && !claims.isAdmin) {
      return res.status(403).json({
        ok: false,
        error: 'Admin permission (Manage Server in Discord) is required for this action.'
      });
    }
    req.adminClaims = claims;
    return next();
  };
}

function renderUnauthorizedHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Web Admin — Sign In Required</title>
  <style>
    body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; background:#0b0f19; color:#f1f5f9; font-family:"Segoe UI",system-ui,sans-serif; padding:20px; }
    .box { max-width:460px; background:#151b2b; border:1px solid #273047; border-radius:14px; padding:26px; text-align:center; }
    h1 { margin:0 0 10px; font-size:1.3rem; }
    p { color:#94a3b8; font-size:0.92rem; line-height:1.5; }
    a { display:inline-block; margin-top:14px; padding:9px 14px; border-radius:8px; background:#5865f2; color:#fff; text-decoration:none; font-weight:700; font-size:0.86rem; }
  </style>
</head>
<body>
  <div class="box">
    <h1>🔒 Staff Session Required</h1>
    <p>To keep tournament controls safe without shared passwords, open Discord, click <strong>🌐 Web Admin</strong> inside the Staff Control Center (or run <code>/staff</code>), and open your personal 1-click link.</p>
    <a href="/standings">View Public Standings</a>
  </div>
</body>
</html>`;
}

function renderAdminHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>BGMI Tournament — Web Staff Admin Portal</title>
  <style>
    :root {
      --bg:#0b0f19; --card:#151b2b; --sub:#101522; --border:#273047;
      --text:#f1f5f9; --muted:#94a3b8; --accent:#5865f2; --gold:#f5b942;
      --green:#22c55e; --red:#ef4444; --sans:"Segoe UI",system-ui,sans-serif;
    }
    * { box-sizing:border-box; }
    body { margin:0; font-family:var(--sans); background:radial-gradient(circle at top right,#1b2444,var(--bg) 55%); color:var(--text); min-height:100vh; }
    header { max-width:1280px; margin:0 auto; padding:20px 20px 12px; display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:12px; }
    h1 { margin:0; font-size:1.4rem; }
    .sub { color:var(--muted); font-size:0.86rem; margin-top:3px; }
    .nav, .tabs { display:flex; gap:8px; flex-wrap:wrap; }
    .tabs { max-width:1280px; margin:0 auto 14px; padding:0 20px; border-bottom:1px solid var(--border); padding-bottom:12px; }
    button, a.link-btn {
      font-family:inherit; border:1px solid var(--border); border-radius:8px; padding:8px 13px;
      font-size:0.84rem; font-weight:700; cursor:pointer; background:var(--card); color:var(--text); text-decoration:none;
    }
    button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
    button.success { background:#16a34a; border-color:#16a34a; color:#fff; }
    button.danger { background:#dc2626; border-color:#dc2626; color:#fff; }
    button.tab.active { background:rgba(88,101,242,0.22); border-color:var(--accent); }
    main { max-width:1280px; margin:0 auto 48px; padding:0 20px; }
    .grid-2 { display:grid; grid-template-columns:1fr 1fr; gap:16px; }
    @media (max-width:900px) { .grid-2 { grid-template-columns:1fr; } }
    .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:16px; margin-bottom:16px; }
    .card h2 { margin:0 0 10px; font-size:1.02rem; }
    label { display:block; font-size:0.74rem; text-transform:uppercase; letter-spacing:0.04em; color:var(--muted); font-weight:700; margin:8px 0 4px; }
    input, select, textarea { width:100%; padding:8px 10px; border-radius:8px; border:1px solid var(--border); background:var(--sub); color:var(--text); font-family:inherit; font-size:0.88rem; }
    textarea { min-height:110px; font-family:ui-monospace,Consolas,monospace; }
    table { width:100%; border-collapse:collapse; font-size:0.84rem; }
    th { text-align:left; color:var(--muted); font-size:0.72rem; text-transform:uppercase; padding:8px; border-bottom:1px solid var(--border); }
    td { padding:8px; border-bottom:1px solid rgba(255,255,255,0.06); vertical-align:middle; }
    .pill { display:inline-block; padding:2px 8px; border-radius:999px; font-size:0.72rem; font-weight:700; border:1px solid var(--border); }
    .pill.PENDING { color:#f5b942; border-color:rgba(245,185,66,0.5); }
    .pill.VERIFIED, .pill.PUBLISHED, .pill.ACTIVE { color:#4ade80; border-color:rgba(74,222,128,0.5); }
    .pill.REJECTED, .pill.DRAFT { color:#f87171; border-color:rgba(248,113,113,0.5); }
    #toast { position:fixed; bottom:20px; right:20px; max-width:360px; padding:12px 16px; border-radius:10px; font-size:0.86rem; font-weight:700; display:none; z-index:99; box-shadow:0 10px 30px rgba(0,0,0,0.5); }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>🛡️ BGMI Web Staff Control Console</h1>
      <div class="sub" id="sessionInfo">Loading session...</div>
    </div>
    <div class="nav">
      <a class="link-btn" href="/brackets" target="_blank">Visual Bracket Diagram</a>
      <a class="link-btn" href="/studio" target="_blank">OBS Studio Room</a>
      <a class="link-btn" href="/casters" target="_blank">Caster Sheet</a>
      <a class="link-btn" href="/admin/logout">Sign Out</a>
    </div>
  </header>

  <div class="tabs">
    <button type="button" class="tab active" data-tab="overview">1. Overview &amp; Event</button>
    <button type="button" class="tab" data-tab="players">2. Players &amp; Teams</button>
    <button type="button" class="tab" data-tab="lobbies">3. Lobbies &amp; Room Pass</button>
    <button type="button" class="tab" data-tab="scores">4. Scores &amp; Bracket</button>
    <button type="button" class="tab" data-tab="settings">5. Settings &amp; Logs</button>
  </div>

  <main id="content">Loading...</main>
  <div id="toast"></div>

  <script>
    let state = null;
    let activeTab = 'overview';

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    function toast(msg, ok = true) {
      const t = document.getElementById('toast');
      t.textContent = msg;
      t.style.background = ok ? '#14532d' : '#7f1d1d';
      t.style.border = ok ? '1px solid #22c55e' : '1px solid #ef4444';
      t.style.display = 'block';
      setTimeout(() => { t.style.display = 'none'; }, 3500);
    }

    async function apiPost(url, body) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const json = await res.json().catch(() => ({ ok: false, error: 'Invalid response' }));
      if (!res.ok || !json.ok) {
        toast(json.error || 'Request failed', false);
        return false;
      }
      toast(json.message || 'Saved!', true);
      await loadOverview();
      return true;
    }

    async function loadOverview() {
      const res = await fetch('/api/admin/overview');
      if (res.status === 401) { location.reload(); return; }
      state = await res.json();
      document.getElementById('sessionInfo').textContent =
        'Signed in as ' + state.user.username + ' (' + (state.user.isAdmin ? 'Admin · Manage Server' : 'Mod · Staff') + ')';
      renderTab();
    }

    function renderTab() {
      if (!state) return;
      const el = document.getElementById('content');
      const isAdmin = state.user.isAdmin;

      if (activeTab === 'overview') {
        const pendingCount = state.players.filter(p => p.verification_status === 'PENDING').length;
        const lockedTeams = state.teams.filter(t => t.roster_locked).length;
        el.innerHTML = '<div class="grid-2">' +
          '<div class="card"><h2>Active Tournament</h2>' +
            (state.tournament
              ? '<p><strong>' + esc(state.tournament.name) + '</strong> · Stage: <strong>' + esc(state.stage?.name || 'None') + '</strong> (Round ' + (state.stage?.round_number || 1) + ')</p>'
              : '<p style="color:#94a3b8;">No active tournament right now.</p>') +
            '<p style="color:#94a3b8;font-size:0.86rem;">Pending Verify: <strong>' + pendingCount + '</strong> · Locked Teams: <strong>' + lockedTeams + '</strong> · Matches: <strong>' + state.matches.length + '</strong></p>' +
          '</div>' +
          '<div class="card"><h2>Start New Tournament ' + (isAdmin ? '' : '(Admin Only)') + '</h2>' +
            '<label>Tournament Name</label><input id="tName" placeholder="BGMI Winter Open" />' +
            '<div class="grid-2"><div><label>Team Size</label><input id="tSize" type="number" value="' + (state.settings.teamSize || 4) + '" /></div>' +
            '<div><label>Max Subs</label><input id="tSubs" type="number" value="' + (state.settings.maxSubs || 1) + '" /></div></div>' +
            '<div class="grid-2"><div><label>Nickname Policy</label><select id="tPol"><option value="TAG_IGN">TAG_IGN</option><option value="IGN">IGN</option></select></div>' +
            '<div><label>Round 1 Stage Name</label><input id="tStage" value="Qualifiers" /></div></div>' +
            '<button type="button" class="primary" style="margin-top:12px;" ' + (isAdmin ? '' : 'disabled') + ' onclick="createTournament()">Create Tournament</button>' +
          '</div>' +
        '</div>';
        return;
      }

      if (activeTab === 'players') {
        const pRows = state.players.map(p =>
          '<tr><td>' + esc(p.discord_user_id) + '</td><td><code>' + esc(p.bgmi_uid) + '</code></td><td>' + esc(p.ign) + '</td><td><span class="pill ' + esc(p.verification_status) + '">' + esc(p.verification_status) + '</span></td>' +
          '<td><button type="button" class="success" data-act="verify-approve" data-id="' + esc(p.discord_user_id) + '">Approve</button> <button type="button" class="danger" data-act="verify-reject" data-id="' + esc(p.discord_user_id) + '">Reject</button></td></tr>'
        ).join('');
        const tRows = state.teams.map(t =>
          '<tr><td><strong>[' + esc(t.tag) + ']</strong> ' + esc(t.name) + '</td><td>' + t.member_count + '</td><td>' + (t.roster_locked ? '🔒 Locked' : '📝 Draft') + '</td>' +
          '<td>' + (isAdmin ? ((t.roster_locked ? '<button type="button" data-act="team-unlock" data-id="' + esc(t.id) + '">Unlock</button> ' : '') + '<button type="button" class="danger" data-act="team-disband" data-id="' + esc(t.id) + '">Disband</button>') : 'Admin only') + '</td></tr>'
        ).join('');
        el.innerHTML = '<div class="card"><h2>Player Verification Queue (' + state.players.length + ')</h2>' +
          (state.players.length ? '<table><thead><tr><th>Discord ID</th><th>BGMI UID</th><th>IGN</th><th>Status</th><th>Actions</th></tr></thead><tbody>' + pRows + '</tbody></table>' : '<p style="color:#94a3b8;">No players submitted yet.</p>') +
          '</div><div class="card"><h2>Teams (' + state.teams.length + ')</h2>' +
          (state.teams.length ? '<table><thead><tr><th>Team</th><th>Members</th><th>Roster</th><th>Admin</th></tr></thead><tbody>' + tRows + '</tbody></table>' : '<p style="color:#94a3b8;">No teams registered yet.</p>') +
          '</div>';
        return;
      }

      if (activeTab === 'lobbies') {
        const mRows = state.matches.map(m =>
          '<tr><td>M' + m.match_number + ' · Lobby ' + esc(m.lobby_name) + '</td><td><span class="pill ' + esc(m.status) + '">' + esc(m.status) + '</span></td><td>' + esc(m.day_date) + '</td><td>' + (m.room_id ? '<code>' + esc(m.room_id) + '</code>' : 'Unset') + '</td>' +
          '<td><button type="button" data-act="select-cred" data-id="' + esc(m.id) + '">Set Room ID/Pass</button></td></tr>'
        ).join('');
        const today = new Date().toISOString().slice(0, 10);
        el.innerHTML = '<div class="grid-2">' +
          '<div class="card"><h2>Plan Draft Lobbies &amp; Publish</h2>' +
            '<div class="grid-2"><div><label>Date (YYYY-MM-DD)</label><input id="pDate" value="' + today + '" /></div><div><label>Start Time (24h)</label><input id="pTime" value="19:00" /></div></div>' +
            '<div class="grid-2"><div><label>Mode</label><select id="pMode"><option value="SPLIT">SPLIT</option><option value="FIXED">FIXED</option></select></div>' +
            '<div><label>Teams / Match</label><input id="pTeams" type="number" value="' + state.settings.teamsPerMatch + '" /></div></div>' +
            '<label>Matches / Day</label><input id="pMatches" type="number" value="' + state.settings.matchesPerDay + '" />' +
            '<div style="display:flex;gap:8px;margin-top:12px;"><button type="button" class="primary" onclick="planLobbies()">Generate Draft Lobbies</button><button type="button" class="success" onclick="publishDay()">Publish Date</button></div>' +
          '</div>' +
          '<div class="card"><h2>Room Credentials (Single or Batch)</h2>' +
            '<label>Batch Scope (ALL_UNSET | DAY:YYYY-MM-DD | LOBBY:A)</label><input id="bScope" value="DAY:' + today + '" />' +
            '<label>Match ID (single match only)</label><input id="cMatch" placeholder="Click Set Room ID/Pass below" />' +
            '<label>Room ID</label><input id="cRoomId" />' +
            '<label>Room Password (Encrypted at rest)</label><input id="cPass" type="password" />' +
            '<label>Map / Notes</label><input id="cNotes" />' +
            '<div style="display:flex;gap:8px;margin-top:12px;"><button type="button" class="primary" onclick="saveCreds()">Save Single Match</button><button type="button" class="success" onclick="saveBatchCreds()">Batch Apply Scope</button></div>' +
          '</div>' +
        '</div><div class="card"><h2>Stage Matches</h2>' +
          (state.matches.length ? '<table><thead><tr><th>Match</th><th>Status</th><th>Date</th><th>Room</th><th>Action</th></tr></thead><tbody>' + mRows + '</tbody></table>' : '<p style="color:#94a3b8;">No matches created in the active stage yet.</p>') +
        '</div>';
        return;
      }

      if (activeTab === 'scores') {
        const pubOpts = state.matches.filter(m => m.status === 'PUBLISHED').map(m =>
          '<option value="' + esc(m.id) + '">M' + m.match_number + ' · Lobby ' + esc(m.lobby_name) + ' (' + (m.prefill_tags || '') + ')</option>'
        ).join('');
        const teamOpts = state.teams.filter(t => t.roster_locked).map(t =>
          '<option value="' + esc(t.id) + '">[' + esc(t.tag) + '] ' + esc(t.name) + '</option>'
        ).join('');
        el.innerHTML = '<div class="grid-2">' +
          '<div class="card"><h2>Upload &amp; Publish Match Results</h2>' +
            '<label>Published Match</label><select id="rMatch" onchange="prefillMatchCsv()">' + (pubOpts || '<option value="">No published matches</option>') + '</select>' +
            '<label>CSV (TAG,rank,kills)</label><textarea id="rCsv" placeholder="NXG,1,12&#10;SOUL,2,8"></textarea>' +
            '<label>Proof Screenshot URL (optional)</label><input id="rProof" placeholder="https://..." />' +
            '<div style="display:flex;gap:8px;margin-top:12px;"><button type="button" class="primary" onclick="uploadResults()">Save Draft</button><button type="button" class="success" onclick="publishResults()">Publish Scores</button></div>' +
          '</div>' +
          '<div class="card"><h2>Advance Bracket ' + (isAdmin ? '' : '(Admin Only)') + '</h2>' +
            '<label>Top N Teams Qualifying</label><input id="aTopN" type="number" value="16" />' +
            '<label>Next Stage Name</label><input id="aName" value="Semifinals" />' +
            '<div class="grid-2"><div><label>Teams / Match</label><input id="aTpm" type="number" value="' + state.settings.teamsPerMatch + '" /></div>' +
            '<div><label>Matches / Day</label><input id="aMpd" type="number" value="' + state.settings.matchesPerDay + '" /></div></div>' +
            '<button type="button" class="danger" style="margin-top:12px;" ' + (isAdmin ? '' : 'disabled') + ' onclick="advanceBracket()">Advance Top N to Next Stage</button>' +
          '</div>' +
        '</div><div class="card"><h2>Point Penalties / Bonus Adjustments</h2>' +
          '<div class="grid-2"><div><label>Confirmed Team</label><select id="adjTeam">' + (teamOpts || '<option value="">No locked teams</option>') + '</select></div>' +
          '<div><label>Points (+/-)</label><input id="adjPts" type="number" placeholder="-5" /></div></div>' +
          '<label>Reason</label><input id="adjReason" placeholder="Late entry or fair-play deduction" />' +
          '<button type="button" class="primary" style="margin-top:12px;" onclick="saveAdjustment()">Apply Score Adjustment</button>' +
        '</div>';
        prefillMatchCsv();
        return;
      }

      if (activeTab === 'settings') {
        const logRows = state.auditLogs.map(a =>
          '<tr><td>' + esc(new Date(a.created_at).toLocaleString()) + '</td><td><code>' + esc(a.action) + '</code></td><td>' + esc(a.entity_type || '') + ' <code>' + esc(a.entity_id || '') + '</code></td><td>' + esc(a.actor_discord_id || '') + '</td></tr>'
        ).join('');
        el.innerHTML = '<div class="card"><h2>Live Bot Settings ' + (isAdmin ? '' : '(Admin Only)') + '</h2>' +
          '<div class="grid-2"><div><label>Timezone</label><input id="sTz" value="' + esc(state.settings.timezone) + '" /></div>' +
          '<div><label>Live Stream URL</label><input id="sStream" value="' + esc(state.settings.streamUrl) + '" /></div></div>' +
          '<div class="grid-2"><div><label>Map Rotation</label><input id="sMaps" value="' + esc(state.settings.mapRotation) + '" /></div>' +
          '<div><label>Kill Points / Kill</label><input id="sKillPts" type="number" value="' + state.settings.killPointsPerKill + '" /></div></div>' +
          '<label>Placement Points CSV (Ranks 1..N)</label><input id="sPlacePts" value="' + esc((state.settings.placementPoints || []).join(',')) + '" />' +
          '<div style="display:flex;gap:14px;flex-wrap:wrap;margin-top:10px;font-size:0.85rem;">' +
            '<label style="display:flex;align-items:center;gap:6px;text-transform:none;"><input id="sAuto" type="checkbox" style="width:auto;" ' + (state.settings.autoAnnounce ? 'checked' : '') + ' /> Auto-Post Public Boards</label>' +
            '<label style="display:flex;align-items:center;gap:6px;text-transform:none;"><input id="sThreads" type="checkbox" style="width:auto;" ' + (state.settings.autoThreads ? 'checked' : '') + ' /> Auto Lobby Threads</label>' +
            '<label style="display:flex;align-items:center;gap:6px;text-transform:none;"><input id="sTwo" type="checkbox" style="width:auto;" ' + (state.settings.requireTwoPersonApproval ? 'checked' : '') + ' /> 2-Person Result Approval</label>' +
          '</div>' +
          '<button type="button" class="primary" style="margin-top:12px;" ' + (isAdmin ? '' : 'disabled') + ' onclick="saveSettings()">Save Settings</button>' +
        '</div>' +
        '<div class="card"><h2>Recent Audit Log</h2>' +
          (state.auditLogs.length ? '<table><thead><tr><th>Time</th><th>Action</th><th>Entity</th><th>Actor</th></tr></thead><tbody>' + logRows + '</tbody></table>' : '<p style="color:#94a3b8;">No audit entries yet.</p>') +
        '</div>';
      }
    }

    window.createTournament = () => apiPost('/api/admin/tournament', {
      name: document.getElementById('tName').value,
      teamSize: Number(document.getElementById('tSize').value),
      maxSubs: Number(document.getElementById('tSubs').value),
      nicknamePolicy: document.getElementById('tPol').value,
      firstStageName: document.getElementById('tStage').value
    });
    window.verifyUsers = (userIds, approved) => apiPost('/api/admin/verify', { userIds, approved });
    window.teamAction = (teamId, action) => apiPost('/api/admin/team/action', { teamId, action });
    window.selectCredMatch = (id, roomId, notes) => {
      document.getElementById('cMatch').value = id;
      document.getElementById('cRoomId').value = roomId;
      document.getElementById('cNotes').value = notes;
    };
    window.planLobbies = () => apiPost('/api/admin/plan', {
      dayDate: document.getElementById('pDate').value,
      startTime: document.getElementById('pTime').value,
      mode: document.getElementById('pMode').value,
      teamsPerMatch: Number(document.getElementById('pTeams').value),
      matchesPerDay: Number(document.getElementById('pMatches').value)
    });
    window.publishDay = () => apiPost('/api/admin/publish-schedule', {
      dayDate: document.getElementById('pDate').value
    });
    window.saveCreds = () => apiPost('/api/admin/credentials', {
      matchId: document.getElementById('cMatch').value,
      roomId: document.getElementById('cRoomId').value,
      roomPassword: document.getElementById('cPass').value,
      notes: document.getElementById('cNotes').value
    });
    window.saveBatchCreds = () => apiPost('/api/admin/batch-credentials', {
      scope: document.getElementById('bScope').value,
      roomId: document.getElementById('cRoomId').value,
      roomPassword: document.getElementById('cPass').value,
      notes: document.getElementById('cNotes').value
    });
    window.saveAdjustment = () => apiPost('/api/admin/adjustments', {
      teamId: document.getElementById('adjTeam').value,
      points: Number(document.getElementById('adjPts').value),
      reason: document.getElementById('adjReason').value
    });
    window.prefillMatchCsv = () => {
      const mId = document.getElementById('rMatch')?.value;
      const m = state?.matches?.find(x => x.id === mId);
      if (m && m.prefill_csv && document.getElementById('rCsv')) {
        document.getElementById('rCsv').value = m.prefill_csv;
      }
    };
    window.uploadResults = () => apiPost('/api/admin/results', {
      matchId: document.getElementById('rMatch').value,
      csv: document.getElementById('rCsv').value,
      proofUrl: document.getElementById('rProof').value
    });
    window.publishResults = () => apiPost('/api/admin/publish-results', {
      matchId: document.getElementById('rMatch').value
    });
    window.advanceBracket = () => apiPost('/api/admin/advance', {
      topN: Number(document.getElementById('aTopN').value),
      nextStageName: document.getElementById('aName').value,
      nextTeamsPerMatch: Number(document.getElementById('aTpm').value),
      nextMatchesPerDay: Number(document.getElementById('aMpd').value)
    });
    window.saveSettings = () => apiPost('/api/admin/settings', {
      timezone: document.getElementById('sTz').value,
      streamUrl: document.getElementById('sStream').value,
      mapRotation: document.getElementById('sMaps').value,
      killPointsPerKill: Number(document.getElementById('sKillPts').value),
      placementPoints: document.getElementById('sPlacePts').value.split(',').map(x => Number(x.trim())).filter(n => Number.isFinite(n)),
      autoAnnounce: document.getElementById('sAuto').checked,
      autoThreads: document.getElementById('sThreads').checked,
      requireTwoPersonApproval: document.getElementById('sTwo').checked
    });

    document.getElementById('content').addEventListener('click', e => {
      const btnEl = e.target.closest('button[data-act]');
      if (!btnEl) return;
      const act = btnEl.dataset.act;
      const rowId = btnEl.dataset.id;
      if (act === 'verify-approve') verifyUsers([rowId], true);
      if (act === 'verify-reject') verifyUsers([rowId], false);
      if (act === 'team-unlock') teamAction(rowId, 'unlock');
      if (act === 'team-disband') teamAction(rowId, 'disband');
      if (act === 'select-cred') {
        const m = state?.matches?.find(x => x.id === rowId);
        if (m) selectCredMatch(m.id, m.room_id || '', m.notes || '');
      }
    });

    document.querySelectorAll('button.tab').forEach(b => {
      b.addEventListener('click', () => {
        document.querySelectorAll('button.tab').forEach(x => x.classList.remove('active'));
        b.classList.add('active');
        activeTab = b.dataset.tab;
        renderTab();
      });
    });

    loadOverview().catch(() => toast('Could not load admin overview.', false));
  </script>
</body>
</html>`;
}

function apiHandler(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (error) {
      const msg = error.userMessage || error.message || 'Server error';
      res.status(error.userMessage ? 400 : 500).json({ ok: false, error: msg });
    }
  };
}

/**
 * Register the authenticated Web Staff Admin Portal routes on Express.
 */
export function registerAdminRoutes(app, deps = {}) {
  const { client, refreshPanels, scheduleOutboxKick, postPublicBoard, notifyBroadcastUpdate } = deps;

  app.use('/api/admin', express.json({ limit: '256kb' }));

  app.get('/admin/auth', (req, res) => {
    const token = String(req.query.token || '').trim();
    const claims = verifyAdminSessionToken(token);
    if (!claims) {
      return res.status(401).type('html').send(renderUnauthorizedHtml());
    }
    res.setHeader(
      'Set-Cookie',
      `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`
    );
    return res.redirect('/admin');
  });

  app.get('/admin/logout', (_req, res) => {
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    return res.type('html').send(renderUnauthorizedHtml());
  });

  app.get('/admin', requireWebStaff(false), (_req, res) => {
    return res.type('html').send(renderAdminHtml());
  });

  app.get('/api/admin/overview', requireWebStaff(false), apiHandler(async (req, res) => {
    const guildId = req.adminClaims.guildId || config.guildId;
    const [settings, tournament] = await Promise.all([
      getGuildSettings(guildId),
      activeTournament(guildId)
    ]);
    const stage = tournament ? await activeStage(tournament.id) : null;

    const [players, teams, matches, auditLogs] = await Promise.all([
      q(
        `SELECT discord_user_id, bgmi_uid, ign, verification_status, updated_at
         FROM players WHERE guild_id = $1
         ORDER BY (verification_status = 'PENDING') DESC, updated_at DESC
         LIMIT 100`,
        [guildId]
      ),
      tournament
        ? q(
            `SELECT t.id, t.name, t.tag, t.roster_locked, COUNT(tm.discord_user_id)::int AS member_count
             FROM teams t LEFT JOIN team_members tm ON tm.team_id = t.id
             WHERE t.tournament_id = $1
             GROUP BY t.id ORDER BY t.roster_locked DESC, t.created_at DESC`,
            [tournament.id]
          )
        : [],
      stage
        ? q(
            `SELECT m.id, m.match_number, m.lobby_name, m.status, m.day_date::text AS day_date,
                    m.room_id, m.notes,
                    COALESCE((SELECT string_agg(t.tag || ',,', E'\n' ORDER BY mt.slot)
                              FROM match_teams mt JOIN teams t ON t.id = mt.team_id WHERE mt.match_id = m.id), '') AS prefill_csv
             FROM matches m WHERE m.stage_id = $1
             ORDER BY m.day_date, m.match_number, m.lobby_name`,
            [stage.id]
          )
        : [],
      q(
        `SELECT id, actor_discord_id, action, entity_type, entity_id, created_at
         FROM audit_log WHERE guild_id = $1
         ORDER BY created_at DESC LIMIT 25`,
        [guildId]
      )
    ]);

    return res.json({
      ok: true,
      user: req.adminClaims,
      settings,
      tournament,
      stage,
      players,
      teams,
      matches,
      auditLogs
    });
  }));

  app.post('/api/admin/verify', requireWebStaff(false), apiHandler(async (req, res) => {
    const guildId = req.adminClaims.guildId || config.guildId;
    const { userIds, approved } = req.body || {};
    if (!Array.isArray(userIds) || !userIds.length) throw userError('No users specified.');
    const nextStatus = approved ? 'VERIFIED' : 'REJECTED';

    await tx(async c => {
      for (const uid of userIds) {
        const resUpdate = await c.query(
          `UPDATE players SET verification_status = $3, verified_at = now(), verified_by = $4, updated_at = now()
           WHERE guild_id = $1 AND discord_user_id = $2 RETURNING *`,
          [guildId, String(uid), nextStatus, req.adminClaims.userId]
        );
        if (resUpdate.rows.length) {
          await audit(
            {
              guildId,
              actorId: req.adminClaims.userId,
              action: approved ? 'PLAYER_VERIFIED' : 'PLAYER_REJECTED',
              entityType: 'player',
              entityId: String(uid),
              after: { status: nextStatus, via: 'web_admin' }
            },
            c
          );
          await enqueue('ASSIGN_VERIFIED_ROLE', { guildId, discordUserId: String(uid), verified: Boolean(approved) }, c);
        }
      }
    });

    scheduleOutboxKick?.();
    await refreshPanels?.(client, guildId);
    return res.json({ ok: true, message: `Marked ${userIds.length} player(s) as ${nextStatus}.` });
  }));

  app.post('/api/admin/tournament', requireWebStaff(true), apiHandler(async (req, res) => {
    const guildId = req.adminClaims.guildId || config.guildId;
    const settings = await getGuildSettings(guildId);
    const name = String(req.body?.name || '').trim();
    const teamSize = Number.parseInt(req.body?.teamSize, 10) || 4;
    const maxSubs = Number.parseInt(req.body?.maxSubs, 10) || 1;
    const nicknamePolicy = String(req.body?.nicknamePolicy || 'TAG_IGN').toUpperCase() === 'IGN' ? 'IGN' : 'TAG_IGN';
    const firstStageName = String(req.body?.firstStageName || 'Qualifiers').trim();
    if (name.length < 2 || name.length > 64) throw userError('Tournament name must be 2–64 characters.');

    await tx(async c => {
      const prior = await c.query(
        `UPDATE tournaments SET status = 'COMPLETED' WHERE guild_id = $1 AND status = 'ACTIVE' RETURNING id`,
        [guildId]
      );
      if (prior.rows.length) {
        await c.query(
          `UPDATE stages SET status = 'COMPLETED' WHERE tournament_id = ANY($1::text[]) AND status = 'ACTIVE'`,
          [prior.rows.map(r => r.id)]
        );
      }
      const tournamentId = shortId('trn');
      const stageId = shortId('stg');
      await c.query(
        `INSERT INTO tournaments (id, guild_id, name, status, team_size, max_subs, nickname_policy)
         VALUES ($1, $2, $3, 'ACTIVE', $4, $5, $6)`,
        [tournamentId, guildId, name, teamSize, maxSubs, nicknamePolicy]
      );
      await c.query(
        `INSERT INTO stages (id, tournament_id, round_number, name, status, teams_per_match, matches_per_day)
         VALUES ($1, $2, 1, $3, 'ACTIVE', $4, $5)`,
        [stageId, tournamentId, firstStageName, settings.teamsPerMatch, settings.matchesPerDay]
      );
      await audit({ guildId, actorId: req.adminClaims.userId, action: 'TOURNAMENT_CREATED', entityType: 'tournament', entityId: tournamentId, after: { name, via: 'web_admin' } }, c);
    });

    await refreshPanels?.(client, guildId);
    notifyBroadcastUpdate?.(guildId);
    return res.json({ ok: true, message: `Tournament "${name}" created.` });
  }));

  app.post('/api/admin/plan', requireWebStaff(false), apiHandler(async (req, res) => {
    const guildId = req.adminClaims.guildId || config.guildId;
    const settings = await getGuildSettings(guildId);
    const { dayDate, startTime, mode = 'SPLIT', teamsPerMatch = 20, matchesPerDay = 3 } = req.body || {};
    const upperMode = String(mode).toUpperCase();
    if (!['FIXED', 'SPLIT'].includes(upperMode)) throw userError('Mode must be FIXED or SPLIT.');
    const startDt = parseDateTime(dayDate, startTime, settings.timezone);
    const normalizedDayDate = startDt.toISODate();
    const maps = String(settings.mapRotation || 'Erangel,Miramar,Sanhok,Erangel').split(',').map(x => x.trim()).filter(Boolean);

    const createdCount = await tx(async c => {
      const tRes = await c.query(`SELECT * FROM tournaments WHERE guild_id = $1 AND status = 'ACTIVE' ORDER BY created_at DESC LIMIT 1`, [guildId]);
      const tournament = tRes.rows[0];
      if (!tournament) throw userError('No active tournament.');
      const sRes = await c.query(`SELECT * FROM stages WHERE tournament_id = $1 AND status = 'ACTIVE' ORDER BY round_number DESC LIMIT 1`, [tournament.id]);
      const stage = sRes.rows[0];
      if (!stage) throw userError('No active stage.');

      const pub = await c.query(`SELECT COUNT(*)::int AS cnt FROM matches WHERE stage_id = $1 AND day_date = $2 AND status = 'PUBLISHED'`, [stage.id, normalizedDayDate]);
      if (pub.rows[0].cnt > 0) throw userError(`Published matches already exist on ${normalizedDayDate}.`);
      await c.query(`DELETE FROM matches WHERE stage_id = $1 AND day_date = $2 AND status = 'DRAFT'`, [stage.id, normalizedDayDate]);

      const teamsRes = await c.query(
        `SELECT t.* FROM teams t WHERE t.tournament_id = $1 AND t.roster_locked = TRUE
         AND ($2::int = 1 OR EXISTS (SELECT 1 FROM qualifications q_in WHERE q_in.next_stage_id = $3 AND q_in.team_id = t.id AND q_in.status = 'QUALIFIED'))
         ORDER BY t.created_at`,
        [tournament.id, stage.round_number, stage.id]
      );
      if (!teamsRes.rows.length) throw userError('No eligible locked teams found.');

      let count = 0;
      const fixedGroups = upperMode === 'FIXED' ? chunk(seededOrder(teamsRes.rows, `${stage.id}:${normalizedDayDate}`), teamsPerMatch) : null;
      for (let mNum = 1; mNum <= matchesPerDay; mNum += 1) {
        const groups = fixedGroups || chunk(seededOrder(teamsRes.rows, `${stage.id}:${normalizedDayDate}:M${mNum}`), teamsPerMatch);
        const scheduledAt = startDt.plus({ minutes: (mNum - 1) * 45 }).toUTC().toJSDate();
        const mapNote = maps.length ? `Map: ${maps[(mNum - 1) % maps.length]}` : null;
        for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
          const mId = shortId('m');
          await c.query(
            `INSERT INTO matches (id, stage_id, tournament_id, day_date, match_number, lobby_name, scheduled_at, status, notes)
             VALUES ($1,$2,$3,$4,$5,$6,$7,'DRAFT',$8)`,
            [mId, stage.id, tournament.id, normalizedDayDate, mNum, lobbyLabelForIndex(gIdx), scheduledAt, mapNote]
          );
          for (let sIdx = 0; sIdx < groups[gIdx].length; sIdx += 1) {
            await c.query(`INSERT INTO match_teams (match_id, team_id, slot) VALUES ($1,$2,$3)`, [mId, groups[gIdx][sIdx].id, sIdx + 1]);
          }
          count += 1;
        }
      }
      await audit({ guildId, actorId: req.adminClaims.userId, action: 'DAY_PLAN_GENERATED', entityType: 'stage', entityId: stage.id, after: { count, via: 'web_admin' } }, c);
      return count;
    });

    await refreshPanels?.(client, guildId);
    return res.json({ ok: true, message: `Generated ${createdCount} draft lobbies for ${normalizedDayDate}.` });
  }));

  app.post('/api/admin/publish-schedule', requireWebStaff(false), apiHandler(async (req, res) => {
    const guildId = req.adminClaims.guildId || config.guildId;
    const settings = await getGuildSettings(guildId);
    const dt = parseDateTime(req.body?.dayDate, '12:00', settings.timezone);
    const dayDate = dt.toISODate();

    const count = await tx(async c => {
      const tRes = await c.query(`SELECT id FROM tournaments WHERE guild_id = $1 AND status = 'ACTIVE' ORDER BY created_at DESC LIMIT 1`, [guildId]);
      const tournament = tRes.rows[0];
      if (!tournament) throw userError('No active tournament.');
      const sRes = await c.query(`SELECT id FROM stages WHERE tournament_id = $1 AND status = 'ACTIVE' ORDER BY round_number DESC LIMIT 1`, [tournament.id]);
      const stage = sRes.rows[0];
      if (!stage) throw userError('No active stage.');

      const upd = await c.query(
        `UPDATE matches SET status = 'PUBLISHED', published_at = now()
         WHERE stage_id = $1 AND day_date = $2 AND status = 'DRAFT' RETURNING id`,
        [stage.id, dayDate]
      );
      if (!upd.rows.length) throw userError(`No draft matches found for ${dayDate}.`);
      await audit({ guildId, actorId: req.adminClaims.userId, action: 'SCHEDULE_PUBLISHED', entityType: 'stage', entityId: stage.id, after: { dayDate, count: upd.rows.length, via: 'web_admin' } }, c);
      return upd.rows.length;
    });

    if (settings.autoAnnounce && settings.publicChannelId) {
      await postPublicBoard?.(client, guildId, 'schedule', dayDate).catch(() => {});
    }
    await refreshPanels?.(client, guildId);
    notifyBroadcastUpdate?.(guildId);
    return res.json({ ok: true, message: `Published ${count} matches for ${dayDate}.` });
  }));

  app.post('/api/admin/credentials', requireWebStaff(false), apiHandler(async (req, res) => {
    const guildId = req.adminClaims.guildId || config.guildId;
    const { matchId, roomId, roomPassword, notes } = req.body || {};
    if (!matchId || !roomId || !roomPassword) throw userError('Match, Room ID, and Room Password are required.');

    await tx(async c => {
      const mRes = await c.query(`SELECT * FROM matches WHERE id = $1 FOR UPDATE`, [matchId]);
      if (!mRes.rows.length) throw userError('Match not found.');
      await c.query(
        `UPDATE matches SET room_id = $2, room_password = $3, notes = $4 WHERE id = $1`,
        [matchId, String(roomId).trim(), encryptSecret(String(roomPassword).trim()), notes ? String(notes).trim() : null]
      );
      await audit({ guildId, actorId: req.adminClaims.userId, action: 'MATCH_LOBBY_CREDENTIALS_SET', entityType: 'match', entityId: matchId, after: { roomId, roomPassword: '[REDACTED]', via: 'web_admin' } }, c);
    });

    await refreshPanels?.(client, guildId);
    return res.json({ ok: true, message: 'Lobby Room ID & encrypted password saved.' });
  }));

  app.post('/api/admin/batch-credentials', requireWebStaff(false), apiHandler(async (req, res) => {
    const guildId = req.adminClaims.guildId || config.guildId;
    const scopeRaw = String(req.body?.scope || '').trim().toUpperCase();
    const roomId = String(req.body?.roomId || '').trim();
    const roomPassword = String(req.body?.roomPassword || '').trim();
    const notesRaw = String(req.body?.notes || '').trim();
    if (!scopeRaw || !roomId || !roomPassword) {
      throw userError('Scope, Room ID, and Room Password are required.');
    }

    const updatedCount = await tx(async c => {
      const tRes = await c.query(`SELECT id FROM tournaments WHERE guild_id = $1 AND status = 'ACTIVE' ORDER BY created_at DESC LIMIT 1`, [guildId]);
      const tr = tRes.rows[0];
      if (!tr) throw userError('No active tournament.');
      const sRes = await c.query(`SELECT id FROM stages WHERE tournament_id = $1 AND status = 'ACTIVE' ORDER BY round_number DESC LIMIT 1`, [tr.id]);
      const st = sRes.rows[0];
      if (!st) throw userError('No active stage.');

      const params = [st.id, roomId, encryptSecret(roomPassword)];
      let whereClause = '';
      if (scopeRaw === 'ALL_UNSET') {
        whereClause = `AND (room_id IS NULL OR room_password IS NULL)`;
      } else if (scopeRaw.startsWith('DAY:')) {
        const d = scopeRaw.slice(4).trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw userError('Day scope must be DAY:YYYY-MM-DD.');
        params.push(d);
        whereClause = `AND day_date = $${params.length}::date`;
      } else if (scopeRaw.startsWith('LOBBY:')) {
        const l = scopeRaw.slice(6).trim().toUpperCase();
        if (!l || l.length > 8) throw userError('Lobby scope must be LOBBY:<letter>.');
        params.push(l);
        whereClause = `AND UPPER(lobby_name) = $${params.length}`;
      } else {
        throw userError('Scope must be ALL_UNSET, DAY:YYYY-MM-DD, or LOBBY:A.');
      }

      const noteSql = notesRaw ? (params.push(notesRaw), `, notes = $${params.length}`) : '';
      const upd = await c.query(`UPDATE matches SET room_id = $2, room_password = $3${noteSql} WHERE stage_id = $1 ${whereClause} RETURNING id`, params);
      if (!upd.rows.length) throw userError(`No matches matched "${scopeRaw}".`);
      await audit({ guildId, actorId: req.adminClaims.userId, action: 'BATCH_LOBBY_CREDENTIALS_SET', entityType: 'stage', entityId: st.id, after: { scope: scopeRaw, roomId, count: upd.rows.length, via: 'web_admin' } }, c);
      return upd.rows.length;
    });

    await refreshPanels?.(client, guildId);
    return res.json({ ok: true, message: `Updated credentials for ${updatedCount} matches (${scopeRaw}).` });
  }));

  app.post('/api/admin/adjustments', requireWebStaff(false), apiHandler(async (req, res) => {
    const guildId = req.adminClaims.guildId || config.guildId;
    const settings = await getGuildSettings(guildId);
    const { teamId, points, reason } = req.body || {};
    const pts = Number.parseInt(points, 10);
    if (!teamId || !Number.isFinite(pts) || pts === 0 || pts < -500 || pts > 500) {
      throw userError('Select a team and provide non-zero points between -500 and 500.');
    }
    const cleanReason = String(reason || '').trim();
    if (!cleanReason) throw userError('Provide a reason for the score adjustment.');

    const saved = await tx(async c => {
      const tRes = await c.query(`SELECT id FROM tournaments WHERE guild_id = $1 AND status = 'ACTIVE' ORDER BY created_at DESC LIMIT 1`, [guildId]);
      const tr = tRes.rows[0];
      if (!tr) throw userError('No active tournament.');
      const sRes = await c.query(`SELECT id FROM stages WHERE tournament_id = $1 AND status = 'ACTIVE' ORDER BY round_number DESC LIMIT 1`, [tr.id]);
      const st = sRes.rows[0];
      if (!st) throw userError('No active stage.');
      const teamRes = await c.query(`SELECT tag FROM teams WHERE id = $1 AND tournament_id = $2`, [teamId, tr.id]);
      if (!teamRes.rows.length) throw userError('Team not found in active tournament.');

      await c.query(
        `INSERT INTO team_adjustments (id, stage_id, team_id, points, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
        [shortId('adj'), st.id, teamId, pts, cleanReason, req.adminClaims.userId]
      );
      await audit({ guildId, actorId: req.adminClaims.userId, action: 'TEAM_POINTS_ADJUSTED', entityType: 'team', entityId: teamId, reason: cleanReason, after: { points: pts, via: 'web_admin' } }, c);
      return { tag: teamRes.rows[0].tag, stageId: st.id };
    });

    if (settings.autoAnnounce && settings.publicChannelId) {
      await postPublicBoard?.(client, guildId, 'standings', saved.stageId).catch(() => {});
    }
    await refreshPanels?.(client, guildId);
    notifyBroadcastUpdate?.(guildId);
    return res.json({ ok: true, message: `Applied ${pts > 0 ? `+${pts}` : pts} pts to [${saved.tag}].` });
  }));

  app.post('/api/admin/results', requireWebStaff(false), apiHandler(async (req, res) => {
    const guildId = req.adminClaims.guildId || config.guildId;
    const settings = await getGuildSettings(guildId);
    const { matchId, csv, proofUrl } = req.body || {};
    if (!matchId || !csv) throw userError('Match and CSV rows are required.');

    const count = await tx(async c => {
      const pub = await c.query(`SELECT COUNT(*)::int AS cnt FROM results WHERE match_id = $1 AND status = 'PUBLISHED'`, [matchId]);
      if (pub.rows[0].cnt > 0) throw userError('Results already published for this match.');
      const assigned = await c.query(`SELECT t.id, t.tag FROM match_teams mt JOIN teams t ON t.id = mt.team_id WHERE mt.match_id = $1`, [matchId]);
      const parsed = parseResultCsv(csv, new Map(assigned.rows.map(r => [r.tag.toUpperCase(), r.id])), settings);
      await c.query(`UPDATE matches SET proof_url = $2 WHERE id = $1`, [matchId, proofUrl ? String(proofUrl).trim() : null]);
      await c.query(`DELETE FROM results WHERE match_id = $1 AND status = 'DRAFT'`, [matchId]);
      for (const r of parsed) {
        await c.query(
          `INSERT INTO results (match_id, team_id, rank, kills, placement_points, kill_points, total_points, status, submitted_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'DRAFT',$8)`,
          [matchId, r.teamId, r.rank, r.kills, r.placementPoints, r.killPoints, r.totalPoints, req.adminClaims.userId]
        );
      }
      await audit({ guildId, actorId: req.adminClaims.userId, action: 'MATCH_RESULTS_UPLOADED_DRAFT', entityType: 'match', entityId: matchId, after: { rowCount: parsed.length, via: 'web_admin' } }, c);
      return parsed.length;
    });

    await refreshPanels?.(client, guildId);
    return res.json({ ok: true, message: `Saved ${count} draft result rows.` });
  }));

  app.post('/api/admin/publish-results', requireWebStaff(false), apiHandler(async (req, res) => {
    const guildId = req.adminClaims.guildId || config.guildId;
    const settings = await getGuildSettings(guildId);
    const { matchId } = req.body || {};
    if (!matchId) throw userError('Select a match first.');

    const match = await tx(async c => {
      const mRes = await c.query(`SELECT * FROM matches WHERE id = $1 FOR UPDATE`, [matchId]);
      const m = mRes.rows[0];
      if (!m) throw userError('Match not found.');
      if (settings.requireTwoPersonApproval) {
        const self = await c.query(`SELECT 1 FROM results WHERE match_id = $1 AND status = 'DRAFT' AND submitted_by = $2 LIMIT 1`, [matchId, req.adminClaims.userId]);
        if (self.rows.length) throw userError('Two-person approval enabled: a different Mod/Admin must publish.');
      }
      const upd = await c.query(`UPDATE results SET status = 'PUBLISHED', published_by = $2, published_at = now() WHERE match_id = $1 AND status = 'DRAFT' RETURNING *`, [matchId, req.adminClaims.userId]);
      if (!upd.rows.length) throw userError('No draft results found for this match.');
      await audit({ guildId, actorId: req.adminClaims.userId, action: 'MATCH_RESULTS_PUBLISHED', entityType: 'match', entityId: matchId, after: { rowCount: upd.rows.length, via: 'web_admin' } }, c);
      return m;
    });

    if (settings.autoAnnounce && settings.publicChannelId) {
      await postPublicBoard?.(client, guildId, 'standings', match.stage_id).catch(() => {});
    }
    await refreshPanels?.(client, guildId);
    notifyBroadcastUpdate?.(guildId);
    return res.json({ ok: true, message: `Published results for M${match.match_number} Lobby ${match.lobby_name}.` });
  }));

  app.post('/api/admin/advance', requireWebStaff(true), apiHandler(async (req, res) => {
    const guildId = req.adminClaims.guildId || config.guildId;
    const settings = await getGuildSettings(guildId);
    const topN = Number.parseInt(req.body?.topN, 10) || 16;
    const nextStageName = String(req.body?.nextStageName || 'Finals').trim();
    const nextTpm = Number.parseInt(req.body?.nextTeamsPerMatch, 10) || settings.teamsPerMatch;
    const nextMpd = Number.parseInt(req.body?.nextMatchesPerDay, 10) || settings.matchesPerDay;

    const prevStageId = await tx(async c => {
      const trRes = await c.query(`SELECT * FROM tournaments WHERE guild_id = $1 AND status = 'ACTIVE' ORDER BY created_at DESC LIMIT 1`, [guildId]);
      const tr = trRes.rows[0];
      if (!tr) throw userError('No active tournament.');
      const stRes = await c.query(`SELECT * FROM stages WHERE tournament_id = $1 AND status = 'ACTIVE' ORDER BY round_number DESC LIMIT 1`, [tr.id]);
      const st = stRes.rows[0];
      if (!st) throw userError('No active stage.');
      const rows = await standingsRows(st.id, tr.id, c, st.round_number);
      if (!rows.length) throw userError('No eligible teams in active stage.');

      const nextId = shortId('stg');
      await c.query(`UPDATE stages SET status = 'COMPLETED' WHERE id = $1`, [st.id]);
      await c.query(
        `INSERT INTO stages (id, tournament_id, round_number, name, status, teams_per_match, matches_per_day, qualification_rule)
         VALUES ($1,$2,$3,$4,'ACTIVE',$5,$6,$7::jsonb)`,
        [nextId, tr.id, Number(st.round_number) + 1, nextStageName, nextTpm, nextMpd, JSON.stringify({ topN })]
      );
      for (let i = 0; i < rows.length; i += 1) {
        const status = i + 1 <= topN ? 'QUALIFIED' : 'ELIMINATED';
        await c.query(
          `INSERT INTO qualifications (stage_id, team_id, tournament_id, next_stage_id, status, cumulative_points, placement_points, total_kills, best_rank, position)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [st.id, rows[i].id, tr.id, status === 'QUALIFIED' ? nextId : null, status, rows[i].cumulative_points, rows[i].placement_points, rows[i].total_kills, rows[i].best_rank, i + 1]
        );
      }
      await enqueue('SYNC_QUALIFICATION_ROLES', { guildId, stageId: st.id }, c);
      await audit({ guildId, actorId: req.adminClaims.userId, action: 'BRACKET_ADVANCED', entityType: 'stage', entityId: st.id, after: { topN, nextStageName, via: 'web_admin' } }, c);
      return st.id;
    });

    scheduleOutboxKick?.();
    if (settings.autoAnnounce && settings.publicChannelId) {
      await postPublicBoard?.(client, guildId, 'brackets', prevStageId).catch(() => {});
    }
    await refreshPanels?.(client, guildId);
    notifyBroadcastUpdate?.(guildId);
    return res.json({ ok: true, message: `Advanced top ${topN} teams to ${nextStageName}.` });
  }));

  app.post('/api/admin/team/action', requireWebStaff(true), apiHandler(async (req, res) => {
    const guildId = req.adminClaims.guildId || config.guildId;
    const { teamId, action } = req.body || {};
    if (!teamId || !['unlock', 'disband'].includes(action)) throw userError('Invalid team action.');

    const deletedRoleId = await tx(async c => {
      const resTeam = await c.query(`SELECT * FROM teams WHERE id = $1 FOR UPDATE`, [teamId]);
      const team = resTeam.rows[0];
      if (!team) throw userError('Team not found.');
      if (action === 'unlock') {
        await c.query(`UPDATE teams SET roster_locked = FALSE, status = 'DRAFT', locked_at = NULL, locked_by = NULL WHERE id = $1`, [teamId]);
        await c.query(`DELETE FROM roster_snapshots WHERE team_id = $1`, [teamId]);
        await audit({ guildId, actorId: req.adminClaims.userId, action: 'TEAM_UNLOCKED', entityType: 'team', entityId: teamId, after: { via: 'web_admin' } }, c);
        return null;
      }
      await c.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
      await audit({ guildId, actorId: req.adminClaims.userId, action: 'TEAM_DISBANDED', entityType: 'team', entityId: teamId, after: { via: 'web_admin' } }, c);
      return team.role_id || null;
    });

    if (deletedRoleId && client?.isReady()) {
      const guild = await client.guilds.fetch(guildId).catch(() => null);
      if (guild) await guild.roles.delete(deletedRoleId, 'Disbanded via Web Admin').catch(() => {});
    }
    await refreshPanels?.(client, guildId);
    return res.json({ ok: true, message: action === 'unlock' ? 'Roster unlocked.' : 'Team disbanded.' });
  }));

  app.post('/api/admin/settings', requireWebStaff(true), apiHandler(async (req, res) => {
    const guildId = req.adminClaims.guildId || config.guildId;
    const b = req.body || {};
    await upsertGuildSettings(
      guildId,
      {
        timezone: b.timezone,
        streamUrl: b.streamUrl || null,
        mapRotation: b.mapRotation,
        killPointsPerKill: Number(b.killPointsPerKill) || 1,
        placementPoints: Array.isArray(b.placementPoints) && b.placementPoints.length ? b.placementPoints : undefined,
        autoAnnounce: Boolean(b.autoAnnounce),
        autoThreads: Boolean(b.autoThreads),
        requireTwoPersonApproval: Boolean(b.requireTwoPersonApproval)
      },
      req.adminClaims.userId
    );
    await refreshPanels?.(client, guildId);
    notifyBroadcastUpdate?.(guildId);
    return res.json({ ok: true, message: 'Guild settings saved.' });
  }));
}
