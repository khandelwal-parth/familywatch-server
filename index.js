const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

// rooms: { [code]: { senderSocketId: string, viewers: string[] } }
const rooms = new Map();

function generateCode() {
  let code;
  do {
    code = Math.floor(100000 + Math.random() * 900000).toString();
  } while (rooms.has(code));
  return code;
}

// Ping endpoint — keeps Render free tier alive via cronjob
app.get('/ping', (req, res) => {
  res.json({ status: 'alive', rooms: rooms.size, timestamp: new Date().toISOString() });
});

app.get('/', (req, res) => {
  res.json({ app: 'FamilyWatch Signaling Server', status: 'running' });
});

io.on('connection', (socket) => {
  console.log(`[+] Socket connected: ${socket.id}`);

  // ── SENDER ──────────────────────────────────────────────────────────────
  socket.on('create-room', () => {
    // Clean up any old room this socket owned
    for (const [code, room] of rooms.entries()) {
      if (room.senderSocketId === socket.id) {
        rooms.delete(code);
        console.log(`[room] Cleaned up old room ${code} for sender ${socket.id}`);
      }
    }

    const code = generateCode();
    rooms.set(code, { senderSocketId: socket.id, viewers: [] });
    socket.join(`room:${code}`);
    socket.data.role = 'sender';
    socket.data.code = code;

    socket.emit('room-created', { code });
    console.log(`[room] Created room ${code} for sender ${socket.id}`);
  });

  // Sender forwards an offer to a specific viewer
  socket.on('offer', ({ viewerSocketId, sdp }) => {
    io.to(viewerSocketId).emit('offer', { senderSocketId: socket.id, sdp });
  });

  // Sender forwards ICE candidate to a specific viewer
  socket.on('ice-candidate', ({ targetSocketId, candidate }) => {
    io.to(targetSocketId).emit('ice-candidate', { fromSocketId: socket.id, candidate });
  });

  // ── VIEWER ──────────────────────────────────────────────────────────────
  socket.on('join-room', ({ code }) => {
    const room = rooms.get(code);
    if (!room) {
      socket.emit('join-error', { message: 'Room not found. Check the code and try again.' });
      return;
    }

    room.viewers.push(socket.id);
    socket.join(`room:${code}`);
    socket.data.role = 'viewer';
    socket.data.code = code;

    // Tell viewer the join succeeded and who the sender is
    socket.emit('join-success', { senderSocketId: room.senderSocketId, viewerCount: room.viewers.length });

    // Tell sender a new viewer joined so it can initiate WebRTC offer
    io.to(room.senderSocketId).emit('viewer-joined', {
      viewerSocketId: socket.id,
      viewerCount: room.viewers.length
    });

    console.log(`[room] Viewer ${socket.id} joined room ${code} (${room.viewers.length} viewers)`);
  });

  // Viewer sends answer back to sender
  socket.on('answer', ({ senderSocketId, sdp }) => {
    io.to(senderSocketId).emit('answer', { viewerSocketId: socket.id, sdp });
  });

  // ── DISCONNECT ──────────────────────────────────────────────────────────
  socket.on('disconnect', () => {
    const { role, code } = socket.data;
    console.log(`[-] Socket disconnected: ${socket.id} (${role || 'unknown'}, room: ${code || 'none'})`);

    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;

    if (role === 'sender') {
      // Notify all viewers, then delete the room
      io.to(`room:${code}`).emit('sender-disconnected');
      rooms.delete(code);
      console.log(`[room] Room ${code} deleted (sender left)`);
    } else if (role === 'viewer') {
      // Remove from viewer list, notify sender
      room.viewers = room.viewers.filter(id => id !== socket.id);
      io.to(room.senderSocketId).emit('viewer-left', {
        viewerSocketId: socket.id,
        viewerCount: room.viewers.length
      });
      console.log(`[room] Viewer left room ${code} (${room.viewers.length} viewers remaining)`);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`FamilyWatch server running on port ${PORT}`);
});