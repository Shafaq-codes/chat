require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const jwt = require('jsonwebtoken');
const { connectDB, User, Message, isDbConnected } = require('./db');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI;
const JWT_SECRET = process.env.JWT_SECRET || 'pulse_secret_key_jwt_987654321';

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Online sockets map: username -> socket.id
const onlineUsers = {};
// socket.id -> username
const socketToUser = {};

// Rate limiting store: socketId -> Array<timestamp>
const messageTimestamps = new Map();

function checkRateLimit(socketId) {
  const now = Date.now();
  const windowMs = 10 * 1000; // 10 seconds
  const maxMessages = 20;

  if (!messageTimestamps.has(socketId)) {
    messageTimestamps.set(socketId, [now]);
    return { allowed: true };
  }

  const timestamps = messageTimestamps.get(socketId).filter((time) => now - time < windowMs);

  if (timestamps.length >= maxMessages) {
    const oldest = timestamps[0];
    const waitSeconds = Math.ceil((windowMs - (now - oldest)) / 1000);
    messageTimestamps.set(socketId, timestamps);
    return {
      allowed: false,
      message: `Rate limit: Maximum 20 messages per 10 seconds. Please wait ${waitSeconds}s.`
    };
  }

  timestamps.push(now);
  messageTimestamps.set(socketId, timestamps);
  return { allowed: true };
}

// Auth Middleware for Express
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.status(401).json({ success: false, message: 'Authentication required' });

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ success: false, message: 'Invalid or expired token' });
    req.user = user;
    next();
  });
}

