const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const mongoose = require("mongoose");

process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || "rzp_test_key";
process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || "test_key_secret_12345";
process.env.RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || "test_webhook_secret_12345";

const redisClient = require("../src/config/redis");
const razorpay = require("../src/config/razorpay");

const Booking = require("../src/models/bookingSchema");
const Payment = require("../src/models/paymentSchema");
const Show = require("../src/models/admin/showModel");
const Seat = require("../src/models/admin/seatSchema");
const User = require("../src/models/users/userModel");
const Movie = require("../src/models/admin/movieModel");
const Theater = require("../src/models/admin/theaterModel");
const Screen = require("../src/models/admin/screenModel");

// Require service modules AFTER grabbing model references; we'll patch methods in place
// Note: bookingService captures `generateQRCode` & `sendEmail` by reference at require time,
// so we patch `require.cache` for qrGenerator and sendEmail BEFORE requiring services!
const qrGeneratorPath = require.resolve("../src/utils/qrGenerator");
const sendEmailPath = require.resolve("../src/utils/emailTemplates/sendEmail");

const mockHooks = {
  generateQRCode: async ({ bookingId }) => `https://cdn.test/qr/${bookingId}.png`,
  sendEmail: async () => ({ messageId: "msg_test_123" }),
};

require.cache[qrGeneratorPath] = {
  id: qrGeneratorPath,
  filename: qrGeneratorPath,
  loaded: true,
  exports: {
    generateQRCode: (...args) => mockHooks.generateQRCode(...args),
  },
};

require.cache[sendEmailPath] = {
  id: sendEmailPath,
  filename: sendEmailPath,
  loaded: true,
  exports: (...args) => mockHooks.sendEmail(...args),
};

const {
  lockSeats,
  verifySeatLocks,
  releaseSeatLocks,
  COMPARE_AND_DELETE_LUA,
} = require("../src/utils/redis/seatLock");
const {
  createBooking,
  retryPostBookingTasks,
} = require("../src/services/bookingService");
const {
  handleCapturedPayment,
  handleAuthorizedPayment,
} = require("../src/services/paymentService");
const {
  initiateRefundForPayment,
  handleRefundWebhook,
  reconcilePendingRefunds,
} = require("../src/services/refundService");
const bookingRoutes = require("../src/routers/users/bookingRoutes");
const paymentRouter = require("../src/routers/users/paymentRouter");
const {
  validateWebhookSignature,
  validatePaymentVerification,
} = require("razorpay/dist/utils/razorpay-utils");

// ============================================================================
// In-Memory Redis Mock with TTL + Lua Compare-And-Delete
// ============================================================================
class InMemoryRedis {
  constructor() {
    this.store = new Map();
    this.nowMs = 1_700_000_000_000;
  }

  advanceTime(seconds) {
    this.nowMs += seconds * 1000;
  }

  _getEntry(key) {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && this.nowMs >= entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry;
  }

  async get(key) {
    const entry = this._getEntry(key);
    return entry ? entry.value : null;
  }

  async set(key, value, opts = {}) {
    const existing = this._getEntry(key);
    if (opts.NX && existing) {
      return null;
    }
    const expiresAt =
      opts.EX != null ? this.nowMs + Number(opts.EX) * 1000 : null;
    this.store.set(key, { value: String(value), expiresAt });
    return "OK";
  }

  async del(...keys) {
    const flat = keys.flat();
    let count = 0;
    for (const k of flat) {
      if (this._getEntry(k)) {
        this.store.delete(k);
        count++;
      } else {
        this.store.delete(k);
      }
    }
    return count;
  }

  async eval(script, { keys = [], arguments: args = [] } = {}) {
    assert.equal(script.trim(), COMPARE_AND_DELETE_LUA.trim());
    const key = keys[0];
    const expected = String(args[0]);
    const entry = this._getEntry(key);
    if (entry && entry.value === expected) {
      this.store.delete(key);
      return 1;
    }
    return 0;
  }
}

// ============================================================================
// In-Memory MongoDB / Mongoose State & Transaction Simulator
// ============================================================================
function createInMemoryDb() {
  const state = {
    users: [],
    movies: [],
    theaters: [],
    screens: [],
    seats: [],
    shows: [],
    bookings: [],
    payments: [],
    forceBookingCreateError: null,
  };

  const clone = (val) => {
    if (val instanceof mongoose.Types.ObjectId) return val;
    if (val instanceof Date) return new Date(val.getTime());
    if (val instanceof Map) {
      const m = new Map();
      for (const [k, v] of val.entries()) m.set(k, clone(v));
      return m;
    }
    if (Array.isArray(val)) return val.map(clone);
    if (val && typeof val === "object") {
      const out = {};
      for (const [k, v] of Object.entries(val)) out[k] = clone(v);
      return out;
    }
    return val;
  };

  const eqId = (a, b) => String(a) === String(b);

  const matches = (doc, query = {}) => {
    for (const [k, cond] of Object.entries(query)) {
      if (k === "$or") {
        if (!cond.some((sub) => matches(doc, sub))) return false;
        continue;
      }
      if (k === "$and") {
        if (!cond.every((sub) => matches(doc, sub))) return false;
        continue;
      }

      // Support dotted path like priceMap.GOLD.availableSeats
      const parts = k.split(".");
      let val = doc;
      for (const p of parts) {
        if (val instanceof Map) val = val.get(p);
        else if (val && typeof val === "object") val = val[p];
        else {
          val = undefined;
          break;
        }
      }

      if (
        cond &&
        typeof cond === "object" &&
        !(cond instanceof mongoose.Types.ObjectId) &&
        !(cond instanceof Date)
      ) {
        if ("$in" in cond) {
          if (Array.isArray(val)) {
            if (!val.some((v) => cond.$in.some((c) => eqId(v, c)))) return false;
          } else {
            if (!cond.$in.some((c) => eqId(val, c))) return false;
          }
        }
        if ("$nin" in cond) {
          if (Array.isArray(val)) {
            if (val.some((v) => cond.$nin.some((c) => eqId(v, c)))) return false;
          } else if (cond.$nin.some((c) => eqId(val, c))) {
            return false;
          }
        }
        if ("$gte" in cond && !(Number(val) >= Number(cond.$gte))) return false;
        if ("$lte" in cond && !(val <= cond.$lte)) return false;
        if ("$lt" in cond && !(val < cond.$lt)) return false;
        if ("$ne" in cond && eqId(val, cond.$ne)) return false;
      } else if (cond === null) {
        if (val !== null && val !== undefined) return false;
      } else {
        if (val === undefined || !eqId(val, cond)) return false;
      }
    }
    return true;
  };

  const makeQuery = (resultPromiseOrFn) => {
    const q = {
      _session: null,
      session(s) {
        this._session = s;
        return this;
      },
      select() {
        return this;
      },
      populate() {
        return this;
      },
      sort() {
        return this;
      },
      limit(n) {
        this._limit = n;
        return this;
      },
      lean() {
        return this;
      },
      then(resolve, reject) {
        return Promise.resolve()
          .then(() =>
            typeof resultPromiseOrFn === "function"
              ? resultPromiseOrFn(this)
              : resultPromiseOrFn
          )
          .then(resolve, reject);
      },
    };
    return q;
  };

  return { state, clone, matches, makeQuery };
}

