import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { MessageFlags } from 'discord.js';

import {
  btn,
  cardPayload,
  chunk,
  formatNames,
  generateJoinCode,
  intField,
  isStaffWithSettings,
  lobbyLabelForIndex,
  noticePayload,
  parseDateTime,
  parseResultCsv,
  row,
  seededOrder,
  standingsRows
} from '../src/shared.js';
import { encryptSecret, decryptSecret } from '../src/crypto.js';
import {
  buildPlayerGuidePayload,
  buildStaffGuidePayload,
  resolveNextStaffAction
} from '../src/ui/panels.js';
import { buildBracketSvg, renderSvgToPng } from '../src/ui/bracket-diagram.js';
import { buildPublicChampionBoard } from '../src/ui/brackets.js';
import { notifyBroadcastUpdate, registerBroadcastRoutes } from '../src/web/broadcast.js';
import {
  registerAdminRoutes,
  signAdminSessionToken,
  verifyAdminSessionToken
} from '../src/web/admin.js';
import { getGuildSettings } from '../src/settings.js';
import {
  RESTORE_TABLES,
  buildInsertQuery,
  parseRestoreArgs,
  sanitizeIdentifier,
  serializeRestoreValue
} from '../src/restore.js';

test('formatNames applies TAG_IGN (32-char Discord cap) and IGN policies', () => {
  const tagIgn = formatNames('NXG', 'VeryLongPlayerInGameName1234567890', 'TAG_IGN');
  assert.equal(tagIgn.discordNickname.length, 32);
  assert.equal(tagIgn.discordNickname.startsWith('[NXG] '), true);
  assert.equal(tagIgn.expectedMatchName, tagIgn.discordNickname);

  const ignOnly = formatNames('NXG', 'Mortal', 'IGN');
  assert.equal(ignOnly.discordNickname, 'Mortal');
  assert.equal(ignOnly.expectedMatchName, 'Mortal');
});

test('parseResultCsv computes placement + kill points and rejects invalid rows', () => {
  const teamByTag = new Map([
    ['NXG', 'team_1'],
    ['SOUL', 'team_2'],
    ['GODL', 'team_3']
  ]);

  const rows = parseResultCsv('nxg,1,10\nSOUL,2,5\nGODL,3,0', teamByTag, {
    placementPoints: [10, 6, 5],
    killPointsPerKill: 2
  });

  assert.equal(rows.length, 3);
  assert.deepEqual(
    rows.map(r => [r.tag, r.placementPoints, r.killPoints, r.totalPoints]),
    [
      ['NXG', 10, 20, 30],
      ['SOUL', 6, 10, 16],
      ['GODL', 5, 0, 5]
    ]
  );

  assert.throws(() => parseResultCsv('NXG,1,5\nSOUL,1,2\nGODL,3,1', teamByTag), /duplicate rank/i);
  assert.throws(() => parseResultCsv('NXG,1,5\nSOUL,2,2', teamByTag), /Expected 3 result rows/i);
  assert.throws(() => parseResultCsv('FAKE,1,5\nSOUL,2,2\nGODL,3,1', teamByTag), /unknown team tag/i);
});

test('seededOrder is deterministic for a given seed and preserves all teams', () => {
  const teams = [{ id: 't1' }, { id: 't2' }, { id: 't3' }, { id: 't4' }];
  const a = seededOrder(teams, 'stage1:2026-12-12:M1').map(t => t.id);
  const b = seededOrder(teams, 'stage1:2026-12-12:M1').map(t => t.id);
  assert.deepEqual(a, b);
  assert.deepEqual([...a].sort(), ['t1', 't2', 't3', 't4']);
});

test('lobbyLabelForIndex and chunk map 40+ teams into 20-team lobbies', () => {
  assert.equal(lobbyLabelForIndex(0), 'A');
  assert.equal(lobbyLabelForIndex(25), 'Z');
  assert.equal(lobbyLabelForIndex(26), 'AA');
  const groups = chunk(Array.from({ length: 45 }, (_, i) => i), 20);
  assert.equal(groups.length, 3);
  assert.deepEqual(groups.map(g => g.length), [20, 20, 5]);
});

