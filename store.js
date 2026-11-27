// Storage layer. Uses memory by default; uses MongoDB when MONGODB_URI is set.
// MongoDB holds exactly three things:
//   users   - the username, the HASH of its owner's secret (so nobody else can take it over) and its block list
//   retired - usernames that are gone for good; nobody can ever register them again
//   msgs    - chats, which MongoDB deletes by itself 24 hours after they were sent (TTL index)

function memoryStore() {
  return {
    kind: 'memory (data is lost on restart)',
    async init() {},
    async loadAll() { return { users: [], msgs: [], retired: [] }; },
    saveUser() {}, deleteUser() {}, saveMsg() {}, deleteMsg() {}, saveRetired() {},
  };
}

function mongoStore(uri, TTL) {
  const { MongoClient } = require('mongodb');
  let client, db;
  const col = (n) => db.collection(n);
  const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { console.error('db error:', e.message); } };
  const strip = (d) => { const { _id, ...rest } = d; return { id: _id, ...rest }; };
  return {
    kind: 'MongoDB',
    async init() {
      client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
      await client.connect();
      db = client.db(process.env.MONGODB_DB || 'guestchat');
      await col('msgs').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });   // MongoDB removes expired chats itself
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
    saveMsg: guard((m) => col('msgs').replaceOne({ _id: m.id }, {
      _id: m.id, from: m.from, to: m.to, text: m.text, ts: m.ts, edited: m.edited, status: m.status, hidden: m.hidden,
      expiresAt: new Date(m.ts + TTL),
    }, { upsert: true })),
    deleteMsg: guard((id) => col('msgs').deleteOne({ _id: id })),
  };
}

exports.createStore = (uri, ttl) => (uri ? mongoStore(uri, ttl) : memoryStore());