function installMocks(db) {
  const { state, clone, matches, makeQuery } = db;

  // Snapshot-based transaction session mock
  mongoose.startSession = async () => {
    let snapshot = null;
    let active = false;
    const session = {
      inTransaction: () => active,
      startTransaction() {
        snapshot = {
          shows: clone(state.shows),
          bookings: clone(state.bookings),
          payments: clone(state.payments),
        };
        active = true;
      },
      async commitTransaction() {
        snapshot = null;
        active = false;
      },
      async abortTransaction() {
        if (snapshot) {
          state.shows = snapshot.shows;
          state.bookings = snapshot.bookings;
          state.payments = snapshot.payments;
          snapshot = null;
        }
        active = false;
      },
      async withTransaction(fn) {
        session.startTransaction();
        try {
          const res = await fn();
          await session.commitTransaction();
          return res;
        } catch (err) {
          await session.abortTransaction();
          throw err;
        }
      },
      async endSession() {
        active = false;
      },
    };
    return session;
  };

  // Show mocks
  Show.findById = (id) =>
    makeQuery(() => {
      const found = state.shows.find((s) => String(s._id) === String(id));
      return found ? clone(found) : null;
    });

  Show.findOneAndUpdate = async (filter, update) => {
    const idx = state.shows.findIndex((s) => matches(s, filter));
    if (idx === -1) return null;
    const target = state.shows[idx];

    if (update.$addToSet?.bookedSeats?.$each) {
      for (const seat of update.$addToSet.bookedSeats.$each) {
        if (!target.bookedSeats.includes(seat)) {
          target.bookedSeats.push(seat);
        }
      }
    }
    if (update.$inc) {
      for (const [path, delta] of Object.entries(update.$inc)) {
        const [, category, field] = path.split(".");
        const info = target.priceMap.get(category);
        info[field] += delta;
      }
    }
    return clone(target);
  };

  // Seat mocks
  Seat.find = (filter) =>
    makeQuery(() =>
      state.seats.filter((s) => matches(s, filter)).map(clone)
    );

  // Booking mocks (enforces partial unique indexes on paymentId and { showId, seats })
  Booking.find = (filter) =>
    makeQuery((q) => {
      let res = state.bookings.filter((b) => matches(b, filter));
      if (q._limit) res = res.slice(0, q._limit);
      return res.map(clone);
    });

  Booking.findOne = (filter) =>
    makeQuery(() => {
      const found = state.bookings.find((b) => matches(b, filter));
      return found ? clone(found) : null;
    });

  Booking.create = async (docs) => {
    if (state.forceBookingCreateError) {
      const err = state.forceBookingCreateError;
      state.forceBookingCreateError = null;
      throw err;
    }

    const arr = Array.isArray(docs) ? docs : [docs];
    const created = [];

    for (const d of arr) {
      const doc = {
        _id: d._id || new mongoose.Types.ObjectId(),
        qrCode: null,
        qrStatus: "PENDING",
        qrAttempts: 0,
        qrLastError: null,
        emailStatus: "PENDING",
        emailAttempts: 0,
        emailLastError: null,
        emailSentAt: null,
        bookedAt: new Date(),
        createdAt: new Date(),
        ...clone(d),
      };

      // Enforce unique paymentId partial index
      if (typeof doc.paymentId === "string") {
        const dupPay = state.bookings.find(
          (b) => b.paymentId === doc.paymentId
        );
        if (dupPay) {
          const err = new Error("E11000 duplicate key error paymentId");
          err.code = 11000;
          err.keyPattern = { paymentId: 1 };
          throw err;
        }
      }

      // Enforce unique partial multikey index { showId: 1, seats: 1 } for CONFIRMED bookings
      if (doc.bookingStatus === "CONFIRMED") {
        const dupSeat = state.bookings.find(
          (b) =>
            b.bookingStatus === "CONFIRMED" &&
            String(b.showId) === String(doc.showId) &&
            b.seats.some((s) => doc.seats.includes(s))
        );
        if (dupSeat) {
          const err = new Error("E11000 duplicate key error showId_1_seats_1");
          err.code = 11000;
          err.keyPattern = { showId: 1, seats: 1 };
          throw err;
        }
      }

      state.bookings.push(doc);
      created.push(clone(doc));
    }
    return Array.isArray(docs) ? created : created[0];
  };

  Booking.updateOne = async (filter, update) => {
    const idx = state.bookings.findIndex((b) => matches(b, filter));
    if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
    const doc = state.bookings[idx];
    if (update.$set) Object.assign(doc, update.$set);
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) {
        doc[k] = (doc[k] || 0) + v;
      }
    }
    return { matchedCount: 1, modifiedCount: 1 };
  };

  // Payment mocks
  Payment.findById = (id) =>
    makeQuery(() => {
      const found = state.payments.find((p) => String(p._id) === String(id));
      return found ? clone(found) : null;
    });

  Payment.findOne = (filter) =>
    makeQuery(() => {
      const found = state.payments.find((p) => matches(p, filter));
      return found ? clone(found) : null;
    });

  Payment.find = (filter) =>
    makeQuery((q) => {
      let res = state.payments.filter((p) => matches(p, filter));
      if (q._limit) res = res.slice(0, q._limit);
      return res.map(clone);
    });

  Payment.create = async (d) => {
    const doc = {
      _id: d._id || new mongoose.Types.ObjectId(),
      razorpayPaymentId: null,
      lockToken: null,
      currency: "INR",
      status: "PENDING",
      authorizationStatus: "NONE",
      bookingId: null,
      refundId: null,
      refundAmount: null,
      refundStatus: "NONE",
      razorpayRefundStatus: null,
      refundReason: null,
      refundAttempts: 0,
      refundRetryable: false,
      refundLastError: null,
      refundNextRetryAt: null,
      refundInitiatedAt: null,
      refundCompletedAt: null,
      refundLockUntil: null,
      processingLockUntil: null,
      failureReason: null,
      processedWebhookEvents: [],
      createdAt: new Date(),
      updatedAt: new Date(),
      ...clone(d),
    };
    state.payments.push(doc);
    return clone(doc);
  };

  Payment.findOneAndUpdate = async (filter, update) => {
    const idx = state.payments.findIndex((p) => matches(p, filter));
    if (idx === -1) return null;
    const doc = state.payments[idx];
    if (update.$set) Object.assign(doc, clone(update.$set));
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) {
        doc[k] = (doc[k] || 0) + v;
      }
    }
    doc.updatedAt = new Date();
    return clone(doc);
  };

  Payment.findByIdAndUpdate = async (id, update) => {
    return Payment.findOneAndUpdate({ _id: id }, update);
  };

  Payment.updateOne = async (filter, update) => {
    const idx = state.payments.findIndex((p) => matches(p, filter));
    if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
    const doc = state.payments[idx];
    if (update.$set) Object.assign(doc, clone(update.$set));
    if (update.$addToSet) {
      for (const [k, val] of Object.entries(update.$addToSet)) {
        if (!Array.isArray(doc[k])) doc[k] = [];
        if (!doc[k].includes(val)) doc[k].push(val);
      }
    }
    doc.updatedAt = new Date();
    return { matchedCount: 1, modifiedCount: 1 };
  };

  // Lookup models
  User.findById = (id) =>
    makeQuery(() => state.users.find((u) => String(u._id) === String(id)) || null);
  Movie.findById = (id) =>
    makeQuery(() => state.movies.find((m) => String(m._id) === String(id)) || null);
  Theater.findById = (id) =>
    makeQuery(() => state.theaters.find((t) => String(t._id) === String(id)) || null);
  Screen.findById = (id) =>
    makeQuery(() => state.screens.find((s) => String(s._id) === String(id)) || null);
}

