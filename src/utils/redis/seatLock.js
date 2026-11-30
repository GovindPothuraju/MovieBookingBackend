const crypto = require("crypto");
const redisClient = require("../../config/redis");

const LOCK_TTL = Number(process.env.SEAT_LOCK_TTL) || 300;

/**
 * Atomic compare-and-delete Lua script.
 * Deletes KEYS[1] only when its value strictly equals ARGV[1].
 */
const COMPARE_AND_DELETE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

const normalizeSeatLabels = (seatLabels = []) => [
  ...new Set(
    seatLabels
      .filter((seat) => typeof seat === "string" && seat.trim().length > 0)
      .map((seat) => seat.trim().toUpperCase())
  ),
];

const getSeatLockKey = (showId, seatLabel) =>
  `seat_lock:${String(showId)}:${String(seatLabel).trim().toUpperCase()}`;

const getBookingLockKey = (userId, showId, lockToken) =>
  `booking_lock:${String(userId)}:${String(showId)}:${String(lockToken)}`;

const getUserActiveLockKey = (userId, showId) =>
  `user_booking_lock:${String(userId)}:${String(showId)}`;

const buildLockValue = (userId, lockToken) =>
  `${String(userId)}:${String(lockToken)}`;

const compareAndDelete = async (key, expectedValue) => {
  if (!key || expectedValue == null) return 0;
  const result = await redisClient.eval(COMPARE_AND_DELETE_LUA, {
    keys: [key],
    arguments: [String(expectedValue)],
  });
  return Number(result) || 0;
};

const rollbackLocks = async (keys, expectedValue) => {
  for (const key of keys) {
    try {
      await compareAndDelete(key, expectedValue);
    } catch (rollbackErr) {
      console.error("Redis rollback error:", rollbackErr.message);
    }
  }
};

/**
 * Atomically lock seats for a specific booking attempt using SET NX EX
 * and a unique lockToken. Rolls back any partial locks via Lua compare-and-delete.
 */
const lockSeats = async ({ showId, seatLabels, userId, lockToken }) => {
  const normalizedSeats = normalizeSeatLabels(seatLabels);
  if (normalizedSeats.length === 0) {
    return {
      success: false,
      message: "No valid seats provided.",
    };
  }

  const token = lockToken || crypto.randomUUID();
  const lockValue = buildLockValue(userId, token);
  const bookingKey = getBookingLockKey(userId, showId, token);
  const userActiveKey = getUserActiveLockKey(userId, showId);
  const lockedKeys = [];

  try {
    for (const seatLabel of normalizedSeats) {
      const key = getSeatLockKey(showId, seatLabel);

      const result = await redisClient.set(key, lockValue, {
        NX: true,
        EX: LOCK_TTL,
      });

      if (!result) {
        await rollbackLocks(lockedKeys, lockValue);
        return {
          success: false,
          seat: seatLabel,
        };
      }

      lockedKeys.push(key);
    }

    await redisClient.set(
      bookingKey,
      JSON.stringify({
        userId: String(userId),
        showId: String(showId),
        seatLabels: normalizedSeats,
        lockToken: token,
      }),
      { EX: LOCK_TTL }
    );

    await redisClient.set(userActiveKey, token, { EX: LOCK_TTL });

    return {
      success: true,
      lockToken: token,
      seatLabels: normalizedSeats,
      expiresIn: LOCK_TTL,
    };
  } catch (err) {
    await rollbackLocks(lockedKeys, lockValue);
    try {
      await redisClient.del(bookingKey);
      await compareAndDelete(userActiveKey, token);
    } catch (cleanupErr) {
      console.error("Redis lock cleanup error:", cleanupErr.message);
    }
    throw err;
  }
};

/**
 * Verify that all seats are locked and owned by this exact user + lockToken attempt.
 */
