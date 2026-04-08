require('dotenv').config();
const path = require('path');
const fs = require('fs');
const http = require('http');
const { Telegraf, Markup } = require('telegraf');
const { initDb } = require('./db');
const { downloadTelegramFile } = require('./storage');

const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) {
  console.error('BOT_TOKEN is required');
  process.exit(1);
}

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads');
const FEED_WINDOW_MINUTES = Number(process.env.FEED_WINDOW_MINUTES || 60);
const FEED_WINDOW_MS = FEED_WINDOW_MINUTES * 60 * 1000;

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = initDb(DATA_DIR);
const bot = new Telegraf(BOT_TOKEN);
const ADMIN_IDS = (process.env.ADMIN_IDS || '')
  .split(',')
  .map((v) => v.trim())
  .filter(Boolean)
  .map((v) => Number(v));

function pad2(n) {
  return String(n).padStart(2, '0');
}

function hourKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}${pad2(d.getUTCHours())}`;
}

function getOrCreateUser(ctx) {
  const from = ctx.from;
  const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(from.id);
  if (!existing) {
    db.prepare(`
      INSERT INTO users (id, username, first_name, created_at)
      VALUES (?, ?, ?, ?)
    `).run(from.id, from.username || null, from.first_name || null, Date.now());
  } else {
    db.prepare(`
      UPDATE users SET username = ?, first_name = ? WHERE id = ?
    `).run(from.username || null, from.first_name || null, from.id);
  }
  return db.prepare('SELECT * FROM users WHERE id = ?').get(from.id);
}

function isBlocked(userId) {
  const user = db.prepare('SELECT blocked FROM users WHERE id = ?').get(userId);
  return user && user.blocked === 1;
}

function isAdmin(ctx) {
  if (!ctx.from) return false;
  return ADMIN_IDS.includes(ctx.from.id);
}

function hasPendingReaction(userId) {
  const row = db.prepare('SELECT last_viewed_video_id FROM users WHERE id = ?').get(userId);
  if (!row || !row.last_viewed_video_id) return false;
  const reacted = db.prepare('SELECT id FROM reactions WHERE video_id = ? AND user_id = ?').get(row.last_viewed_video_id, userId);
  return !reacted;
}

async function sendVideo(ctx, video, hour) {
  const keyboard = Markup.inlineKeyboard([
    Markup.button.callback('👍', `like:${video.id}`),
    Markup.button.callback('👎', `dislike:${video.id}`)
  ]);

  let videoMsg;
  try {
    videoMsg = await ctx.replyWithVideoNote({ source: video.local_path }, { reply_markup: keyboard.reply_markup });
  } catch (err) {
    await ctx.reply('Не удалось отправить кружок.');
    return;
  }

  const now = Date.now();
  db.prepare(`
    INSERT OR IGNORE INTO served (user_id, video_id, hour_key, created_at)
    VALUES (?, ?, ?, ?)
  `).run(ctx.from.id, video.id, hour, now);

  db.prepare('UPDATE users SET last_viewed_video_id = ? WHERE id = ?').run(video.id, ctx.from.id);

  db.prepare(`
    INSERT OR IGNORE INTO message_map (chat_id, message_id, video_id, created_at)
    VALUES (?, ?, ?, ?)
  `).run(videoMsg.chat.id, videoMsg.message_id, video.id, now);

  const infoMsg = await ctx.reply(
    'Ответь на это сообщение, чтобы оставить комментарий к кружку.',
    { reply_to_message_id: videoMsg.message_id }
  );

  db.prepare(`
    INSERT OR IGNORE INTO message_map (chat_id, message_id, video_id, created_at)
    VALUES (?, ?, ?, ?)
  `).run(infoMsg.chat.id, infoMsg.message_id, video.id, now);
}

async function sendNextVideo(ctx) {
  const user = getOrCreateUser(ctx);
  if (user.blocked) {
    await ctx.reply('Ты заблокирован в системе.');
    return;
  }

  const now = Date.now();
  const hour = hourKey(now);

  if (user.last_upload_hour !== hour) {
    await ctx.reply('Чтобы открыть доступ к 5 кружкам в этом часе, отправь свой кружок.');
    return;
  }

  if (hasPendingReaction(user.id)) {
    await ctx.reply('Сначала поставь реакцию на предыдущий кружок.');
    return;
  }

  const servedCount = db.prepare('SELECT COUNT(*) AS c FROM served WHERE user_id = ? AND hour_key = ?').get(user.id, hour).c;
  if (servedCount >= 5) {
    await ctx.reply('Лимит 5 кружков в этом часе. Жди следующий час.');
    return;
  }

  const since = now - FEED_WINDOW_MS;
  const video = db.prepare(`
    SELECT * FROM videos
    WHERE deleted = 0
      AND owner_id != ?
      AND created_at >= ?
      AND id NOT IN (
        SELECT video_id FROM served WHERE user_id = ? AND hour_key = ?
      )
    ORDER BY RANDOM()
    LIMIT 1
  `).get(user.id, since, user.id, hour);

  if (!video) {
    await ctx.reply('Пока нет доступных кружков. Попробуй позже.');
    return;
  }

  await sendVideo(ctx, video, hour);
}

bot.start(async (ctx) => {
  getOrCreateUser(ctx);
  await ctx.reply(
    'Привет! Отправь кружок, чтобы открыть доступ к 5 чужим кружкам в этом часе.\n' +
    'Команды: /feed, /comments'
  );
});

bot.command('feed', async (ctx) => {
  await sendNextVideo(ctx);
});

bot.command('comments', async (ctx) => {
  const user = getOrCreateUser(ctx);
  if (user.blocked) {
    await ctx.reply('Ты заблокирован в системе.');
    return;
  }

  if (!user.last_viewed_video_id) {
    await ctx.reply('Сначала посмотри кружок через /feed.');
    return;
  }

  const comments = db.prepare(`
    SELECT c.text, c.created_at, u.username, u.first_name
    FROM comments c
    JOIN users u ON u.id = c.user_id
    WHERE c.video_id = ?
    ORDER BY c.created_at DESC
    LIMIT 5
  `).all(user.last_viewed_video_id);

  if (comments.length === 0) {
    await ctx.reply('Комментариев пока нет.');
    return;
  }

  const lines = comments.map((c) => {
    const name = c.username ? `@${c.username}` : (c.first_name || 'пользователь');
    return `${name}: ${c.text}`;
  });

  await ctx.reply(lines.join('\n'));
});

bot.command('admin_stats', async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.reply('Доступ запрещен.');
    return;
  }

  const users = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  const blocked = db.prepare('SELECT COUNT(*) AS c FROM users WHERE blocked = 1').get().c;
  const videos = db.prepare('SELECT COUNT(*) AS c FROM videos').get().c;
  const deletedVideos = db.prepare('SELECT COUNT(*) AS c FROM videos WHERE deleted = 1').get().c;
  const reactions = db.prepare('SELECT COUNT(*) AS c FROM reactions').get().c;
  const comments = db.prepare('SELECT COUNT(*) AS c FROM comments').get().c;

  await ctx.reply(
    [
      `Пользователи: ${users}`,
      `Заблокированы: ${blocked}`,
      `Кружки всего: ${videos}`,
      `Кружки удалены: ${deletedVideos}`,
      `Реакции: ${reactions}`,
      `Комментарии: ${comments}`
    ].join('\n')
  );
});

bot.command('admin_ban', async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.reply('Доступ запрещен.');
    return;
  }

  const parts = (ctx.message.text || '').trim().split(/\s+/);
  if (parts.length < 2) {
    await ctx.reply('Использование: /admin_ban <telegram_id>');
    return;
  }

  const targetId = Number(parts[1]);
  if (!Number.isFinite(targetId)) {
    await ctx.reply('Некорректный telegram_id');
    return;
  }

  db.prepare('UPDATE users SET blocked = 1 WHERE id = ?').run(targetId);
  await ctx.reply(`Пользователь ${targetId} заблокирован.`);
});

bot.command('admin_unban', async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.reply('Доступ запрещен.');
    return;
  }

  const parts = (ctx.message.text || '').trim().split(/\s+/);
  if (parts.length < 2) {
    await ctx.reply('Использование: /admin_unban <telegram_id>');
    return;
  }

  const targetId = Number(parts[1]);
  if (!Number.isFinite(targetId)) {
    await ctx.reply('Некорректный telegram_id');
    return;
  }

  db.prepare('UPDATE users SET blocked = 0 WHERE id = ?').run(targetId);
  await ctx.reply(`Пользователь ${targetId} разблокирован.`);
});

bot.on('video_note', async (ctx) => {
  const user = getOrCreateUser(ctx);
  if (user.blocked) {
    await ctx.reply('Ты заблокирован в системе.');
    return;
  }

  const videoNote = ctx.message.video_note;
  const fileId = videoNote.file_id;
  const fileUniqueId = videoNote.file_unique_id;

  try {
    const file = await ctx.telegram.getFile(fileId);
    const ext = path.extname(file.file_path || '') || '.mp4';
    const destPath = path.join(UPLOAD_DIR, `${fileUniqueId}${ext}`);

    await downloadTelegramFile(BOT_TOKEN, file.file_path, destPath);

    db.prepare(`
      INSERT INTO videos (owner_id, file_id, file_unique_id, local_path, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(user.id, fileId, fileUniqueId, destPath, Date.now());

    db.prepare(`
      UPDATE users
      SET total_videos = total_videos + 1,
          last_upload_hour = ?
      WHERE id = ?
    `).run(hourKey(), user.id);

    await ctx.reply('Кружок получен. Доступ к 5 кружкам открыт. Напиши /feed');
  } catch (err) {
    console.error(err);
    await ctx.reply('Не удалось сохранить кружок. Попробуй еще раз.');
  }
});

