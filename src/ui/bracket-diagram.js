import { Resvg } from '@resvg/resvg-js';
import { config } from '../config.js';
import { one, q } from '../db.js';
import { activeTournament, standingsRows, truncate } from '../shared.js';

function escXml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

/**
 * Fetch sanitized tournament stage progression tree for PNG + web bracket diagrams.
 */
export async function fetchBracketTreeData(guildId = config.guildId, options = {}) {
  const { includeDraft = false } = options;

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
    return { tournament: null, stages: [], champion: null };
  }

  const stageRows = await q(
    `SELECT * FROM stages
     WHERE tournament_id = $1
     ORDER BY round_number ASC`,
    [tournament.id]
  );

  const stages = [];
  for (const s of stageRows) {
    const [matches, quals, standings] = await Promise.all([
      q(
        `SELECT id, match_number, lobby_name, status, scheduled_at, notes
         FROM matches
         WHERE stage_id = $1
           AND ($2::boolean = TRUE OR status = 'PUBLISHED')
         ORDER BY day_date, match_number, lobby_name`,
        [s.id, includeDraft]
      ),
      q(
        `SELECT q.status, q.position, q.cumulative_points, q.total_kills, t.tag, t.name
         FROM qualifications q
         JOIN teams t ON t.id = q.team_id
         WHERE q.stage_id = $1
         ORDER BY q.position ASC NULLS LAST, q.cumulative_points DESC`,
        [s.id]
      ),
      standingsRows(s.id, tournament.id, undefined, s.round_number)
    ]);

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

    const teamsByMatch = new Map();
    for (const row of slots) {
      if (!teamsByMatch.has(row.match_id)) teamsByMatch.set(row.match_id, []);
      teamsByMatch.get(row.match_id).push({
        slot: row.slot,
        tag: row.tag,
        name: row.name,
        checkedIn: row.check_in_status === 'CHECKED_IN'
      });
    }

    // Group matches by lobbyName so multi-match days look clean in the bracket tree.
    const lobbyMap = new Map();
    for (const m of matches) {
      const key = m.lobby_name;
      const mTeams = teamsByMatch.get(m.id) || [];
      if (!lobbyMap.has(key)) {
        lobbyMap.set(key, {
          lobbyName: key,
          matchCount: 0,
          publishedCount: 0,
          draftCount: 0,
          checkedInCount: 0,
          totalSlots: 0,
          teams: []
        });
      }
      const entry = lobbyMap.get(key);
      entry.matchCount += 1;
      if (m.status === 'PUBLISHED') entry.publishedCount += 1;
      else entry.draftCount += 1;
      entry.checkedInCount += mTeams.filter(t => t.checkedIn).length;
      entry.totalSlots += mTeams.length;
      if (mTeams.length && !entry.teams.length) {
        entry.teams = mTeams;
      }
    }

    const qualifiedCount = quals.filter(x => x.status === 'QUALIFIED').length;
    const eliminatedCount = quals.filter(x => x.status === 'ELIMINATED').length;
    const topN = Number(s.qualification_rule?.topN) || qualifiedCount || null;

    stages.push({
      id: s.id,
      roundNumber: s.round_number,
      name: s.name,
      status: s.status,
      topN,
      qualifiedCount,
      eliminatedCount,
      lobbies: [...lobbyMap.values()],
      topStandings: standings.slice(0, 8).map((r, idx) => ({
        rank: idx + 1,
        tag: r.tag,
        name: r.name,
        totalPoints: r.cumulative_points || 0,
        kills: r.total_kills || 0,
        wwcd: r.wwcd || 0
      })),
      qualifications: quals.slice(0, 12).map(x => ({
        status: x.status,
        position: x.position,
        tag: x.tag,
        name: x.name,
        totalPoints: x.cumulative_points || 0,
        kills: x.total_kills || 0
      }))
    });
  }

  let champion = null;
  if (tournament.status === 'COMPLETED' && stages.length) {
    const finalStage = stages[stages.length - 1];
    const top = finalStage.topStandings[0] || finalStage.qualifications[0] || null;
    if (top) {
      champion = {
        tag: top.tag,
        name: top.name,
        totalPoints: top.totalPoints || 0,
        kills: top.kills || 0,
        wwcd: top.wwcd || 0
      };
    }
  }

  return {
    tournament: {
      id: tournament.id,
      name: tournament.name,
      status: tournament.status,
      teamSize: tournament.team_size,
      maxSubs: tournament.max_subs
    },
    stages,
    champion
  };
}

