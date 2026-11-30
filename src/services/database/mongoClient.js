const { MongoClient } = require("mongodb");
const logger = require("../../utils/core/logger.js");

class MongoDBClient {
  constructor() {
    this.uri = process.env.MONGODB_URI || null;
    this.client = null;
    this.db = null;
    this.connectPromise = null;
  }

  async connect() {
    if (this.db) {
      return this.db;
    }

    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = (async () => {
      try {
        this.uri = process.env.MONGODB_URI || this.uri;
        if (!this.uri) {
          throw new Error("MONGODB_URI không được đặt trong biến môi trường");
        }

        if (!this.client) {
          this.client = new MongoClient(this.uri);
        }

        await this.client.connect();
        this.db = this.client.db();
        logger.info("mongodb", "Connected to MongoDB");
        return this.db;
      } catch (error) {
        this.db = null;
        logger.error("system", "Error while connecting to MongoDB:", error);
        throw error;
      } finally {
        this.connectPromise = null;
      }
    })();

    return this.connectPromise;
  }

  async close() {
    try {
      if (this.client) {
        await this.client.close();
      }
      this.db = null;
      logger.info("system", "Closed MongoDB connection");
    } catch (error) {
      logger.error("system", "Error while closing MongoDB connection:", error);
    }
  }

  getDb() {
    if (!this.db) {
      throw new Error("Chưa kết nối tới MongoDB. Hãy gọi connect() trước.");
    }
    return this.db;
  }

  async getDbSafe() {
    if (!this.db) {
      try {
        await this.connect();
      } catch (error) {
        logger.error("system", "Failed to connect to MongoDB:", error);
        throw new Error(
          "Không thể kết nối đến MongoDB. Vui lòng kiểm tra kết nối và cấu hình."
        );
      }
    }
    return this.db;
  }
}

module.exports = new MongoDBClient();