// Helper to invoke an Express router handler directly without opening a network port
async function invokeRouter(router, method, path, { body = {}, params = {}, headers = {}, user = null, rawBody = undefined } = {}) {
  const layer = router.stack.find(
    (l) =>
      l.route &&
      l.route.path === path &&
      l.route.methods[method.toLowerCase()]
  );
  assert.ok(layer, `Route ${method} ${path} must exist`);

  const handlers = layer.route.stack.map((s) => s.handle);
  // Skip auth middleware if user is injected directly for unit/integration route test
  const finalHandler = handlers[handlers.length - 1];

  const req = {
    body,
    params,
    headers,
    user,
    rawBody,
    get(h) {
      return headers[h] || headers[h.toLowerCase()];
    },
  };

  let statusCode = 200;
  let jsonBody = null;
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(data) {
      jsonBody = data;
      return this;
    },
  };

  await finalHandler(req, res);
  return { status: statusCode, body: jsonBody };
}

// ============================================================================
// Test Fixture Setup
// ============================================================================
function setupEnv() {
  process.env.RAZORPAY_KEY_ID = "rzp_test_key";
  process.env.RAZORPAY_KEY_SECRET = "test_key_secret_12345";
  process.env.RAZORPAY_WEBHOOK_SECRET = "test_webhook_secret_12345";

  const mockRedis = new InMemoryRedis();
  redisClient.get = mockRedis.get.bind(mockRedis);
  redisClient.set = mockRedis.set.bind(mockRedis);
  redisClient.del = mockRedis.del.bind(mockRedis);
  redisClient.eval = mockRedis.eval.bind(mockRedis);

  const db = createInMemoryDb();
  installMocks(db);

  const userA = { _id: new mongoose.Types.ObjectId(), name: "Alice", email: "alice@test.com", isActive: true };
  const userB = { _id: new mongoose.Types.ObjectId(), name: "Bob", email: "bob@test.com", isActive: true };
  const movie = { _id: new mongoose.Types.ObjectId(), title: "Interstellar" };
  const theater = { _id: new mongoose.Types.ObjectId(), name: "PVR IMAX" };
  const screen = { _id: new mongoose.Types.ObjectId(), name: "Audi 1" };

  const seatA1 = { _id: new mongoose.Types.ObjectId(), screenId: screen._id, seatLabel: "A1", category: "GOLD", isActive: true };
  const seatA2 = { _id: new mongoose.Types.ObjectId(), screenId: screen._id, seatLabel: "A2", category: "GOLD", isActive: true };
  const seatB1 = { _id: new mongoose.Types.ObjectId(), screenId: screen._id, seatLabel: "B1", category: "SILVER", isActive: true };

  const show = {
    _id: new mongoose.Types.ObjectId(),
    movieId: movie._id,
    theaterId: theater._id,
    screenId: screen._id,
    showTime: new Date(Date.now() + 2 * 60 * 60 * 1000),
    status: "SCHEDULED",
    bookedSeats: [],
    priceMap: new Map([
      ["GOLD", { price: 300, totalSeats: 10, availableSeats: 10 }],
      ["SILVER", { price: 200, totalSeats: 10, availableSeats: 10 }],
    ]),
  };

  db.state.users.push(userA, userB);
  db.state.movies.push(movie);
  db.state.theaters.push(theater);
  db.state.screens.push(screen);
  db.state.seats.push(seatA1, seatA2, seatB1);
  db.state.shows.push(show);

  // Default Razorpay mock behavior
  const rzpTracker = {
    ordersCreated: [],
    refundCalls: [],
    fetchPaymentMap: new Map(),
    refundsListMap: new Map(),
    refundBehavior: async (paymentId, params) => ({
      id: `rfnd_${crypto.randomBytes(4).toString("hex")}`,
      entity: "refund",
      amount: params.amount,
      currency: "INR",
      payment_id: paymentId,
      status: "pending",
    }),
  };

  razorpay.orders = {
    create: async (params) => {
      const order = {
        id: `order_${crypto.randomBytes(4).toString("hex")}`,
        amount: params.amount,
        currency: params.currency,
        receipt: params.receipt,
      };
      rzpTracker.ordersCreated.push(order);
      return order;
    },
  };

  razorpay.payments = {
    fetch: async (paymentId) => {
      if (rzpTracker.fetchPaymentMap.has(paymentId)) {
        return rzpTracker.fetchPaymentMap.get(paymentId);
      }
      throw new Error(`Unknown payment ${paymentId}`);
    },
    refund: async (paymentId, params) => {
      rzpTracker.refundCalls.push({ paymentId, params });
      return rzpTracker.refundBehavior(paymentId, params);
    },
    fetchMultipleRefund: async (paymentId) => ({
      items: rzpTracker.refundsListMap.get(paymentId) || [],
    }),
    fetchRefund: async (paymentId, refundId) => {
      const list = rzpTracker.refundsListMap.get(paymentId) || [];
      return list.find((r) => r.id === refundId) || null;
    },
  };

  razorpay.refunds = {
    fetch: async (refundId) => {
      for (const items of rzpTracker.refundsListMap.values()) {
        const found = items.find((r) => r.id === refundId);
        if (found) return found;
      }
      throw new Error(`Refund ${refundId} not found`);
    },
  };

  mockHooks.generateQRCode = async ({ bookingId }) =>
    `https://cdn.test/qr/${bookingId}.png`;
  mockHooks.sendEmail = async () => ({ messageId: "ok" });

  return {
    mockRedis,
    db,
    userA,
    userB,
    show,
    seatA1,
    seatA2,
    seatB1,
    rzpTracker,
  };
}

