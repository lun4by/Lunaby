const maria = require('./client');
const logger = require('../../../utils/core/logger');
const { ROLE_LIMITS, ROLE_IMAGE_LIMITS, USER_ROLES } = require('../../../config/constants');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DAILY_RESET_HOUR = 5;
const DAILY_TIMEZONE_OFFSET_MS = 7 * HOUR_MS;
const DAILY_BASE_REWARD = 500;
const DAILY_STREAK_BONUS = 50;
const DAILY_STREAK_BONUS_CAP = 1000;

/** Daily window index; a new window starts at 05:00 UTC+7. */
function getDailyWindowId(timestamp) {
  return Math.floor((Number(timestamp) + DAILY_TIMEZONE_OFFSET_MS - DAILY_RESET_HOUR * HOUR_MS) / DAY_MS);
}

function getNextDailyResetAt(timestamp) {
  return (getDailyWindowId(timestamp) + 1) * DAY_MS - DAILY_TIMEZONE_OFFSET_MS + DAILY_RESET_HOUR * HOUR_MS;
}

function toPositiveInt(value, message) {
  const amount = Math.trunc(Number(value) || 0);
  if (amount <= 0) throw new Error(message);
  return amount;
}

/**
 * Create missing wallet rows before the transaction starts. Doing it inside
 * would take a shared lock first and then upgrade it in SELECT ... FOR UPDATE,
 * which deadlocks when two transactions touch the same wallet.
 */
async function ensureWallets(...userIds) {
  await maria.query(
    `INSERT IGNORE INTO user_economy (user_id) VALUES ${userIds.map(() => '(?)').join(', ')}`,
    userIds
  );
}

/** Lock the wallet row for the rest of the transaction. */
async function lockWallet(conn, userId) {
  const [row] = await conn.query('SELECT * FROM user_economy WHERE user_id = ? FOR UPDATE', [userId]);
  return row || {};
}

async function setWallet(conn, userId, wallet) {
  await conn.query('UPDATE user_economy SET wallet = ? WHERE user_id = ?', [wallet, userId]);
}

class EconomyDB {
  async getEconomy(userId) {
    try {
      const [row] = await maria.query('SELECT * FROM user_economy WHERE user_id = ? LIMIT 1', [userId]);
      return {
        wallet: Number(row?.wallet || 0),
        bank: Number(row?.bank || 0),
        shards: Number(row?.shards || 0),
        streakCurrent: Number(row?.streak_current || 0),
        streakAlltime: Number(row?.streak_alltime || 0),
        streakTimestamp: Number(row?.streak_timestamp || 0),
      };
    } catch (error) {
      logger.error('mariadb', `Error getting economy for ${userId}:`, error);
      return null;
    }
  }

  async getCredits(userId) {
    return (await this.getEconomy(userId))?.wallet ?? 0;
  }

  async setCredits(userId, amount) {
    const wallet = Math.max(0, Math.trunc(Number(amount) || 0));
    await maria.query(
      'INSERT INTO user_economy (user_id, wallet) VALUES (?, ?) ON DUPLICATE KEY UPDATE wallet = VALUES(wallet)',
      [userId, wallet]
    );
    return true;
  }

  /** Add (or subtract) credits; the wallet never goes below 0. */
  async addCredits(userId, amount) {
    const change = Math.trunc(Number(amount) || 0);
    await maria.query(
      `INSERT INTO user_economy (user_id, wallet) VALUES (?, GREATEST(0, ?))
       ON DUPLICATE KEY UPDATE wallet = GREATEST(0, wallet + ?)`,
      [userId, change, change]
    );
    return true;
  }

  async transferCredits(fromUserId, toUserId, amount) {
    const transferAmount = toPositiveInt(amount, 'Số credits chuyển phải lớn hơn 0');

    await ensureWallets(fromUserId, toUserId);
    return maria.transaction(async (conn) => {
      // Lock both rows in a fixed order so two opposite transfers cannot deadlock.
      const [firstId, secondId] = [fromUserId, toUserId].sort();
      const first = await lockWallet(conn, firstId);
      const second = await lockWallet(conn, secondId);
      const sender = firstId === fromUserId ? first : second;
      const receiver = firstId === fromUserId ? second : first;

      const senderBalance = Number(sender.wallet || 0);
      const receiverBalance = Number(receiver.wallet || 0);
      if (senderBalance < transferAmount) {
        throw new Error('Bạn không đủ credits để thực hiện giao dịch này.');
      }

      await setWallet(conn, fromUserId, senderBalance - transferAmount);
      await setWallet(conn, toUserId, receiverBalance + transferAmount);
      return { fromBalance: senderBalance - transferAmount, toBalance: receiverBalance + transferAmount };
    });
  }

