const maria = require('./client');

const CONSENT_VERSION = '1.0';

class ConsentDB {
  async hasConsented(userId) {
    const [row] = await maria.query('SELECT consented FROM user_consents WHERE user_id = ? LIMIT 1', [userId]);
    return Boolean(row?.consented);
  }

  async setConsent(userId, consented) {
    await maria.query(
      `INSERT INTO user_consents (user_id, consented, version) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE consented = VALUES(consented), version = VALUES(version)`,
      [userId, consented, CONSENT_VERSION]
    );
  }
}

module.exports = new ConsentDB();