bot.action(/^(like|dislike):(\d+)$/, async (ctx) => {
  const user = getOrCreateUser(ctx);
  if (user.blocked) {
    await ctx.answerCbQuery('Ты заблокирован.');
    return;
  }

  const action = ctx.match[1];
  const videoId = Number(ctx.match[2]);
  const reactionValue = action === 'like' ? 1 : -1;

  try {
    const result = db.transaction(() => {
      const video = db.prepare('SELECT * FROM videos WHERE id = ?').get(videoId);
      if (!video || video.deleted) return { status: 'not_found' };

      const existing = db.prepare('SELECT id FROM reactions WHERE video_id = ? AND user_id = ?').get(videoId, user.id);
      if (existing) return { status: 'already' };

      db.prepare(`
        INSERT INTO reactions (video_id, user_id, reaction, created_at)
        VALUES (?, ?, ?, ?)
      `).run(videoId, user.id, reactionValue, Date.now());

      if (reactionValue === 1) {
        db.prepare('UPDATE videos SET likes = likes + 1 WHERE id = ?').run(videoId);
      } else {
        db.prepare('UPDATE videos SET dislikes = dislikes + 1 WHERE id = ?').run(videoId);
      }

      const updated = db.prepare('SELECT likes, dislikes, owner_id FROM videos WHERE id = ?').get(videoId);
      const total = updated.likes + updated.dislikes;
      let deletedNow = false;

      if (total >= 30 && updated.dislikes / total >= 0.7) {
        db.prepare('UPDATE videos SET deleted = 1, delete_reason = ? WHERE id = ?').run('too_many_dislikes', videoId);
        deletedNow = true;

        db.prepare('UPDATE users SET deleted_videos = deleted_videos + 1 WHERE id = ?').run(updated.owner_id);
        const owner = db.prepare('SELECT total_videos, deleted_videos FROM users WHERE id = ?').get(updated.owner_id);
        if (owner && owner.deleted_videos >= 5 && owner.deleted_videos / owner.total_videos > 0.5) {
          db.prepare('UPDATE users SET blocked = 1 WHERE id = ?').run(updated.owner_id);
        }
      }

      return { status: 'ok', deletedNow, ownerId: updated.owner_id };
    })();

    if (result.status === 'not_found') {
      await ctx.answerCbQuery('Кружок недоступен');
      return;
    }
    if (result.status === 'already') {
      await ctx.answerCbQuery('Реакция уже поставлена');
      return;
    }

    if (result.deletedNow) {
      const video = db.prepare('SELECT local_path FROM videos WHERE id = ?').get(videoId);
      if (video && video.local_path && fs.existsSync(video.local_path)) {
        try { fs.unlinkSync(video.local_path); } catch (_) {}
      }
    }

    await ctx.answerCbQuery('Готово');
    await sendNextVideo(ctx);
  } catch (err) {
    console.error(err);
    await ctx.answerCbQuery('Ошибка');
  }
});

bot.on('text', async (ctx) => {
  const user = getOrCreateUser(ctx);
  if (user.blocked) return;

  const text = ctx.message.text || '';
  if (text.startsWith('/')) return;

  const reply = ctx.message.reply_to_message;
  if (!reply) return;

  const map = db.prepare('SELECT video_id FROM message_map WHERE chat_id = ? AND message_id = ?').get(
    ctx.chat.id,
    reply.message_id
  );

  if (!map) return;

  db.prepare(`
    INSERT INTO comments (video_id, user_id, text, created_at)
    VALUES (?, ?, ?, ?)
  `).run(map.video_id, user.id, text.slice(0, 500), Date.now());

  await ctx.reply('Комментарий добавлен.');
});

bot.catch((err) => {
  console.error('Bot error', err);
});

bot.launch();

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));

const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('ok');
}).listen(port);