  async claimDaily(userId) {
    await ensureWallets(userId);
    return maria.transaction(async (conn) => {
      const economy = await lockWallet(conn, userId);
      const now = Date.now();
      const lastClaimAt = Number(economy.streak_timestamp || 0);
      const nowWindowId = getDailyWindowId(now);
      const lastWindowId = lastClaimAt > 0 ? getDailyWindowId(lastClaimAt) : null;
      const nextClaimAt = getNextDailyResetAt(now);

      if (lastWindowId === nowWindowId) {
        return { claimed: false, remainingMs: Math.max(0, nextClaimAt - now), nextClaimAt };
      }

      const missedWindows = lastWindowId === null ? 0 : nowWindowId - lastWindowId;
      const streak = missedWindows > 1 ? 1 : Number(economy.streak_current || 0) + 1;
      const streakBonus = Math.min(DAILY_STREAK_BONUS_CAP, Math.max(0, streak - 1) * DAILY_STREAK_BONUS);
      const reward = DAILY_BASE_REWARD + streakBonus;
      const walletBefore = Number(economy.wallet || 0);

      await conn.query(
        `UPDATE user_economy
         SET wallet = wallet + ?, streak_current = ?, streak_alltime = GREATEST(streak_alltime, ?), streak_timestamp = ?
         WHERE user_id = ?`,
        [reward, streak, streak, now, userId]
      );

      return { claimed: true, reward, streak, streakBonus, walletBefore, walletAfter: walletBefore + reward, nextClaimAt };
    });
  }

  async playCoinflip(userId, amount, choice) {
    const bet = toPositiveInt(amount, 'Số tiền cược phải lớn hơn 0.');
    const normalizedChoice = String(choice || '').toLowerCase();
    if (!['heads', 'tails', 'h', 't'].includes(normalizedChoice)) {
      throw new Error('Lựa chọn phải là heads hoặc tails.');
    }

    const userChoice = normalizedChoice.startsWith('h') ? 'heads' : 'tails';
    const outcome = Math.random() < 0.5 ? 'heads' : 'tails';
    const win = userChoice === outcome;

    await ensureWallets(userId);
    return maria.transaction(async (conn) => {
      const walletBefore = Number((await lockWallet(conn, userId)).wallet || 0);
      if (walletBefore < bet) throw new Error('Bạn không đủ credits để đặt cược.');

      const delta = win ? bet : -bet;
      await setWallet(conn, userId, walletBefore + delta);
      return { win, outcome, userChoice, bet, delta, walletBefore, walletAfter: walletBefore + delta };
    });
  }

  /** Take the bet out of the wallet when a blackjack game starts. */
  async beginBlackjackBet(userId, amount) {
    const bet = toPositiveInt(amount, 'Số tiền cược phải lớn hơn 0.');

    await ensureWallets(userId);
    return maria.transaction(async (conn) => {
      const walletBefore = Number((await lockWallet(conn, userId)).wallet || 0);
      if (walletBefore < bet) throw new Error('Bạn không đủ credits để đặt cược.');

      await setWallet(conn, userId, walletBefore - bet);
      return { bet, walletBefore, walletAfter: walletBefore - bet };
    });
  }

  /** Pay out a finished blackjack game (0 on a loss). */
  async settleBlackjackBet(userId, amountToAdd = 0) {
    const payout = Math.max(0, Math.trunc(Number(amountToAdd) || 0));

    await ensureWallets(userId);
    return maria.transaction(async (conn) => {
      const walletBefore = Number((await lockWallet(conn, userId)).wallet || 0);
      await setWallet(conn, userId, walletBefore + payout);
      return { payout, walletBefore, walletAfter: walletBefore + payout };
    });
  }

  /** Spend credits on extra chat or image quota, atomically. */
  async purchaseQuota(userId, usageType, quotaAmount, creditCost) {
    const type = String(usageType || '').toLowerCase();
    if (!['chat', 'image'].includes(type)) throw new Error('Loại quota không hợp lệ');
    const quota = toPositiveInt(quotaAmount, 'Số quota hoặc credits không hợp lệ');
    const cost = toPositiveInt(creditCost, 'Số quota hoặc credits không hợp lệ');

    await ensureWallets(userId);
    return maria.transaction(async (conn) => {
      const credits = Number((await lockWallet(conn, userId)).wallet || 0);
      if (credits < cost) throw new Error('Bạn không đủ credits để mua thêm quota.');

      const now = Date.now();
      await conn.query(
        `INSERT IGNORE INTO user_quotas (user_id, current_usage, total_usage, limit_period,
           current_image_usage, total_image_usage, image_limit_period, period_start, created_at, updated_at)
         VALUES (?, 0, 0, ?, 0, 0, ?, ?, ?, ?)`,
        [userId, ROLE_LIMITS[USER_ROLES.USER], ROLE_IMAGE_LIMITS[USER_ROLES.USER], now, now, now]
      );
      await setWallet(conn, userId, credits - cost);

      const column = type === 'image' ? 'image_limit_period' : 'limit_period';
      await conn.query(
        `UPDATE user_quotas SET ${column} = ${column} + ?, updated_at = ? WHERE user_id = ? AND ${column} != -1`,
        [quota, now, userId]
      );
      return true;
    });
  }
}

module.exports = new EconomyDB();
module.exports.getDailyWindowId = getDailyWindowId;
module.exports.getNextDailyResetAt = getNextDailyResetAt;
