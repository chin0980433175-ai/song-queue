const express = require('express');
const http = require('http');
const path = require('path');
const QRCode = require('qrcode');
const yts = require('yt-search');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, 'public')));

/* ---------- 1) ค้นหาเพลง (ไม่ต้องใช้ API key) ---------- */
app.get('/api/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  if (!q) return res.json([]);
  try {
    const r = await yts(q);
    res.json(r.videos.slice(0, 15).map(v => ({
      videoId: v.videoId,
      title: v.title,
      author: v.author?.name || '',
      duration: v.seconds,
      thumb: `https://i.ytimg.com/vi/${v.videoId}/mqdefault.jpg`,
    })));
  } catch (e) {
    console.error('search error:', e.message);
    res.status(500).json({ error: 'search failed' });
  }
});

/* ---------- 2) QR Code ของห้อง ---------- */
app.get('/api/qr', async (req, res) => {
  try {
    const text = String(req.query.text || '').slice(0, 300);
    res.type('svg').send(await QRCode.toString(text, { type: 'svg', margin: 1 }));
  } catch {
    res.status(400).end();
  }
});

/* ---------- 3) ห้องและคิว (เก็บในหน่วยความจำ) ---------- */
const rooms = new Map();
let nextId = 1;

function getRoom(code) {
  if (!rooms.has(code)) {
    rooms.set(code, { current: null, queue: [], playing: false, position: 0,
      updatedAt: Date.now(), timer: null, cleanup: null });
  }
  return rooms.get(code);
}

// ตำแหน่งเพลง ณ ตอนนี้ (วินาที) เซิร์ฟเวอร์เป็นคนตัดสิน
const positionOf = r =>
  r.playing ? r.position + (Date.now() - r.updatedAt) / 1000 : r.position;

const snapshot = (code, r) => ({
  current: r.current, queue: r.queue, playing: r.playing,
  position: r.position, updatedAt: r.updatedAt,
  online: io.sockets.adapter.rooms.get(code)?.size || 0,
});
const broadcast = code => {
  const r = rooms.get(code);
  if (r) io.to(code).emit('state', snapshot(code, r));
};

// สำรอง: ถ้าไม่มีเครื่องไหนแจ้งว่าเพลงจบ เซิร์ฟเวอร์จะข้ามเอง
function schedule(code) {
  const r = rooms.get(code);
  clearTimeout(r.timer);
  if (!r.current || !r.playing || !r.current.duration) return;
  const left = r.current.duration - positionOf(r) + 3;
  r.timer = setTimeout(() => playNext(code), Math.max(left, 1) * 1000);
}

function playNext(code) {
  const r = rooms.get(code);
  if (!r) return;
  r.current = r.queue.shift() || null;
  r.playing = !!r.current;
  r.position = 0;
  r.updatedAt = Date.now();
  schedule(code);
  broadcast(code);
}

/* ---------- 4) การเชื่อมต่อแบบเรียลไทม์ ---------- */
io.on('connection', socket => {
  let code = null, name = 'เพื่อน';

  // ใช้เทียบนาฬิกาเครื่องผู้ใช้กับเซิร์ฟเวอร์
  socket.on('time', ack => typeof ack === 'function' && ack(Date.now()));

  socket.on('join', data => {
    const c = String(data?.room || '').toUpperCase();
    if (!/^[A-Z0-9]{4,8}$/.test(c)) return;
    if (code && code !== c) return;
    code = c;
    name = String(data?.name || '').trim().slice(0, 20) || 'เพื่อน';
    clearTimeout(getRoom(code).cleanup);
    socket.join(code);
    broadcast(code);
  });

  const room = () => (code ? rooms.get(code) : null);

  socket.on('add', (s, ack) => {
    const r = room();
    if (!r || !/^[\w-]{11}$/.test(s?.videoId) || r.queue.length >= 100) return;
    r.queue.push({
      id: nextId++,
      videoId: s.videoId,
      title: String(s.title || '').slice(0, 150),
      author: String(s.author || '').slice(0, 60),
      duration: Math.max(0, Number(s.duration) || 0),
      thumb: `https://i.ytimg.com/vi/${s.videoId}/mqdefault.jpg`,
      by: name,
    });
    if (typeof ack === 'function') ack(true);
    r.current ? broadcast(code) : playNext(code);
  });

  socket.on('remove', id => {
    const r = room();
    if (!r) return;
    r.queue = r.queue.filter(s => s.id !== id);
    broadcast(code);
  });

  socket.on('toggle', () => {
    const r = room();
    if (!r?.current) return;
    r.position = positionOf(r);
    r.updatedAt = Date.now();
    r.playing = !r.playing;
    schedule(code);
    broadcast(code);
  });

  socket.on('seek', sec => {
    const r = room();
    if (!r?.current || !Number.isFinite(sec)) return;
    r.position = Math.min(Math.max(sec, 0), r.current.duration || sec);
    r.updatedAt = Date.now();
    schedule(code);
    broadcast(code);
  });

  // ส่ง id มาด้วย กันหลายเครื่องสั่งข้ามซ้อนกัน
  socket.on('next', id => {
    if (room()?.current?.id === id) playNext(code);
  });

  socket.on('disconnect', () => {
    const r = room();
    if (!r) return;
    broadcast(code);
    if (!io.sockets.adapter.rooms.get(code)) {
      const c = code;
      r.cleanup = setTimeout(() => {
        clearTimeout(r.timer);
        rooms.delete(c);
      }, 60 * 60 * 1000);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`เปิดเว็บที่ http://localhost:${PORT}`));
