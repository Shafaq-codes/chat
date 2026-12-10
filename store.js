// Storage layer. Uses memory by default; uses MongoDB when MONGODB_URI is set.
// MongoDB holds:
//   users      - username, token hash and block list
//   retired    - usernames that are gone for good
//   msgs       - chats (auto-expire after 24 hours with TTL index)
//   admin_logs - server audit & admin logs persisted permanently

function memoryStore() {
  const memLogs = [];
  return {
    kind: 'memory (data is lost on restart)',
    async init() {},
    async loadAll() { return { users: [], msgs: [], retired: [] }; },
    saveUser() {}, deleteUser() {}, saveMsg() {}, deleteMsg() {}, saveRetired() {}, deleteRetired() {},
    saveAdminLog(e) {
      memLogs.unshift({ ...e, id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), createdAt: new Date() });
      if (memLogs.length > 200) memLogs.pop();
    },
    async getAdminLogs(limit = 100) { return memLogs.slice(0, limit); }
  };
}

function mongoStore(uri, TTL) {
  const { MongoClient } = require('mongodb');
  let client, db;
  const col = (n) => db.collection(n);
  const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { console.error('db error:', e.message); } };
  const strip = (d) => { if (!d) return null; const { _id, ...rest } = d; return { id: _id, ...rest }; };

  return {
    kind: 'MongoDB',
    async init() {
      client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
      await client.connect();
      db = client.db(process.env.MONGODB_DB || 'guestchat');
      await col('msgs').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }); // auto-remove after 24h
      await col('admin_logs').createIndex({ createdAt: -1 }); // index for fast log retrieval
    },
    async loadAll() {
      const [users, msgs, retired] = await Promise.all([
        col('users').find({}).toArray(),
        col('msgs').find({ expiresAt: { $gt: new Date() } }).toArray(),
        col('retired').find({}).toArray(),
      ]);
      return { users: users.map(strip), msgs: msgs.map(strip), retired: retired.map((d) => d._id) };
    },
    saveUser: guard((name, u) => col('users').updateOne({ _id: name }, { $set: { tokenHash: u.tokenHash, blocked: u.blocked } }, { upsert: true })),
    deleteUser: guard((name) => col('users').deleteOne({ _id: name })),
    saveRetired: guard((name) => col('retired').replaceOne({ _id: name }, { _id: name }, { upsert: true })),
    deleteRetired: guard((name) => col('retired').deleteOne({ _id: name })),
    saveMsg: guard((m) => col('msgs').replaceOne({ _id: m.id }, {
      _id: m.id, from: m.from, to: m.to, text: m.text, media: m.media || null, ts: m.ts, edited: m.edited, status: m.status, hidden: m.hidden,
      deletedFor: m.deletedFor ? [...m.deletedFor] : [],
      expiresAt: new Date(m.ts + TTL),
    }, { upsert: true })),
    deleteMsg: guard((id) => col('msgs').deleteOne({ _id: id })),

    // Admin audit logging directly in MongoDB
    saveAdminLog: guard((entry) => col('admin_logs').insertOne({
      ...entry,
      createdAt: new Date()
    })),
    async getAdminLogs(limit = 100) {
      try {
        const logs = await col('admin_logs').find({}).sort({ createdAt: -1 }).limit(limit).toArray();
        return logs.map(strip);
      } catch (e) {
        console.error('db log error:', e.message);
        return [];
      }
    }
  };
}

exports.createStore = (uri, ttl) => (uri ? mongoStore(uri, ttl) : memoryStore());
