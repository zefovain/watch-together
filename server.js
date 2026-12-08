'use strict';

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 8080);
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const REQUIRE_TELEGRAM_AUTH = String(process.env.REQUIRE_TELEGRAM_AUTH || 'false').toLowerCase() === 'true';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
const MAX_ROOMS = Number(process.env.MAX_ROOMS || 1000);
const MAX_USERS_PER_ROOM = Number(process.env.MAX_USERS_PER_ROOM || 30);
const rooms = new Map();

const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: true, service: 'watchtogether', rooms: rooms.size }));
  }
  res.writeHead(404); res.end('Not found');
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

function safeText(value, max = 120) { return String(value || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max); }
function roomCode(value) { return safeText(value, 30).replace(/[^a-zA-Z0-9_-]/g, '') || 'main'; }
function send(ws, type, data) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, data })); }
function broadcast(room, type, data, except = null) {
  for (const client of room.clients) if (client !== except) send(client, type, data);
}
function snapshot(room) {
  return { room: room.code, members: [...room.clients].filter(c => c.readyState === WebSocket.OPEN).map(c => ({ id: c.id, name: c.name })), media: room.media, playback: room.playback };
}
function getRoom(code) {
  let room = rooms.get(code);
  if (!room) {
    if (rooms.size >= MAX_ROOMS) return null;
    room = { code, clients: new Set(), media: null, playback: { time: 0, paused: true, updatedAt: Date.now() } };
    rooms.set(code, room);
  }
  return room;
}
function leave(ws) {
  const room = ws.room;
  if (!room) return;
  room.clients.delete(ws);
  broadcast(room, 'members', snapshot(room).members);
  if (!room.clients.size) rooms.delete(room.code);
  ws.room = null;
}
function verifyTelegramInitData(initData) {
  if (!BOT_TOKEN) return !REQUIRE_TELEGRAM_AUTH;
  if (!initData || typeof initData !== 'string' || initData.length > 4096) return false;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return false;
  params.delete('hash');
  const authDate = Number(params.get('auth_date') || 0);
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) return false;
  const dataCheckString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calculated = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  try { return crypto.timingSafeEqual(Buffer.from(calculated, 'hex'), Buffer.from(hash, 'hex')); } catch { return false; }
}
function validHttpsUrl(value) {
  try { const u = new URL(value); return u.protocol === 'https:' && u.href.length <= 2048; } catch { return false; }
}
function parseYouTube(value) {
  try {
    const u = new URL(value);
    let id = '';
    if (u.hostname === 'youtu.be') id = u.pathname.slice(1);
    else if (/(^|\.)youtube\.com$/.test(u.hostname)) id = u.searchParams.get('v') || (u.pathname.match(/\/(?:embed|shorts|live)\/([\w-]{11})/) || [])[1] || '';
    return /^[\w-]{11}$/.test(id) ? id : null;
  } catch { return null; }
}
function mediaFrom(input) {
  if (!input || typeof input !== 'object') return null;
  if (input.kind === 'youtube') {
    const id = safeText(input.id, 20);
    return /^[\w-]{11}$/.test(id) ? { kind: 'youtube', id, title: safeText(input.title, 100) } : null;
  }
  if (input.kind === 'direct') {
    const url = safeText(input.url, 2048);
    if (!validHttpsUrl(url) || !/\.(mp4|webm|m3u8|mov|m4v|ogv)(\?|#|$)/i.test(url)) return null;
    return { kind: 'direct', url, title: safeText(input.title, 100) };
  }
  return null;
}

server.on('upgrade', (req, socket, head) => {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.length && origin && !ALLOWED_ORIGINS.includes(origin)) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return socket.destroy(); }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

wss.on('connection', ws => {
  ws.id = crypto.randomBytes(8).toString('hex');
  ws.name = 'Гость';
  ws.lastMessageAt = 0;
  ws.on('message', raw => {
    if (raw.length > 12 * 1024) return;
    let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
    const now = Date.now();
    if (now - ws.lastMessageAt < 25 && msg.type !== 'ping') return;
    ws.lastMessageAt = now;
    const d = msg.data || {};

    if (msg.type === 'join') {
      if (REQUIRE_TELEGRAM_AUTH && !verifyTelegramInitData(d.initData)) return send(ws, 'error', { message: 'Не удалось проверить Telegram. Открой приложение через своего бота.' });
      if (BOT_TOKEN && d.initData && !verifyTelegramInitData(d.initData)) return send(ws, 'error', { message: 'Проверка Telegram не пройдена. Перезапусти Mini App.' });
      leave(ws);
      const code = roomCode(d.room);
      const room = getRoom(code);
      if (!room) return send(ws, 'error', { message: 'Сейчас слишком много активных комнат. Попробуйте позже.' });
      if (room.clients.size >= MAX_USERS_PER_ROOM) return send(ws, 'error', { message: 'В комнате достигнут лимит участников.' });
      ws.room = room; ws.name = safeText(d.name, 20) || 'Гость'; room.clients.add(ws);
      send(ws, 'joined', { ...snapshot(room), clientId: ws.id });
      broadcast(room, 'members', snapshot(room).members);
      broadcast(room, 'system', { text: `${ws.name} присоединился(ась)` }, ws);
      return;
    }
    const room = ws.room;
    if (!room) return;
    if (msg.type === 'set-media') {
      const media = mediaFrom(d.media);
      if (!media) return send(ws, 'error', { message: 'Неподдерживаемая ссылка. Используйте YouTube или прямую HTTPS-ссылку на видеофайл.' });
      room.media = media; room.playback = { time: 0, paused: true, updatedAt: Date.now() };
      broadcast(room, 'media', { media, by: ws.name });
      broadcast(room, 'playback', room.playback);
    } else if (msg.type === 'playback') {
      const time = Math.max(0, Math.min(Number(d.time) || 0, 60 * 60 * 24));
      room.playback = { time, paused: !!d.paused, updatedAt: Date.now() };
      broadcast(room, 'playback', room.playback, ws);
    } else if (msg.type === 'chat') {
      const text = safeText(d.text, 500);
      if (text) broadcast(room, 'chat', { id: ws.id, name: ws.name, text, at: now });
    } else if (msg.type === 'cue') {
      if (d.action === 'pause' || d.action === 'countdown') broadcast(room, 'cue', { action: d.action, by: ws.name });
    } else if (msg.type === 'request-state') {
      send(ws, 'state', snapshot(room));
    } else if (msg.type === 'ping') send(ws, 'pong', { at: now });
  });
  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});

server.listen(PORT, '0.0.0.0', () => console.log(`WatchTogether server listening on ${PORT}`));
