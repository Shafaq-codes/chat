const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

// 1. User Schema (Email, Username, Hashed Password)
const UserSchema = new mongoose.Schema({
  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true,
    index: true
  },
  username: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true,
    minlength: 2,
    maxlength: 25,
    index: true
  },
  password: {
    type: String,
    required: true
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
});

// Helper to hash password
UserSchema.pre('save', async function (next) {
  if (!this.isModified('password')) return next();
  try {
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
    next();
  } catch (err) {
    next(err);
  }
});

// Compare password helper
UserSchema.methods.comparePassword = async function (candidatePassword) {
  return bcrypt.compare(candidatePassword, this.password);
};

// 2. Chat Message Schema (Persistent 1-on-1 Chats)
const MessageSchema = new mongoose.Schema({
  from: {
    type: String,
    required: true,
    lowercase: true,
    trim: true,
    index: true
  },
  to: {
    type: String,
    required: true,
    lowercase: true,
    trim: true,
    index: true
  },
  text: {
    type: String,
    required: true,
    maxlength: 1000
  },
  time: {
    type: String,
    default: () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
  },
  createdAt: {
    type: Date,
    default: Date.now,
    index: true
  }
});

const User = mongoose.model('User', UserSchema);
const Message = mongoose.model('Message', MessageSchema);

let isDbConnected = false;

async function connectDB(uri) {
  if (!uri) {
    console.log('⚠️  No MONGODB_URI found in .env. Running in temporary memory mode.');
    return false;
  }

  try {
    await mongoose.connect(uri);
    isDbConnected = true;
    console.log('✅ Successfully connected to MongoDB database!');
    return true;
  } catch (err) {
    console.error('⚠️  MongoDB Connection Error:', err.message);
    console.log('👉 Tip: Check your MONGODB_URI in .env.');
    isDbConnected = false;
    return false;
  }
}

module.exports = {
  connectDB,
  User,
  Message,
  isDbConnected: () => isDbConnected
};