/**
 * Generate a stage-to-stage dark esports SVG bracket progression diagram.
 */
export function buildBracketSvg(treeData) {
  if (!treeData?.tournament || !treeData.stages?.length) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="320" viewBox="0 0 1200 320">
      <rect width="1200" height="320" rx="18" fill="#0b0f19"/>
      <rect x="28" y="28" width="1144" height="264" rx="14" fill="#151b2b" stroke="#273047" stroke-width="2"/>
      <text x="600" y="148" text-anchor="middle" fill="#f8fafc" font-family="DejaVu Sans, Arial, sans-serif" font-size="26" font-weight="700">No Active Tournament Bracket</text>
      <text x="600" y="186" text-anchor="middle" fill="#94a3b8" font-family="DejaVu Sans, Arial, sans-serif" font-size="16">Create an event and plan lobbies to generate your live stage progression diagram.</text>
    </svg>`;
  }

  const stages = treeData.stages;
  const colWidth = 310;
  const colGap = 70;
  const startX = 36;
  const headerH = 92;
  const colHeaderHeight = 56;
  const totalCols = stages.length + 1; // stages + Champion box
  const width = Math.max(760, startX * 2 + totalCols * colWidth + (totalCols - 1) * colGap);

  let maxColHeight = 364;
  const stageBlocks = [];

  for (let i = 0; i < stages.length; i += 1) {
    const s = stages[i];
    const x = startX + i * (colWidth + colGap);
    let y = headerH + colHeaderHeight + 14;

    const lobbyCards = s.lobbies.slice(0, 5);
    const hiddenLobbies = Math.max(0, s.lobbies.length - lobbyCards.length);
    const items = [];

    for (const l of lobbyCards) {
      const chipTags = l.teams.slice(0, 6).map(t => t.tag);
      const extraTeams = Math.max(0, l.teams.length - chipTags.length);
      const cardH = chipTags.length ? 84 : 58;
      items.push({ kind: 'lobby', y, h: cardH, lobby: l, chipTags, extraTeams });
      y += cardH + 12;
    }

    if (!lobbyCards.length) {
      const emptyLabel = s.topStandings.length
        ? `Lobbies pending (${s.topStandings.length} teams ready)`
        : 'Lobbies pending generation';
      items.push({ kind: 'empty', y, h: 64, label: emptyLabel });
      y += 76;
    } else if (hiddenLobbies > 0) {
      items.push({ kind: 'more', y, h: 34, label: `+${hiddenLobbies} more lobbies` });
      y += 46;
    }

    const summaryRows = s.qualifications.length
      ? s.qualifications.slice(0, 5).map(qRow => ({
          tag: qRow.tag,
          pts: qRow.totalPoints,
          ok: qRow.status === 'QUALIFIED',
          pos: qRow.position
        }))
      : s.topStandings.slice(0, 5).map(r => ({
          tag: r.tag,
          pts: r.totalPoints,
          ok: null,
          pos: r.rank
        }));

    if (summaryRows.length) {
      const sumH = 38 + summaryRows.length * 22 + 10;
      items.push({
        kind: 'standings',
        y,
        h: sumH,
        title: s.qualifications.length ? `QUALIFIED (${s.qualifiedCount}/${s.qualifiedCount + s.eliminatedCount})` : 'TOP STANDINGS',
        rows: summaryRows
      });
      y += sumH + 16;
    }

    maxColHeight = Math.max(maxColHeight, y + 36);
    stageBlocks.push({ stage: s, x, midY: headerH + 64, items, bottomY: y });
  }

  const height = maxColHeight;
  const parts = [];

  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`);
  parts.push(`<defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0b0f19"/>
      <stop offset="100%" stop-color="#11182c"/>
    </linearGradient>
    <linearGradient id="champGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#3b2f10"/>
      <stop offset="100%" stop-color="#1c1926"/>
    </linearGradient>
  </defs>`);
  parts.push(`<rect width="${width}" height="${height}" fill="url(#bgGrad)"/>`);

  // Title banner
  parts.push(`<rect x="24" y="18" width="${width - 48}" height="56" rx="12" fill="#151b2b" stroke="#273047" stroke-width="1.5"/>`);
  parts.push(`<text x="44" y="53" fill="#f8fafc" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" font-weight="700">${escXml(truncate(treeData.tournament.name, 46))} — Bracket Progression</text>`);
  const badgeColor = treeData.tournament.status === 'COMPLETED' ? '#22c55e' : '#5865f2';
  parts.push(`<rect x="${width - 170}" y="30" width="128" height="32" rx="16" fill="${badgeColor}" fill-opacity="0.22" stroke="${badgeColor}" stroke-width="1.5"/>`);
  parts.push(`<text x="${width - 106}" y="51" text-anchor="middle" fill="#f8fafc" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" font-weight="700">${escXml(treeData.tournament.status)}</text>`);

  // Stage-to-Stage curved Bézier connectors
  for (let i = 0; i < totalCols - 1; i += 1) {
    const x1 = startX + i * (colWidth + colGap) + colWidth;
    const x2 = startX + (i + 1) * (colWidth + colGap);
    const yMid = 190;
    const cx1 = x1 + colGap * 0.52;
    const cx2 = x2 - colGap * 0.52;
    const stage = stages[i];
    const hasQuals = stage.qualifiedCount > 0;
    const strokeColor = hasQuals ? '#22c55e' : '#5865f2';
    const label = stage.topN ? `Top ${stage.topN}` : 'Next';

    parts.push(`<path d="M ${x1} ${yMid} C ${cx1} ${yMid}, ${cx2} ${yMid}, ${x2} ${yMid}" fill="none" stroke="${strokeColor}" stroke-width="3" stroke-dasharray="${hasQuals ? '0' : '6 5'}" opacity="0.85"/>`);
    parts.push(`<circle cx="${x2 - 3}" cy="${yMid}" r="4.5" fill="${strokeColor}"/>`);
    parts.push(`<rect x="${x1 + colGap / 2 - 28}" y="${yMid - 24}" width="56" height="20" rx="10" fill="#0f1422" stroke="${strokeColor}" stroke-width="1.2"/>`);
    parts.push(`<text x="${x1 + colGap / 2}" y="${yMid - 10}" text-anchor="middle" fill="#e2e8f0" font-family="DejaVu Sans, Arial, sans-serif" font-size="11" font-weight="700">${escXml(label)}</text>`);
  }

  // Stage columns
  for (const col of stageBlocks) {
    const s = col.stage;
    const isActive = s.status === 'ACTIVE';
    const colBorder = isActive ? '#5865f2' : s.status === 'COMPLETED' ? '#22c55e' : '#273047';
    const cardHeight = Math.max(240, col.bottomY - headerH);

    parts.push(`<rect x="${col.x}" y="${headerH}" width="${colWidth}" height="${cardHeight}" rx="14" fill="#131928" stroke="${colBorder}" stroke-width="2"/>`);
    parts.push(`<rect x="${col.x}" y="${headerH}" width="${colWidth}" height="${colHeaderHeight}" rx="14" fill="#1a2236"/>`);
    parts.push(`<rect x="${col.x}" y="${headerH + 40}" width="${colWidth}" height="16" fill="#1a2236"/>`);
    parts.push(`<text x="${col.x + 16}" y="${headerH + 24}" fill="#f8fafc" font-family="DejaVu Sans, Arial, sans-serif" font-size="15" font-weight="700">R${s.roundNumber}: ${escXml(truncate(s.name, 20))}</text>`);
    parts.push(`<text x="${col.x + 16}" y="${headerH + 44}" fill="#94a3b8" font-family="DejaVu Sans, Arial, sans-serif" font-size="11">${s.lobbies.length} lobby group(s) • ${escXml(s.status)}</text>`);

    for (const item of col.items) {
      if (item.kind === 'lobby') {
        const l = item.lobby;
        parts.push(`<rect x="${col.x + 12}" y="${item.y}" width="${colWidth - 24}" height="${item.h}" rx="10" fill="#1b2338" stroke="#2a3552" stroke-width="1"/>`);
        parts.push(`<text x="${col.x + 22}" y="${item.y + 22}" fill="#f8fafc" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" font-weight="700">Lobby ${escXml(l.lobbyName)} (${l.matchCount}M)</text>`);
        const meta = l.draftCount && !l.publishedCount ? 'DRAFT' : `${l.checkedInCount}/${l.totalSlots || 0} ready`;
        parts.push(`<text x="${col.x + colWidth - 22}" y="${item.y + 22}" text-anchor="end" fill="#94a3b8" font-family="DejaVu Sans, Arial, sans-serif" font-size="11">${escXml(meta)}</text>`);

        let chipX = col.x + 22;
        let chipY = item.y + 34;
        for (let idx = 0; idx < item.chipTags.length; idx += 1) {
          const tag = item.chipTags[idx];
          if (idx === 3) {
            chipX = col.x + 22;
            chipY += 23;
          }
          parts.push(`<rect x="${chipX}" y="${chipY}" width="76" height="19" rx="5" fill="#5865f2" fill-opacity="0.22" stroke="#5865f2" stroke-opacity="0.45"/>`);
          parts.push(`<text x="${chipX + 38}" y="${chipY + 13}" text-anchor="middle" fill="#e2e8f0" font-family="DejaVu Sans, Arial, sans-serif" font-size="10.5" font-weight="700">[${escXml(truncate(tag, 5))}]</text>`);
          chipX += 82;
        }
        if (item.extraTeams > 0) {
          parts.push(`<text x="${col.x + colWidth - 22}" y="${item.y + item.h - 10}" text-anchor="end" fill="#94a3b8" font-family="DejaVu Sans, Arial, sans-serif" font-size="10">+${item.extraTeams} more</text>`);
        }
      } else if (item.kind === 'empty' || item.kind === 'more') {
        parts.push(`<rect x="${col.x + 12}" y="${item.y}" width="${colWidth - 24}" height="${item.h}" rx="8" fill="#171f32" stroke="#273047" stroke-dasharray="4 4"/>`);
        parts.push(`<text x="${col.x + colWidth / 2}" y="${item.y + item.h / 2 + 4}" text-anchor="middle" fill="#94a3b8" font-family="DejaVu Sans, Arial, sans-serif" font-size="12">${escXml(item.label)}</text>`);
      } else if (item.kind === 'standings') {
        parts.push(`<rect x="${col.x + 12}" y="${item.y}" width="${colWidth - 24}" height="${item.h}" rx="10" fill="#101522" stroke="#273047"/>`);
        parts.push(`<text x="${col.x + 22}" y="${item.y + 22}" fill="#f5b942" font-family="DejaVu Sans, Arial, sans-serif" font-size="11" font-weight="700">${escXml(item.title)}</text>`);
        item.rows.forEach((r, idx) => {
          const ry = item.y + 42 + idx * 22;
          const color = r.ok === true ? '#4ade80' : r.ok === false ? '#f87171' : '#e2e8f0';
          const prefix = r.pos ? `#${r.pos}` : `${idx + 1}.`;
          parts.push(`<text x="${col.x + 22}" y="${ry}" fill="${color}" font-family="DejaVu Sans, Arial, sans-serif" font-size="12" font-weight="700">${escXml(prefix)} [${escXml(r.tag)}]</text>`);
          parts.push(`<text x="${col.x + colWidth - 22}" y="${ry}" text-anchor="end" fill="#f5b942" font-family="DejaVu Sans, Arial, sans-serif" font-size="12" font-weight="700">${r.pts} pts</text>`);
        });
      }
    }
  }

  // Champion column
  const champX = startX + stages.length * (colWidth + colGap);
  const champY = headerH;
  const champBorder = treeData.champion ? '#f5b942' : '#334155';
  const champFill = treeData.champion ? 'url(#champGrad)' : '#131928';
  parts.push(`<rect x="${champX}" y="${champY}" width="${colWidth}" height="240" rx="14" fill="${champFill}" stroke="${champBorder}" stroke-width="2" stroke-dasharray="${treeData.champion ? '0' : '6 5'}"/>`);
  parts.push(`<text x="${champX + colWidth / 2}" y="${champY + 46}" text-anchor="middle" fill="#f5b942" font-family="DejaVu Sans, Arial, sans-serif" font-size="14" font-weight="700">CHAMPION CROWN</text>`);

  if (treeData.champion) {
    parts.push(`<text x="${champX + colWidth / 2}" y="${champY + 104}" text-anchor="middle" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" font-weight="700">[${escXml(treeData.champion.tag)}]</text>`);
    parts.push(`<text x="${champX + colWidth / 2}" y="${champY + 134}" text-anchor="middle" fill="#e2e8f0" font-family="DejaVu Sans, Arial, sans-serif" font-size="15" font-weight="700">${escXml(truncate(treeData.champion.name, 26))}</text>`);
    parts.push(`<text x="${champX + colWidth / 2}" y="${champY + 178}" text-anchor="middle" fill="#f5b942" font-family="DejaVu Sans, Arial, sans-serif" font-size="18" font-weight="700">${treeData.champion.totalPoints} pts • ${treeData.champion.kills} kills</text>`);
  } else {
    parts.push(`<text x="${champX + colWidth / 2}" y="${champY + 112}" text-anchor="middle" fill="#94a3b8" font-family="DejaVu Sans, Arial, sans-serif" font-size="15" font-weight="700">TBD — Finals Winner</text>`);
    parts.push(`<text x="${champX + colWidth / 2}" y="${champY + 144}" text-anchor="middle" fill="#64748b" font-family="DejaVu Sans, Arial, sans-serif" font-size="12">Use Finish Event (Admin)</text>`);
    parts.push(`<text x="${champX + colWidth / 2}" y="${champY + 162}" text-anchor="middle" fill="#64748b" font-family="DejaVu Sans, Arial, sans-serif" font-size="12">after Final stage results</text>`);
  }

  parts.push('</svg>');
  return parts.join('\n');
}

/**
 * Render tournament bracket diagram SVG into a PNG Buffer for Discord attachments.
 */
export function renderSvgToPng(svg) {
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: 1400 },
    font: {
      loadSystemFonts: true,
      defaultFontFamily: 'DejaVu Sans',
      sansSerifFamily: 'DejaVu Sans'
    }
  });
  return Buffer.from(resvg.render().asPng());
}

/**
 * Fetch live bracket tree and render both PNG Buffer and structured tree data.
 */
export async function renderBracketDiagramPng(guildId = config.guildId, options = {}) {
  const treeData = await fetchBracketTreeData(guildId, options);
  const svg = buildBracketSvg(treeData);
  const buffer = renderSvgToPng(svg);
  return { buffer, svg, treeData };
}