function signWebhook(payloadObj) {
  const raw = JSON.stringify(payloadObj);
  const sig = crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(raw)
    .digest("hex");
  return { raw, sig };
}

function signCheckout(orderId, paymentId) {
  return crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
}

// ============================================================================
// Tests for all 11 required scenarios + authorization/refund edge cases
// ============================================================================

test("1. Normal successful booking confirms seats, decrements availability, generates QR, sends email, and releases lock", async () => {
  const { db, userA, show, seatA1, seatB1, rzpTracker, mockRedis } = setupEnv();
  const emailsSent = [];
  mockHooks.sendEmail = async (payload) => {
    emailsSent.push(payload);
    return { messageId: "sent_1" };
  };

  // Lock seats via route
  const lockRes = await invokeRouter(bookingRoutes, "post", "/bookings/lock", {
    user: userA,
    body: {
      showId: show._id.toString(),
      seats: [
        { _id: seatA1._id.toString(), seatLabel: "A1" },
        { _id: seatB1._id.toString(), seatLabel: "B1" },
      ],
    },
  });
  assert.equal(lockRes.status, 200);
  assert.ok(lockRes.body.lockToken);

  // Create order
  const orderRes = await invokeRouter(paymentRouter, "post", "/payments/create-order", {
    user: userA,
    body: { showId: show._id.toString(), lockToken: lockRes.body.lockToken },
  });
  assert.equal(orderRes.status, 201);
  assert.equal(orderRes.body.data.amount, 50000); // 300 + 200 INR in paise

  const orderId = orderRes.body.data.orderId;
  const paymentId = "pay_normal_001";
  rzpTracker.fetchPaymentMap.set(paymentId, {
    id: paymentId,
    order_id: orderId,
    amount: 50000,
    status: "captured",
    method: "upi",
  });

  // Verify payment
  const verifyRes = await invokeRouter(paymentRouter, "post", "/payments/verify", {
    user: userA,
    body: {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signCheckout(orderId, paymentId),
    },
  });

  assert.equal(verifyRes.status, 200);
  assert.equal(verifyRes.body.success, true);
  assert.equal(verifyRes.body.data.booking.bookingStatus, "CONFIRMED");
  assert.deepEqual(verifyRes.body.data.booking.seats, ["A1", "B1"]);
  assert.equal(verifyRes.body.data.booking.qrStatus, "GENERATED");
  assert.equal(verifyRes.body.data.booking.emailStatus, "SENT");
  assert.equal(emailsSent.length, 1);

  // Show updated atomically
  const updatedShow = db.state.shows[0];
  assert.deepEqual(updatedShow.bookedSeats, ["A1", "B1"]);
  assert.equal(updatedShow.priceMap.get("GOLD").availableSeats, 9);
  assert.equal(updatedShow.priceMap.get("SILVER").availableSeats, 9);

  // Redis locks released
  assert.equal(await mockRedis.get(`seat_lock:${show._id}:A1`), null);
  assert.equal(await mockRedis.get(`seat_lock:${show._id}:B1`), null);
  assert.equal(rzpTracker.refundCalls.length, 0);
});