test('intField and parseDateTime validate inputs strictly', () => {
  assert.equal(intField('20', 'Teams per match', 1, 25), 20);
  assert.throws(() => intField('0', 'Teams per match', 1, 25), /between 1 and 25/);
  const dt = parseDateTime('2026-12-15', '19:30', 'Asia/Kolkata');
  assert.equal(dt.isValid, true);
  assert.equal(dt.toISODate(), '2026-12-15');
  assert.throws(() => parseDateTime('15-12-2026', '99:99', 'Asia/Kolkata'), /YYYY-MM-DD/);
});

test('isStaffWithSettings honors dynamic guild staffRoleId and ManageGuild', () => {
  const modInteraction = {
    member: { roles: ['role_mod'] },
    memberPermissions: { has: () => false }
  };
  assert.equal(isStaffWithSettings(modInteraction, { staffRoleId: 'role_mod' }), true);
  assert.equal(isStaffWithSettings(modInteraction, { staffRoleId: 'role_other' }), false);
});

test('Staff/Player guides and Champion Podium build valid Discord Components v2 payloads', () => {
  const page1 = buildStaffGuidePayload(1);
  const page5 = buildStaffGuidePayload(5);
  assert.equal(Boolean(page1.flags & MessageFlags.IsComponentsV2), true);
  assert.equal(page1.components.length, 1);
  const p1Rows = page1.components[0].components.filter(c => c.data?.type === 1);
  const p5Rows = page5.components[0].components.filter(c => c.data?.type === 1);
  assert.equal(p1Rows[0].components[0].data.disabled, true);
  assert.equal(p5Rows[0].components[1].data.disabled, true);

  const playerGuide = buildPlayerGuidePayload();
  assert.equal(Boolean(playerGuide.flags & MessageFlags.IsComponentsV2), true);
  assert.equal(playerGuide.components.length, 1);

  const podium = buildPublicChampionBoard(
    { name: 'Winter Cup' },
    { name: 'Finals' },
    [
      { tag: 'NXG', name: 'NexGen', cumulative_points: 65, placement_points: 35, total_kills: 30 },
      { tag: 'SOUL', name: 'Soul', cumulative_points: 58, placement_points: 28, total_kills: 30 }
    ]
  );
  assert.equal(Boolean(podium.flags & MessageFlags.IsComponentsV2), true);
  assert.equal(podium.components.length, 1);
});

test('encryptSecret and decryptSecret protect room passwords with AES-256-GCM and keep legacy plaintext working', () => {
  const key = 'test-secret-key-for-unit-tests';
  const encrypted = encryptSecret('RoomPass#123', key);
  assert.equal(encrypted.startsWith('enc:v1:'), true);
  assert.notEqual(encrypted, 'RoomPass#123');
  assert.equal(decryptSecret(encrypted, key), 'RoomPass#123');
  assert.equal(decryptSecret(encrypted, 'wrong-key'), '');
  assert.equal(decryptSecret('legacy-plain', key), 'legacy-plain');
});

test('restore helpers validate identifiers, serialize JSONB arrays, and parse CLI args', () => {
  assert.equal(RESTORE_TABLES.length, 17);
  assert.equal(RESTORE_TABLES.indexOf('tournaments') < RESTORE_TABLES.indexOf('teams'), true);
  assert.equal(RESTORE_TABLES.indexOf('matches') < RESTORE_TABLES.indexOf('results'), true);

  assert.equal(sanitizeIdentifier('guild_settings'), '"guild_settings"');
  assert.throws(() => sanitizeIdentifier('bad;table'), /Unsafe SQL identifier/);

  const sql = buildInsertQuery('teams', ['id', 'tag']);
  assert.equal(sql, 'INSERT INTO "teams" ("id", "tag") VALUES ($1, $2)');
  assert.throws(() => buildInsertQuery('unknown_table', ['id']), /Unsupported restore table/);

  assert.equal(
    serializeRestoreValue('guild_settings', 'placement_points', [10, 6, 5]),
    '[10,6,5]'
  );
  assert.equal(serializeRestoreValue('teams', 'tag', 'NXG'), 'NXG');

  assert.deepEqual(parseRestoreArgs(['node', 'restore.js', 'backups/b.json']), {
    filePath: 'backups/b.json',
    confirmed: false
  });
  assert.deepEqual(parseRestoreArgs(['node', 'restore.js', 'backups/b.json', '--yes']), {
    filePath: 'backups/b.json',
    confirmed: true
  });
});

