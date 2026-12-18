// Storage layer. Uses memory by default; uses MongoDB when MONGODB_URI is set.
// MongoDB holds ONLY:
//   users      - username, token hash and block list (so claimed usernames never repeat)
//   retired    - usernames that are gone for good
//   admin_logs - server audit & admin logs
// Chats are stored ONLY in the user's browser (not in MongoDB).

function memoryStore() {
  const memLogs = [];
  return {
    kind: 'memory (data is lost on restart)',
    async init() {},
    async loadAll() { return { users: [], retired: [] }; },
    saveUser() {}, deleteUser() {}, saveRetired() {}, deleteRetired() {},
    saveAdminLog(e) {
      memLogs.unshift({ ...e, id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), createdAt: new Date() });
      if (memLogs.length > 200) memLogs.pop();
    },
    async getAdminLogs(limit = 100) { return memLogs.slice(0, limit); }
  };
}

function mongoStore(uri) {
  const { MongoClient } = require('mongodb');
  let client, db;
  const col = (n) => db.collection(n);
  const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { console.error('db error:', e.message); } };
  const strip = (d) => { if (!d) return null; const { _id, ...rest } = d; return { id: _id, ...rest }; };

  return {
    kind: 'MongoDB (usernames only)',
    async init() {
      client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
      await client.connect();
      db = client.db(process.env.MONGODB_DB || 'guestchat');
      await col('admin_logs').createIndex({ createdAt: -1 });
    },
    async loadAll() {
      const [users, retired] = await Promise.all([
        col('users').find({}).toArray(),
        col('retired').find({}).toArray(),
      ]);
      return { users: users.map(strip), retired: retired.map((d) => d._id) };
    },
    saveUser: guard((name, u) => col('users').updateOne({ _id: name }, { $set: { tokenHash: u.tokenHash, blocked: u.blocked, displayName: u.displayName || '' } }, { upsert: true })),
    deleteUser: guard((name) => col('users').deleteOne({ _id: name })),
    saveRetired: guard((name) => col('retired').replaceOne({ _id: name }, { _id: name }, { upsert: true })),
    deleteRetired: guard((name) => col('retired').deleteOne({ _id: name })),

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

exports.createStore = (uri) => (uri ? mongoStore(uri) : memoryStore());