test("2. Redis lock expires before payment order creation -> rejects with 409 and creates no order", async () => {
  const { userA, show, seatA1, mockRedis, rzpTracker } = setupEnv();

  const lockRes = await invokeRouter(bookingRoutes, "post", "/bookings/lock", {
    user: userA,
    body: {
      showId: show._id.toString(),
      seats: [{ _id: seatA1._id.toString(), seatLabel: "A1" }],
    },
  });
  assert.equal(lockRes.status, 200);

  // Expire TTL (300s)
  mockRedis.advanceTime(301);

  const orderRes = await invokeRouter(paymentRouter, "post", "/payments/create-order", {
    user: userA,
    body: { showId: show._id.toString(), lockToken: lockRes.body.lockToken },
  });

  assert.equal(orderRes.status, 409);
  assert.equal(orderRes.body.success, false);
  assert.equal(rzpTracker.ordersCreated.length, 0);
});

test("3. Payment succeeds (captured) but Redis lock expires -> never confirms booking and initiates automatic refund", async () => {
  const { db, userA, show, seatA1, mockRedis, rzpTracker } = setupEnv();
  const refundEmails = [];
  mockHooks.sendEmail = async (mail) => {
    refundEmails.push(mail);
    return { messageId: "refund_mail" };
  };

  const lockRes = await invokeRouter(bookingRoutes, "post", "/bookings/lock", {
    user: userA,
    body: {
      showId: show._id.toString(),
      seats: [{ _id: seatA1._id.toString(), seatLabel: "A1" }],
    },
  });

  const orderRes = await invokeRouter(paymentRouter, "post", "/payments/create-order", {
    user: userA,
    body: { showId: show._id.toString(), lockToken: lockRes.body.lockToken },
  });

  // Lock expires while user is completing Razorpay payment!
  mockRedis.advanceTime(305);

  const orderId = orderRes.body.data.orderId;
  const paymentId = "pay_expired_lock_001";
  const webhookBody = {
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          id: paymentId,
          order_id: orderId,
          amount: 30000,
          status: "captured",
          method: "card",
        },
      },
    },
  };
  const { raw, sig } = signWebhook(webhookBody);

  const webhookRes = await invokeRouter(paymentRouter, "post", "/payments/webhook", {
    body: webhookBody,
    rawBody: raw,
    headers: {
      "X-Razorpay-Signature": sig,
      "X-Razorpay-Event-Id": "evt_expired_1",
    },
  });

  assert.equal(webhookRes.status, 200);
  assert.equal(webhookRes.body.bookingConfirmed, false);
  assert.equal(db.state.bookings.length, 0);
  assert.equal(db.state.shows[0].bookedSeats.length, 0);
  assert.equal(rzpTracker.refundCalls.length, 1);
  assert.equal(rzpTracker.refundCalls[0].paymentId, paymentId);
  assert.equal(rzpTracker.refundCalls[0].params.amount, 30000);

  const paymentDoc = db.state.payments[0];
  assert.ok(paymentDoc.refundId);
  assert.equal(paymentDoc.refundAmount, 300);
  assert.equal(paymentDoc.refundStatus, "PROCESSING"); // Razorpay "pending" -> "PROCESSING"
  assert.equal(paymentDoc.status, "REFUND_PENDING");
  assert.equal(refundEmails.length, 1);
});

test("4. Another user books the same seats after User A's lock expires -> User A is refunded, User B keeps booking", async () => {
  const { db, userA, userB, show, seatA1, mockRedis, rzpTracker } = setupEnv();

  // User A locks A1 and creates order
  const lockA = await lockSeats({ showId: show._id, seatLabels: ["A1"], userId: userA._id });
  const orderA = await invokeRouter(paymentRouter, "post", "/payments/create-order", {
    user: userA,
    body: { showId: show._id.toString(), lockToken: lockA.lockToken },
  });

  // Lock expires
  mockRedis.advanceTime(301);

  // User B locks A1, creates order, and captures payment
  const lockB = await lockSeats({ showId: show._id, seatLabels: ["A1"], userId: userB._id });
  assert.equal(lockB.success, true);

  const orderB = await invokeRouter(paymentRouter, "post", "/payments/create-order", {
    user: userB,
    body: { showId: show._id.toString(), lockToken: lockB.lockToken },
  });

  const resB = await handleCapturedPayment({
    razorpayOrderId: orderB.body.data.orderId,
    razorpayPaymentId: "pay_user_b",
    paymentMethod: "upi",
    amountPaise: 30000,
    verifiedPayment: { id: "pay_user_b", order_id: orderB.body.data.orderId, amount: 30000, status: "captured", method: "upi" },
  });
  assert.equal(resB.outcome, "CONFIRMED");

  // User A's payment capture arrives late
  const resA = await handleCapturedPayment({
    razorpayOrderId: orderA.body.data.orderId,
    razorpayPaymentId: "pay_user_a",
    paymentMethod: "upi",
    amountPaise: 30000,
    verifiedPayment: { id: "pay_user_a", order_id: orderA.body.data.orderId, amount: 30000, status: "captured", method: "upi" },
  });

  assert.equal(resA.outcome, "REFUND_INITIATED");
  assert.equal(db.state.bookings.length, 1);
  assert.equal(String(db.state.bookings[0].userId), String(userB._id));
  assert.equal(rzpTracker.refundCalls.length, 1);
  assert.equal(rzpTracker.refundCalls[0].paymentId, "pay_user_a");
});