test('notifyBroadcastUpdate emits live update signals without throwing', () => {
  assert.doesNotThrow(() => notifyBroadcastUpdate('123456'));
});

test('getGuildSettings uses the passed transaction client directly', async () => {
  let calledSql = '';
  let calledParams = null;
  const fakeTxClient = {
    async query(sql, params) {
      calledSql = sql;
      calledParams = params;
      return { rows: [{ guild_id: 'g_tx', team_size: 5, auto_threads: true }] };
    }
  };
  const s = await getGuildSettings('g_tx', fakeTxClient);
  assert.match(calledSql, /FROM guild_settings/);
  assert.deepEqual(calledParams, ['g_tx']);
  assert.equal(s.teamSize, 5);
  assert.equal(s.autoThreads, true);
});

test('broadcast web routes serve valid HTML and inline scripts on /overlay, /standings, /casters, /studio, and /brackets', async () => {
  const app = express();
  registerBroadcastRoutes(app);

  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address();
    for (const route of ['/overlay', '/standings', '/casters', '/studio', '/brackets']) {
      const res = await fetch(`http://127.0.0.1:${port}${route}`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.equal(html.includes('<script>'), true);
      const match = html.match(/<script>([\s\S]*?)<\/script>/);
      assert.ok(match, `Missing inline script on ${route}`);
      assert.doesNotThrow(() => new Function(match[1]), `Invalid JS syntax in ${route}`);
      if (route === '/overlay') {
        assert.equal(html.includes('match_result'), true);
        assert.equal(html.includes("mode === 'hud'"), true);
        assert.equal(html.includes("activeMode === 'bracket'"), true);
        assert.equal(html.includes('cutline-row'), true);
      }
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('resolveNextStaffAction guides staff cleanly through each tournament stage', () => {
  const baseSettings = { staffChannelId: 'ch1', publicChannelId: 'ch2' };
  assert.equal(resolveNextStaffAction({}, {}).actionId, 's:settings');
  assert.equal(resolveNextStaffAction({ tournament: null }, baseSettings).actionId, 's:create_tournament');
  assert.equal(resolveNextStaffAction({ tournament: { id: 't1' }, pendingVerifications: 2 }, baseSettings).actionId, 's:verification_queue');
  assert.equal(resolveNextStaffAction({ tournament: { id: 't1' }, pendingVerifications: 0, pendingForms: 1 }, baseSettings).actionId, 's:import_queue');
  assert.equal(resolveNextStaffAction({ tournament: { id: 't1' }, pendingVerifications: 0, pendingForms: 0, lockedTeams: 16, draftMatches: 0, publishedMatches: 0 }, baseSettings).actionId, 's:generate_day_plan');
  assert.equal(resolveNextStaffAction({ tournament: { id: 't1' }, pendingVerifications: 0, pendingForms: 0, lockedTeams: 16, draftMatches: 3, publishedMatches: 0 }, baseSettings).actionId, 's:publish_schedule');
  assert.equal(resolveNextStaffAction({ tournament: { id: 't1' }, pendingVerifications: 0, pendingForms: 0, lockedTeams: 16, draftMatches: 0, publishedMatches: 3, missingCredentials: 2 }, baseSettings).actionId, 's:lobby_credentials');
  assert.equal(resolveNextStaffAction({ tournament: { id: 't1' }, pendingVerifications: 0, pendingForms: 0, lockedTeams: 16, draftMatches: 0, publishedMatches: 3, missingCredentials: 0, draftResults: 1 }, baseSettings).actionId, 's:publish_results');
});

test('buildBracketSvg and renderSvgToPng generate valid stage progression PNG buffers', () => {
  const svg = buildBracketSvg({
    tournament: { name: 'Winter Cup', status: 'ACTIVE' },
    champion: null,
    stages: [
      {
        roundNumber: 1,
        name: 'Qualifiers',
        status: 'COMPLETED',
        topN: 16,
        qualifiedCount: 16,
        eliminatedCount: 24,
        lobbies: [
          {
            lobbyName: 'A',
            matchCount: 3,
            publishedCount: 3,
            draftCount: 0,
            checkedInCount: 18,
            totalSlots: 20,
            teams: [{ tag: 'NXG' }, { tag: 'SOUL' }, { tag: 'GODL' }]
          }
        ],
        qualifications: [{ status: 'QUALIFIED', position: 1, tag: 'NXG', totalPoints: 52 }],
        topStandings: []
      },
      {
        roundNumber: 2,
        name: 'Finals',
        status: 'ACTIVE',
        topN: null,
        qualifiedCount: 0,
        eliminatedCount: 0,
        lobbies: [],
        qualifications: [],
        topStandings: []
      }
    ]
  });
  assert.equal(svg.includes('<svg'), true);
  assert.equal(svg.includes('Winter Cup'), true);
  assert.equal(svg.includes('Qualifiers'), true);
  assert.equal(svg.includes('y="162"'), true);
  const png = renderSvgToPng(svg);
  assert.equal(Buffer.isBuffer(png), true);
  assert.equal(png.subarray(0, 4).toString('hex'), '89504e47');

  const compactSvg = buildBracketSvg({
    tournament: { name: 'Compact Cup', status: 'ACTIVE' },
    champion: null,
    stages: [{
      roundNumber: 1,
      name: 'Qualifiers',
      status: 'ACTIVE',
      topN: null,
      qualifiedCount: 0,
      eliminatedCount: 0,
      lobbies: [],
      qualifications: [],
      topStandings: []
    }]
  });
  assert.equal(compactSvg.includes('width="762"'), true);
  assert.equal(compactSvg.includes('y="162"'), true);
});

test('Web Admin session tokens and /admin portal enforce auth and serve valid HTML/JS', async () => {
  const token = signAdminSessionToken({ guildId: 'g1', userId: 'u1', username: 'Moderator', isAdmin: true });
  const claims = verifyAdminSessionToken(token);
  assert.equal(claims.userId, 'u1');
  assert.equal(claims.isAdmin, true);
  assert.equal(verifyAdminSessionToken(`${token}tampered`), null);

  const expired = signAdminSessionToken({ guildId: 'g1', userId: 'u2', username: 'Late', isAdmin: false }, -1000);
  assert.equal(verifyAdminSessionToken(expired), null);

  const app = express();
  registerAdminRoutes(app, {});
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address();
    const unauth = await fetch(`http://127.0.0.1:${port}/admin`);
    assert.equal(unauth.status, 401);

    const apiUnauth = await fetch(`http://127.0.0.1:${port}/api/admin/overview`);
    assert.equal(apiUnauth.status, 401);

    const authRes = await fetch(`http://127.0.0.1:${port}/admin/auth?token=${encodeURIComponent(token)}`, {
      redirect: 'manual'
    });
    assert.equal(authRes.status, 302);
    const setCookie = authRes.headers.get('set-cookie') || '';
    assert.equal(setCookie.includes('bgmi_admin='), true);
    const cookieHeader = setCookie.split(';')[0];

    const portalRes = await fetch(`http://127.0.0.1:${port}/admin`, {
      headers: { Cookie: cookieHeader }
    });
    assert.equal(portalRes.status, 200);
    const html = await portalRes.text();
    assert.equal(html.includes('saveBatchCreds'), true);
    assert.equal(html.includes('saveAdjustment'), true);
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(match, 'Missing inline script on /admin');
    assert.doesNotThrow(() => new Function(match[1]), 'Invalid JS syntax in /admin');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('generateJoinCode, cardPayload, noticePayload, and standingsRows adjustments behave properly', async () => {
  const code = generateJoinCode();
  assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);

  const card = cardPayload({
    title: 'Test Card',
    subtitle: 'Sub',
    blocks: ['Body'],
    rows: [row(btn('test:btn', 'Action'))]
  });
  assert.equal(Boolean(card.flags & MessageFlags.IsComponentsV2), true);
  assert.equal(card.components.length, 1);

  const notice = noticePayload('Saved', 'Done');
  assert.equal(Boolean(notice.flags & MessageFlags.IsComponentsV2), true);

  let capturedSql = '';
  const mockDb = {
    async query(sql) {
      capturedSql = sql;
      return { rows: [{ id: 't1', tag: 'NXG', adjustment_points: -5, cumulative_points: 15 }] };
    }
  };
  const out = await standingsRows('stg1', 'trn1', mockDb, 1);
  assert.match(capturedSql, /FROM team_adjustments/);
  assert.equal(out[0].adjustment_points, -5);
});