// REST Endpoints: Register & Login
app.post('/api/register', async (req, res) => {
  try {
    const { email, username, password } = req.body;

    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanUsername = (username || '').trim().toLowerCase();

    if (!cleanEmail || !cleanUsername || !password) {
      return res.status(400).json({ success: false, message: 'All fields are required' });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ success: false, message: 'Invalid email address' });
    }

    if (cleanUsername.length < 2 || cleanUsername.length > 25) {
      return res.status(400).json({ success: false, message: 'Username must be 2-25 characters' });
    }

    if (!/^[a-zA-Z0-9_]+$/.test(cleanUsername)) {
      return res.status(400).json({ success: false, message: 'Only letters, numbers and _ allowed in username' });
    }

    if (password.length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
    }

    if (!isDbConnected()) {
      return res.status(503).json({ success: false, message: 'Database is not connected. Please check MONGODB_URI in .env.' });
    }

    // Check if email or username already exists
    const existing = await User.findOne({
      $or: [{ email: cleanEmail }, { username: cleanUsername }]
    });

    if (existing) {
      if (existing.email === cleanEmail) {
        return res.status(400).json({ success: false, message: 'An account with this email already exists' });
      }
      return res.status(400).json({ success: false, message: 'This username is already taken. Please choose another.' });
    }

    const newUser = await User.create({
      email: cleanEmail,
      username: cleanUsername,
      password
    });

    const token = jwt.sign(
      { id: newUser._id, username: newUser.username, email: newUser.email },
      JWT_SECRET,
      { expiresIn: '30d' }
    );

    res.json({
      success: true,
      token,
      user: { username: newUser.username, email: newUser.email }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Registration failed: ' + err.message });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { identifier, password } = req.body;
    const cleanId = (identifier || '').trim().toLowerCase();

    if (!cleanId || !password) {
      return res.status(400).json({ success: false, message: 'Email/Username and password required' });
    }

    if (!isDbConnected()) {
      return res.status(503).json({ success: false, message: 'Database is not connected. Please check MONGODB_URI in .env.' });
    }

    // Find by email or username
    const user = await User.findOne({
      $or: [{ email: cleanId }, { username: cleanId }]
    });

    if (!user) {
      return res.status(401).json({ success: false, message: 'Invalid credentials. User not found.' });
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Incorrect password.' });
    }

    const token = jwt.sign(
      { id: user._id, username: user.username, email: user.email },
      JWT_SECRET,
      { expiresIn: '30d' }
    );

    res.json({
      success: true,
      token,
      user: { username: user.username, email: user.email }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Login failed: ' + err.message });
  }
});

app.get('/api/me', authenticateToken, async (req, res) => {
  res.json({ success: true, user: req.user });
});

// Search all registered users in database
app.get('/api/users/search', authenticateToken, async (req, res) => {
  try {
    const query = (req.query.q || '').trim().toLowerCase();
    const currentUsername = req.user.username;

    const filter = {
      username: { $ne: currentUsername }
    };

    if (query) {
      filter.username.$regex = query;
      filter.username.$options = 'i';
    }

    const users = await User.find(filter, 'username email createdAt').limit(25).lean();

    const results = users.map((u) => ({
      username: u.username,
      online: !!onlineUsers[u.username]
    }));

    res.json({ success: true, users: results });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Fetch past chat history with a specific partner
app.get('/api/messages/:partner', authenticateToken, async (req, res) => {
  try {
    const currentUser = req.user.username;
    const partner = (req.params.partner || '').trim().toLowerCase();

    if (!partner) return res.status(400).json({ success: false, message: 'Partner required' });

    const messages = await Message.find({
      $or: [
        { from: currentUser, to: partner },
        { from: partner, to: currentUser }
      ]
    })
      .sort({ createdAt: 1 })
      .limit(200)
      .lean();

    res.json({ success: true, messages });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Socket.io Real-time Handlers
io.on('connection', (socket) => {
  // Join socket with authenticated username
  socket.on('authenticate', (token, callback) => {
    if (!token) return callback && callback({ success: false, message: 'Token missing' });

    jwt.verify(token, JWT_SECRET, (err, decoded) => {
      if (err) return callback && callback({ success: false, message: 'Invalid token' });

      const username = decoded.username;
      onlineUsers[username] = socket.id;
      socketToUser[socket.id] = username;

      if (callback) callback({ success: true, username });

      // Broadcast to other users that this user is online
      io.emit('user-status-changed', { username, online: true });
    });
  });

  // Send private message with MongoDB persistence & Rate Limiting
  socket.on('send-message', async ({ to, text }, callback) => {
    const fromUser = socketToUser[socket.id];
    if (!fromUser) {
      return callback && callback({ success: false, message: 'Not logged in' });
    }

    const cleanText = (text || '').trim();
    if (!cleanText) {
      return callback && callback({ success: false, message: 'Message cannot be empty' });
    }

    if (cleanText.length > 1000) {
      return callback && callback({ success: false, message: 'Message too long (Max 1000 chars)' });
    }

    // Rate Limiting: Max 20 messages in 10 seconds
    const rateCheck = checkRateLimit(socket.id);
    if (!rateCheck.allowed) {
      return callback && callback({ success: false, message: rateCheck.message });
    }

    const recipient = (to || '').trim().toLowerCase();
    const timeFormatted = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

    // Save message into MongoDB
    let savedMsg = {
      from: fromUser,
      to: recipient,
      text: cleanText,
      time: timeFormatted,
      createdAt: new Date()
    };

    if (isDbConnected()) {
      try {
        const doc = await Message.create({
          from: fromUser,
          to: recipient,
          text: cleanText,
          time: timeFormatted
        });
        savedMsg = doc;
      } catch (err) {
        console.error('Error saving message to MongoDB:', err.message);
      }
    }

    // If recipient is online, deliver real-time
    const recipientSocketId = onlineUsers[recipient];
    if (recipientSocketId) {
      io.to(recipientSocketId).emit('receive-message', {
        from: fromUser,
        to: recipient,
        text: cleanText,
        time: timeFormatted
      });
    }

    if (callback) {
      callback({
        success: true,
        message: {
          from: fromUser,
          to: recipient,
          text: cleanText,
          time: timeFormatted
        }
      });
    }
  });

  // Disconnect
  socket.on('disconnect', () => {
    const username = socketToUser[socket.id];
    if (username) {
      delete onlineUsers[username];
      delete socketToUser[socket.id];
      messageTimestamps.delete(socket.id);
      io.emit('user-status-changed', { username, online: false });
    }
  });
});

async function startServer() {
  if (MONGODB_URI) {
    await connectDB(MONGODB_URI);
  } else {
    console.log('⚠️  Please provide MONGODB_URI in .env to enable database accounts and chat persistence.');
  }

  server.listen(PORT, () => {
    console.log(`🚀 Server running at http://localhost:${PORT}`);
  });
}

startServer();