test("5. Two users attempt to lock and book the same seats simultaneously -> only one succeeds", async () => {
  const { db, userA, userB, show, mockRedis, rzpTracker } = setupEnv();

  // Part A: Simultaneous Redis lock acquisition -> strictly one winner
  const [lockA, lockB] = await Promise.all([
    lockSeats({ showId: show._id, seatLabels: ["A1", "A2"], userId: userA._id }),
    lockSeats({ showId: show._id, seatLabels: ["A1", "A2"], userId: userB._id }),
  ]);

  assert.equal([lockA.success, lockB.success].filter(Boolean).length, 1);

  // Expire locks cleanly before Part B
  mockRedis.advanceTime(301);

  // Part B: Two concurrent booking confirmations racing against MongoDB Show document for seat A1
  const pay1 = await Payment.create({
    razorpayOrderId: "order_race_1",
    receipt: "rcpt_race_1",
    userId: userA._id,
    showId: show._id,
    seats: ["A1"],
    lockToken: "tok_1",
    amount: 300,
    razorpayPaymentId: "pay_race_1",
    status: "CAPTURED",
  });
  const pay2 = await Payment.create({
    razorpayOrderId: "order_race_2",
    receipt: "rcpt_race_2",
    userId: userB._id,
    showId: show._id,
    seats: ["A1"],
    lockToken: "tok_2",
    amount: 300,
    razorpayPaymentId: "pay_race_2",
    status: "CAPTURED",
  });

  // Simulate both passing Redis check (e.g., lock expired mid-flight) so both race directly into MongoDB Show.findOneAndUpdate
  const origGet = redisClient.get;
  redisClient.get = async (key) => {
    if (key === `booking_lock:${userA._id}:${show._id}:tok_1`) {
      return JSON.stringify({ userId: String(userA._id), showId: String(show._id), seatLabels: ["A1"], lockToken: "tok_1" });
    }
    if (key === `booking_lock:${userB._id}:${show._id}:tok_2`) {
      return JSON.stringify({ userId: String(userB._id), showId: String(show._id), seatLabels: ["A1"], lockToken: "tok_2" });
    }
    if (key === `seat_lock:${show._id}:A1`) {
      // Return whichever user/token is currently checking to force the race into MongoDB
      return `${userA._id}:tok_1`;
    }
    return origGet(key);
  };

  // Run first confirmation; then allow second to also reach MongoDB check
  const r1 = await handleCapturedPayment({
    razorpayOrderId: pay1.razorpayOrderId,
    razorpayPaymentId: pay1.razorpayPaymentId,
    amountPaise: 30000,
    verifiedPayment: { id: "pay_race_1", order_id: "order_race_1", amount: 30000, status: "captured", method: "upi" },
  });

  redisClient.get = async (key) => {
    if (key === `booking_lock:${userB._id}:${show._id}:tok_2`) {
      return JSON.stringify({ userId: String(userB._id), showId: String(show._id), seatLabels: ["A1"], lockToken: "tok_2" });
    }
    if (key === `seat_lock:${show._id}:A1`) {
      return `${userB._id}:tok_2`;
    }
    return origGet(key);
  };

  const r2 = await handleCapturedPayment({
    razorpayOrderId: pay2.razorpayOrderId,
    razorpayPaymentId: pay2.razorpayPaymentId,
    amountPaise: 30000,
    verifiedPayment: { id: "pay_race_2", order_id: "order_race_2", amount: 30000, status: "captured", method: "upi" },
  });

  assert.equal(r1.outcome, "CONFIRMED");
  assert.equal(r2.outcome, "REFUND_INITIATED");
  assert.equal(db.state.bookings.length, 1);
  assert.equal(rzpTracker.refundCalls.length, 1);
  assert.equal(rzpTracker.refundCalls[0].paymentId, "pay_race_2");
});

test("6. MongoDB transaction fails after payment -> rolls back show update, creates no booking, sends no ticket email, initiates refund", async () => {
  const { db, userA, show, seatA1, rzpTracker } = setupEnv();
  const ticketEmails = [];
  mockHooks.sendEmail = async (mail) => {
    if (mail.subject.includes("Booking Confirmed")) ticketEmails.push(mail);
    return { messageId: "ok" };
  };

  const lock = await lockSeats({ showId: show._id, seatLabels: ["A1"], userId: userA._id });
  const payment = await Payment.create({
    razorpayOrderId: "order_tx_fail",
    receipt: "rcpt_tx_fail",
    userId: userA._id,
    showId: show._id,
    seats: ["A1"],
    lockToken: lock.lockToken,
    amount: 300,
    status: "PENDING",
  });

  // Force failure inside Booking.create after Show.findOneAndUpdate has already executed in the tx
  db.state.forceBookingCreateError = new Error("Simulated Mongo write failure");

  const res = await handleCapturedPayment({
    razorpayOrderId: payment.razorpayOrderId,
    razorpayPaymentId: "pay_tx_fail",
    amountPaise: 30000,
    verifiedPayment: { id: "pay_tx_fail", order_id: "order_tx_fail", amount: 30000, status: "captured", method: "upi" },
  });

  assert.equal(res.outcome, "REFUND_INITIATED");
  assert.equal(db.state.bookings.length, 0);
  // Transaction rolled back Show availability & bookedSeats!
  assert.deepEqual(db.state.shows[0].bookedSeats, []);
  assert.equal(db.state.shows[0].priceMap.get("GOLD").availableSeats, 10);
  assert.equal(ticketEmails.length, 0);
  assert.equal(rzpTracker.refundCalls.length, 1);
});