const verifySeatLocks = async ({
  showId,
  userId,
  lockToken,
  expectedSeats,
}) => {
  const resolvedToken =
    lockToken || (await redisClient.get(getUserActiveLockKey(userId, showId)));

  if (!resolvedToken) {
    return {
      success: false,
      code: "LOCK_EXPIRED",
      status: 409,
      message: "Your seat lock has expired.",
    };
  }

  const bookingKey = getBookingLockKey(userId, showId, resolvedToken);
  const lockedSeatsRaw = await redisClient.get(bookingKey);

  if (!lockedSeatsRaw) {
    return {
      success: false,
      code: "LOCK_EXPIRED",
      status: 409,
      message: "Your seat lock has expired.",
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(lockedSeatsRaw);
  } catch (err) {
    return {
      success: false,
      code: "LOCK_INVALID",
      status: 409,
      message: "Invalid seat lock data.",
    };
  }

  if (
    !parsed ||
    parsed.userId !== String(userId) ||
    parsed.showId !== String(showId) ||
    parsed.lockToken !== String(resolvedToken) ||
    !Array.isArray(parsed.seatLabels) ||
    parsed.seatLabels.length === 0
  ) {
    return {
      success: false,
      code: "LOCK_OWNERSHIP_MISMATCH",
      status: 409,
      message: "Seat lock does not match this booking attempt.",
    };
  }

  const seatLabels = normalizeSeatLabels(parsed.seatLabels);

  if (Array.isArray(expectedSeats) && expectedSeats.length > 0) {
    const normalizedExpected = normalizeSeatLabels(expectedSeats);
    const sameCount = normalizedExpected.length === seatLabels.length;
    const lockedSet = new Set(seatLabels);
    const allMatch =
      sameCount && normalizedExpected.every((seat) => lockedSet.has(seat));

    if (!allMatch) {
      return {
        success: false,
        code: "LOCK_SEAT_MISMATCH",
        status: 409,
        message: "Locked seats do not match the requested booking seats.",
      };
    }
  }

  const expectedLockValue = buildLockValue(userId, resolvedToken);

  for (const seatLabel of seatLabels) {
    const seatKey = getSeatLockKey(showId, seatLabel);
    const currentValue = await redisClient.get(seatKey);

    if (!currentValue) {
      return {
        success: false,
        code: "LOCK_EXPIRED",
        status: 409,
        message: `Seat ${seatLabel} lock has expired.`,
      };
    }

    if (currentValue !== expectedLockValue) {
      return {
        success: false,
        code: "LOCK_OWNERSHIP_MISMATCH",
        status: 409,
        message: `Seat ${seatLabel} is locked by another user or booking attempt.`,
      };
    }
  }

  return {
    success: true,
    seatLabels,
    lockToken: resolvedToken,
  };
};

/**
 * Atomically release only locks owned by this userId + lockToken attempt.
 */
const releaseSeatLocks = async ({
  showId,
  seatLabels,
  userId,
  lockToken,
}) => {
  const resolvedToken =
    lockToken || (await redisClient.get(getUserActiveLockKey(userId, showId)));

  if (!resolvedToken) {
    return { released: 0 };
  }

  const bookingKey = getBookingLockKey(userId, showId, resolvedToken);
  const userActiveKey = getUserActiveLockKey(userId, showId);

  let seatsToRelease = normalizeSeatLabels(seatLabels || []);
  if (seatsToRelease.length === 0) {
    const raw = await redisClient.get(bookingKey);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.seatLabels)) {
          seatsToRelease = normalizeSeatLabels(parsed.seatLabels);
        }
      } catch (_) {
        // Ignore corrupt JSON on cleanup
      }
    }
  }

  const expectedLockValue = buildLockValue(userId, resolvedToken);
  let released = 0;

  for (const seatLabel of seatsToRelease) {
    const key = getSeatLockKey(showId, seatLabel);
    released += await compareAndDelete(key, expectedLockValue);
  }

  await redisClient.del(bookingKey);
  await compareAndDelete(userActiveKey, resolvedToken);

  return {
    released,
  };
};

module.exports = {
  lockSeats,
  verifySeatLocks,
  releaseSeatLocks,
  compareAndDelete,
  COMPARE_AND_DELETE_LUA,
  LOCK_TTL,
};
