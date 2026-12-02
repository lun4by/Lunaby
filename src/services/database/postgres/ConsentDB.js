const db = require('./client');

const CONSENT_VERSION = '1.0';

class ConsentDB {
  async hasConsented(userId) {
    const [row] = await db.query('SELECT consented FROM user_consents WHERE user_id = ? LIMIT 1', [userId]);
    return Boolean(row?.consented);
  }

  async setConsent(userId, consented) {
    await db.query(
      `INSERT INTO user_consents (user_id, consented, version) VALUES (?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET consented = EXCLUDED.consented, version = EXCLUDED.version`,
      [userId, consented, CONSENT_VERSION]
    );
  }
}

module.exports = new ConsentDB();