test("7. Duplicate Razorpay webhook & simultaneous /verify + webhook -> returns existing booking and NEVER refunds", async () => {
  const { db, userA, show, rzpTracker } = setupEnv();
  const lock = await lockSeats({ showId: show._id, seatLabels: ["A1"], userId: userA._id });
  const payment = await Payment.create({
    razorpayOrderId: "order_dup_wh",
    receipt: "rcpt_dup_wh",
    userId: userA._id,
    showId: show._id,
    seats: ["A1"],
    lockToken: lock.lockToken,
    amount: 300,
    status: "PENDING",
  });

  const paymentId = "pay_dup_wh_001";
  const verifiedObj = {
    id: paymentId,
    order_id: payment.razorpayOrderId,
    amount: 30000,
    status: "captured",
    method: "upi",
  };
  rzpTracker.fetchPaymentMap.set(paymentId, verifiedObj);

  const webhookBody = {
    event: "payment.captured",
    payload: { payment: { entity: verifiedObj } },
  };
  const { raw, sig } = signWebhook(webhookBody);

  // Fire simultaneous /verify + duplicate webhook #1 + webhook #2
  const [verifyRes, wh1, wh2] = await Promise.all([
    invokeRouter(paymentRouter, "post", "/payments/verify", {
      user: userA,
      body: {
        razorpay_order_id: payment.razorpayOrderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signCheckout(payment.razorpayOrderId, paymentId),
      },
    }),
    invokeRouter(paymentRouter, "post", "/payments/webhook", {
      body: webhookBody,
      rawBody: raw,
      headers: { "X-Razorpay-Signature": sig, "X-Razorpay-Event-Id": "evt_1" },
    }),
    invokeRouter(paymentRouter, "post", "/payments/webhook", {
      body: webhookBody,
      rawBody: raw,
      headers: { "X-Razorpay-Signature": sig, "X-Razorpay-Event-Id": "evt_2" },
    }),
  ]);

  assert.equal(db.state.bookings.length, 1);
  assert.equal(rzpTracker.refundCalls.length, 0);
  assert.ok([200, 202].includes(verifyRes.status));
  assert.equal(wh1.status, 200);
  assert.equal(wh2.status, 200);

  // Replay duplicate webhook again after completion -> still returns existing booking and 0 refunds
  const wh3 = await invokeRouter(paymentRouter, "post", "/payments/webhook", {
    body: webhookBody,
    rawBody: raw,
    headers: { "X-Razorpay-Signature": sig, "X-Razorpay-Event-Id": "evt_3" },
  });
  assert.equal(wh3.status, 200);
  assert.equal(wh3.body.data.bookingId, db.state.bookings[0].bookingId);
  assert.equal(db.state.bookings.length, 1);
  assert.equal(rzpTracker.refundCalls.length, 0);
});

test("7b. Scenario A: Payment authorized but not captured when lock expired -> never confirms, never calls refund API", async () => {
  const { db, userA, show, mockRedis, rzpTracker } = setupEnv();
  const lock = await lockSeats({ showId: show._id, seatLabels: ["A1"], userId: userA._id });
  const payment = await Payment.create({
    razorpayOrderId: "order_auth_only",
    receipt: "rcpt_auth_only",
    userId: userA._id,
    showId: show._id,
    seats: ["A1"],
    lockToken: lock.lockToken,
    amount: 300,
    status: "PENDING",
  });

  mockRedis.advanceTime(301);

  const authRes = await handleAuthorizedPayment({
    razorpayOrderId: payment.razorpayOrderId,
    razorpayPaymentId: "pay_auth_only_1",
    paymentMethod: "card",
  });

  assert.equal(authRes.outcome, "AUTHORIZATION_RELEASED");
  assert.equal(db.state.bookings.length, 0);
  assert.equal(rzpTracker.refundCalls.length, 0);
  assert.equal(db.state.payments[0].status, "AUTH_VOIDED");
  assert.equal(
    db.state.payments[0].authorizationStatus,
    "VOID_NOT_SUPPORTED_AUTO_EXPIRE"
  );
});

test("8. Refund request fails temporarily -> retains retryable status and safely reconciles/recovers without duplicate refund", async () => {
  const { db, userA, show, mockRedis, rzpTracker } = setupEnv();
  const lock = await lockSeats({ showId: show._id, seatLabels: ["A1"], userId: userA._id });
  const payment = await Payment.create({
    razorpayOrderId: "order_refund_retry",
    receipt: "rcpt_refund_retry",
    userId: userA._id,
    showId: show._id,
    seats: ["A1"],
    lockToken: lock.lockToken,
    amount: 300,
    status: "PENDING",
  });

  mockRedis.advanceTime(301);

  // First attempt fails with transient 503
  rzpTracker.refundBehavior = async () => {
    const err = new Error("Razorpay Gateway Timeout");
    err.statusCode = 503;
    throw err;
  };

  const firstRes = await handleCapturedPayment({
    razorpayOrderId: payment.razorpayOrderId,
    razorpayPaymentId: "pay_refund_retry_1",
    amountPaise: 30000,
    verifiedPayment: { id: "pay_refund_retry_1", order_id: "order_refund_retry", amount: 30000, status: "captured", method: "upi" },
  });

  assert.equal(firstRes.outcome, "REFUND_INITIATED");
  assert.equal(db.state.payments[0].refundStatus, "FAILED");
  assert.equal(db.state.payments[0].status, "REFUND_FAILED");
  assert.equal(db.state.payments[0].refundRetryable, true);

  // Make refundNextRetryAt due now and simulate Razorpay recovery
  db.state.payments[0].refundNextRetryAt = new Date(Date.now() - 1000);
  rzpTracker.refundBehavior = async (payId, params) => ({
    id: "rfnd_recovered_001",
    amount: params.amount,
    payment_id: payId,
    status: "pending",
  });

  const reconciled = await reconcilePendingRefunds();
  assert.equal(reconciled.length, 1);
  assert.equal(db.state.payments[0].refundId, "rfnd_recovered_001");
  assert.equal(db.state.payments[0].refundStatus, "PROCESSING");

  // Reconcile via webhook refund.processed -> PROCESSED / REFUNDED
  await handleRefundWebhook({
    event: "refund.processed",
    refundEntity: {
      id: "rfnd_recovered_001",
      payment_id: "pay_refund_retry_1",
      amount: 30000,
      status: "processed",
    },
  });

  assert.equal(db.state.payments[0].refundStatus, "PROCESSED");
  assert.equal(db.state.payments[0].status, "REFUNDED");

  // Calling initiateRefundForPayment again must NOT create a second refund!
  const callsBefore = rzpTracker.refundCalls.length;
  const dupRefund = await initiateRefundForPayment({ payment: db.state.payments[0] });
  assert.equal(dupRefund.alreadyRefunded, true);
  assert.equal(rzpTracker.refundCalls.length, callsBefore);
});

