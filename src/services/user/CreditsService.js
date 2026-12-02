const EconomyDB = require('../database/postgres/EconomyDB');
const Validators = require('../../utils/text/validators');

function toInteger(value, label) {
  const number = Math.trunc(Number(value));
  if (!Number.isFinite(number)) throw new Error(`${label} không hợp lệ: ${value}`);
  return number;
}

class CreditsService {
  async getUserCredits(userId) {
    Validators.validateUserIdOrThrow(userId, 'getUserCredits');
    return { userId, credits: await EconomyDB.getCredits(userId) };
  }

  async addCredits(userId, amount) {
    Validators.validateUserIdOrThrow(userId, 'addCredits');
    await EconomyDB.addCredits(userId, toInteger(amount, 'Số credits'));
    return this.getUserCredits(userId);
  }

  async setCredits(userId, amount) {
    Validators.validateUserIdOrThrow(userId, 'setCredits');
    await EconomyDB.setCredits(userId, toInteger(amount, 'Số credits'));
    return this.getUserCredits(userId);
  }

  async transferCredits(fromUserId, toUserId, amount) {
    Validators.validateUserIdOrThrow(fromUserId, 'transferCredits');
    Validators.validateUserIdOrThrow(toUserId, 'transferCredits');
    if (fromUserId === toUserId) {
      throw new Error('Bạn không thể tự chuyển credits cho chính mình.');
    }
    return EconomyDB.transferCredits(fromUserId, toUserId, toInteger(amount, 'Số credits'));
  }

  async purchaseQuotaWithCredits(userId, usageType, quotaAmount, creditCost) {
    Validators.validateUserIdOrThrow(userId, 'purchaseQuotaWithCredits');
    return EconomyDB.purchaseQuota(userId, usageType, quotaAmount, creditCost);
  }
}

module.exports = new CreditsService();
