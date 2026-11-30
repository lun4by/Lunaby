const { MongoClient } = require('mongodb');
const logger = require('../../../utils/core/logger');

class MongoDBClient {
  constructor() {
    this.client = null;
    this.db = null;
    this.connecting = null;
  }

  async connect() {
    if (this.db) return this.db;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      const uri = process.env.MONGODB_URI;
      if (!uri) throw new Error('MONGODB_URI không được đặt trong biến môi trường');

      this.client = this.client || new MongoClient(uri);
      await this.client.connect();
      this.db = this.client.db();
      logger.info('mongodb', 'Connected to MongoDB');
      return this.db;
    })();

    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  getDb() {
    if (!this.db) throw new Error('Chưa kết nối tới MongoDB. Hãy gọi connect() trước.');
    return this.db;
  }

  collection(name) {
    return this.getDb().collection(name);
  }

  async close() {
    if (this.client) await this.client.close();
    this.client = null;
    this.db = null;
    logger.info('mongodb', 'Closed MongoDB connection');
  }
}

module.exports = new MongoDBClient();