test("9. QR generation fails after booking -> booking stays confirmed, never refunded, and QR retry succeeds", async () => {
  const { db, userA, show, rzpTracker } = setupEnv();
  const lock = await lockSeats({ showId: show._id, seatLabels: ["A1"], userId: userA._id });
  const payment = await Payment.create({
    razorpayOrderId: "order_qr_fail",
    receipt: "rcpt_qr_fail",
    userId: userA._id,
    showId: show._id,
    seats: ["A1"],
    lockToken: lock.lockToken,
    amount: 300,
    razorpayPaymentId: "pay_qr_fail",
    status: "CAPTURED",
  });

  mockHooks.generateQRCode = async () => {
    throw new Error("Cloudinary upload timeout");
  };

  const booking = await createBooking({
    payment,
    verifiedPayment: { id: "pay_qr_fail", order_id: "order_qr_fail", amount: 30000, status: "captured", method: "upi" },
  });

  assert.equal(booking.bookingStatus, "CONFIRMED");
  assert.equal(booking.qrStatus, "FAILED");
  assert.equal(booking.qrCode, null);
  assert.equal(booking.emailStatus, "SENT");
  assert.equal(rzpTracker.refundCalls.length, 0);
  assert.equal(db.state.bookings.length, 1);

  // Now Cloudinary recovers and user retries QR generation
  mockHooks.generateQRCode = async ({ bookingId }) => `https://cdn.test/qr/${bookingId}.png`;
  const retried = await retryPostBookingTasks(booking._id);

  assert.equal(retried.qrStatus, "GENERATED");
  assert.ok(retried.qrCode.includes(booking.bookingId));
  assert.equal(db.state.bookings.length, 1);
  assert.equal(rzpTracker.refundCalls.length, 0);
});

test("10. Email sending fails after booking -> booking stays confirmed, never refunded, and email retry succeeds without duplicating QR/booking", async () => {
  const { db, userA, show, rzpTracker } = setupEnv();
  const lock = await lockSeats({ showId: show._id, seatLabels: ["A1"], userId: userA._id });
  const payment = await Payment.create({
    razorpayOrderId: "order_email_fail",
    receipt: "rcpt_email_fail",
    userId: userA._id,
    showId: show._id,
    seats: ["A1"],
    lockToken: lock.lockToken,
    amount: 300,
    razorpayPaymentId: "pay_email_fail",
    status: "CAPTURED",
  });

  let qrCalls = 0;
  mockHooks.generateQRCode = async ({ bookingId }) => {
    qrCalls++;
    return `https://cdn.test/qr/${bookingId}.png`;
  };
  mockHooks.sendEmail = async () => {
    throw new Error("Brevo SMTP 503");
  };

  const booking = await createBooking({
    payment,
    verifiedPayment: { id: "pay_email_fail", order_id: "order_email_fail", amount: 30000, status: "captured", method: "upi" },
  });

  assert.equal(booking.bookingStatus, "CONFIRMED");
  assert.equal(booking.qrStatus, "GENERATED");
  assert.equal(booking.emailStatus, "FAILED");
  assert.equal(qrCalls, 1);
  assert.equal(rzpTracker.refundCalls.length, 0);

  // Email recovers and retry runs
  mockHooks.sendEmail = async () => ({ messageId: "recovered_email" });
  const retried = await retryPostBookingTasks(booking._id);

  assert.equal(retried.emailStatus, "SENT");
  assert.equal(qrCalls, 1); // QR was not regenerated unnecessarily
  assert.equal(db.state.bookings.length, 1);
  assert.equal(rzpTracker.refundCalls.length, 0);
});

test("11. Redis lock expires and another user acquires same key before cleanup -> compare-and-delete never releases another user's lock; partial lock rollback is safe", async () => {
  const { userA, userB, show, mockRedis } = setupEnv();

  // Part A: Lock expires, User B acquires A1, User A runs stale cleanup -> User B's lock stays intact
  const lockA = await lockSeats({ showId: show._id, seatLabels: ["A1"], userId: userA._id });
  assert.equal(lockA.success, true);

  mockRedis.advanceTime(301);

  const lockB = await lockSeats({ showId: show._id, seatLabels: ["A1"], userId: userB._id });
  assert.equal(lockB.success, true);

  const releaseA = await releaseSeatLocks({
    showId: show._id,
    seatLabels: ["A1"],
    userId: userA._id,
    lockToken: lockA.lockToken,
  });
  assert.equal(releaseA.released, 0);

  // User B still owns the lock
  const verifyB = await verifySeatLocks({
    showId: show._id,
    userId: userB._id,
    lockToken: lockB.lockToken,
  });
  assert.equal(verifyB.success, true);

  // Part B: Partial lock acquisition rollback (User B holds A1, User A tries [A2, A1])
  const partialFail = await lockSeats({
    showId: show._id,
    seatLabels: ["A2", "A1"],
    userId: userA._id,
  });
  assert.equal(partialFail.success, false);
  assert.equal(partialFail.seat, "A1");
  // A2 acquired partially must have been rolled back
  assert.equal(await mockRedis.get(`seat_lock:${show._id}:A2`), null);
  // A1 must STILL belong to User B
  assert.equal(
    await mockRedis.get(`seat_lock:${show._id}:A1`),
    `${userB._id}:${lockB.lockToken}`
  );
});
