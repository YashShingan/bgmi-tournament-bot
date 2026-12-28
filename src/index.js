import { Client, Events, GatewayIntentBits } from 'discord.js';
import express from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';

import { assertConfig, config } from './config.js';
import { pool, q, shortId } from './db.js';
import { createPlayerHandlers } from './handlers/player.js';
import { createStaffOpsHandlers } from './handlers/staff-ops.js';
import { createStaffOverrideHandlers } from './handlers/staff-overrides.js';
import { createStaffSettingsHandlers } from './handlers/staff-settings.js';
import { applySchemaMigrations } from './migrate.js';
import { errorReply, notifyStaff } from './shared.js';
import { postPublicBoard } from './ui/brackets.js';
import { refreshPanels } from './ui/panels.js';
import { registerAdminRoutes } from './web/admin.js';
import { notifyBroadcastUpdate, registerBroadcastRoutes } from './web/broadcast.js';
import { createOutboxWorkers } from './workers/outbox-reminders.js';

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.DirectMessages
  ]
});

const { processOutbox, sendReminders, scheduleOutboxKick } = createOutboxWorkers(client);
const player = createPlayerHandlers({ client, scheduleOutboxKick });
const staffOps = createStaffOpsHandlers({ client, scheduleOutboxKick });
const staffSettings = createStaffSettingsHandlers({ client });
const staffOverrides = createStaffOverrideHandlers({ client, scheduleOutboxKick });

async function dispatchFirst(handlers, interaction) {
  for (const fn of handlers) {
    if (await fn(interaction)) return true;
  }
  return false;
}

client.on(Events.InteractionCreate, async interaction => {
  try {
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === 'status') return await player.handleStatusCommand(interaction);
      if (interaction.commandName === 'panel') return await staffSettings.handlePanelCommand(interaction);
      if (interaction.commandName === 'guide') {
        interaction.customId = 's:guide';
        return await staffSettings.handleButton(interaction);
      }
      if (interaction.commandName === 'staff') {
        interaction.customId = 's:home';
        return await staffOps.handleButton(interaction);
      }
      return;
    }

    if (interaction.isButton()) {
      await dispatchFirst(
        [player.handleButton, staffOps.handleButton, staffSettings.handleButton, staffOverrides.handleButton],
        interaction
      );
      return;
    }

    if (interaction.isStringSelectMenu() || interaction.isChannelSelectMenu() || interaction.isRoleSelectMenu() || interaction.isUserSelectMenu()) {
      await dispatchFirst(
        [player.handleSelect, staffOps.handleSelect, staffSettings.handleSelect, staffOverrides.handleSelect],
        interaction
      );
      return;
    }

    if (interaction.isModalSubmit()) {
      await dispatchFirst(
        [player.handleModal, staffOps.handleModal, staffSettings.handleModal, staffOverrides.handleModal],
        interaction
      );
    }
  } catch (error) {
    await errorReply(interaction, error);
  }
});

/* -------------------------------------------------------------------------- */
/* HTTP Server (Health, Forms Webhook, OBS Studio & Web Admin)                 */
/* -------------------------------------------------------------------------- */

const app = express();
registerBroadcastRoutes(app);
registerAdminRoutes(app, { client, refreshPanels, scheduleOutboxKick, postPublicBoard, notifyBroadcastUpdate });

app.get('/health', async (_req, res) => {
  try {
    await q('SELECT 1');
    return res.json({ ok: true, db: 'up', botReady: client.isReady() });
  } catch (error) {
    return res.status(503).json({ ok: false, db: 'down', error: error.message });
  }
});

app.post('/webhooks/forms', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    if (!config.formsSecret) {
      return res.status(503).json({ ok: false, error: 'Webhook secret not configured' });
    }

    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
    const signature = String(req.get('x-bgmi-signature') || '').trim();
    const expected = createHmac('sha256', config.formsSecret).update(rawBody).digest('base64');

    const sigBuf = Buffer.from(signature, 'utf8');
    const expBuf = Buffer.from(expected, 'utf8');
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      return res.status(401).json({ ok: false, error: 'Invalid signature' });
    }

    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return res.status(400).json({ ok: false, error: 'Invalid JSON payload' });
    }

    const responseId = payload.responseId ? String(payload.responseId) : null;
    const answers = payload.answers && typeof payload.answers === 'object' ? payload.answers : {};
    const token = payload.token
      ? String(payload.token)
      : answers['Registration token']
        ? String(answers['Registration token'])
        : null;

    const requiredAnswers = ['Team name', 'Team tag', 'Captain Discord user ID', 'Captain BGMI UID', 'Captain exact IGN'];
    const validationErrors = requiredAnswers
      .filter(k => !answers[k] || !String(answers[k]).trim())
      .map(k => `Missing ${k}`);

    const formGuildId = payload.guildId ? String(payload.guildId) : config.guildId;
    const inserted = await q(
      `INSERT INTO pending_registrations (id, guild_id, source, form_response_id, token, raw_payload, status, validation_errors)
       VALUES ($1,$2,'GOOGLE_FORMS',$3,$4,$5::jsonb,'PENDING',$6::jsonb)
       ON CONFLICT (form_response_id) DO NOTHING RETURNING id`,
      [shortId('reg'), formGuildId, responseId, token, JSON.stringify(payload), JSON.stringify(validationErrors)]
    );

    if (inserted.length) {
      await notifyStaff(client, formGuildId, `New Google Forms registration queued (\`${responseId || inserted[0].id}\`). Use **Form Queue** to review.`);
      await refreshPanels(client, formGuildId);
    }

    return res.json({ ok: true, deduplicated: inserted.length === 0 });
  } catch (error) {
    console.error('Forms webhook error:', error);
    return res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

/* -------------------------------------------------------------------------- */
/* Startup & Shutdown                                                          */
/* -------------------------------------------------------------------------- */

let outboxTimer = null;
let reminderTimer = null;
let httpServer = null;
let shuttingDown = false;

client.once(Events.ClientReady, readyClient => {
  console.log(`Discord bot ready as ${readyClient.user.tag}`);
  scheduleOutboxKick();
  outboxTimer = setInterval(() => {
    processOutbox().catch(error => console.error('Outbox loop error:', error));
  }, 5000);
  reminderTimer = setInterval(() => {
    sendReminders().catch(error => console.error('Reminder loop error:', error));
  }, 30000);
});

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down...`);
  if (outboxTimer) clearInterval(outboxTimer);
  if (reminderTimer) clearInterval(reminderTimer);
  if (httpServer) await new Promise(resolve => httpServer.close(resolve));
  client.destroy();
  await pool.end().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

async function start() {
  assertConfig();
  await q('SELECT 1');
  await applySchemaMigrations();
  await q(`UPDATE outbox_jobs SET status = 'PENDING', next_attempt_at = now() WHERE status = 'PROCESSING'`);

  httpServer = app.listen(config.port, () => {
    console.log(`HTTP server listening on port ${config.port}`);
  });
  await client.login(config.token);
}

start().catch(error => {
  console.error('Fatal startup error:', error);
  process.exit(1);
});
