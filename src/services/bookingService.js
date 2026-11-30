const mongoose = require("mongoose");
const crypto = require("crypto");

const Booking = require("../models/bookingSchema");
const Payment = require("../models/paymentSchema");
const Show = require("../models/admin/showModel");
const User = require("../models/users/userModel");
const Movie = require("../models/admin/movieModel");
const Theater = require("../models/admin/theaterModel");
const Screen = require("../models/admin/screenModel");

const razorpay = require("../config/razorpay");
const { verifySeatLocks, releaseSeatLocks } = require("../utils/redis/seatLock");
const { validateBookingDetails } = require("../utils/users/bookingValidation");
const { generateQRCode } = require("../utils/qrGenerator");
const sendEmail = require("../utils/emailTemplates/sendEmail");
const bookingTemplate = require("../utils/emailTemplates/bookingTemplate");

class BookingConfirmationError extends Error {
  constructor(
    code,
    message,
    { httpStatus = 409, shouldRefund = false, shouldVoidAuth = false } = {}
  ) {
    super(message);
    this.name = "BookingConfirmationError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.shouldRefund = shouldRefund;
    this.shouldVoidAuth = shouldVoidAuth;
  }
}

/**
 * Trusted backend verification of Razorpay payment before confirming any booking.
 */
const verifyCapturedPaymentWithRazorpay = async ({ payment, verifiedPayment }) => {
  if (!payment || !payment.razorpayOrderId || !payment.razorpayPaymentId) {
    throw new BookingConfirmationError(
      "INVALID_PAYMENT",
      "Payment order ID and payment ID are required.",
      { httpStatus: 400, shouldRefund: false }
    );
  }

  let rzpPayment = verifiedPayment;
  if (!rzpPayment || !rzpPayment.status) {
    try {
      rzpPayment = await razorpay.payments.fetch(payment.razorpayPaymentId);
    } catch (err) {
      throw new BookingConfirmationError(
        "PAYMENT_VERIFICATION_FAILED",
        `Unable to verify payment with Razorpay: ${err.message}`,
        { httpStatus: 502, shouldRefund: false }
      );
    }
  }

  if (!rzpPayment || rzpPayment.id !== payment.razorpayPaymentId) {
    throw new BookingConfirmationError(
      "PAYMENT_ID_MISMATCH",
      "Razorpay payment ID mismatch.",
      { httpStatus: 400, shouldRefund: false }
    );
  }

  if (rzpPayment.order_id && rzpPayment.order_id !== payment.razorpayOrderId) {
    throw new BookingConfirmationError(
      "PAYMENT_ORDER_MISMATCH",
      "Razorpay order ID mismatch.",
      { httpStatus: 400, shouldRefund: false }
    );
  }

  const expectedAmountPaise = Math.round(Number(payment.amount) * 100);
  if (
    rzpPayment.amount != null &&
    Number(rzpPayment.amount) !== expectedAmountPaise
  ) {
    throw new BookingConfirmationError(
      "PAYMENT_AMOUNT_MISMATCH",
      "Paid amount does not match expected order amount.",
      {
        httpStatus: 400,
        shouldRefund: rzpPayment.status === "captured",
      }
    );
  }

  if (rzpPayment.status === "authorized") {
    throw new BookingConfirmationError(
      "PAYMENT_NOT_CAPTURED",
      "Payment is authorized but not yet captured.",
      { httpStatus: 409, shouldRefund: false, shouldVoidAuth: true }
    );
  }

  if (rzpPayment.status !== "captured") {
    throw new BookingConfirmationError(
      "PAYMENT_NOT_CAPTURED",
      `Payment is not captured (status: ${rzpPayment.status}).`,
      { httpStatus: 400, shouldRefund: false }
    );
  }

  return rzpPayment;
};

/**
 * Generates QR code (if missing) and sends confirmation email (if not yet sent)
 * strictly after the booking transaction has committed.
 * Failures never roll back the booking, duplicate it, or trigger a refund.
 */
const runPostBookingTasks = async (booking, { show = null } = {}) => {
  if (!booking) return booking;

  // 1. Generate & persist QR code if not yet generated
  if (!booking.qrCode || booking.qrStatus !== "GENERATED") {
    try {
      const qrCode = await generateQRCode({
        bookingId: booking.bookingId,
        userId: booking.userId.toString(),
        showId: booking.showId.toString(),
        movieId: booking.movieId.toString(),
        theaterId: booking.theaterId.toString(),
        screenId: booking.screenId.toString(),
        seats: booking.seats,
      });

      await Booking.updateOne(
        { _id: booking._id },
        {
          $set: {
            qrCode,
            qrStatus: "GENERATED",
            qrLastError: null,
          },
          $inc: { qrAttempts: 1 },
        }
      );

      booking.qrCode = qrCode;
      booking.qrStatus = "GENERATED";
      booking.qrLastError = null;
    } catch (err) {
      console.error("QR Generation Failed:", err.message);
      try {
        await Booking.updateOne(
          { _id: booking._id },
          {
            $set: {
              qrStatus: "FAILED",
              qrLastError: err.message,
            },
            $inc: { qrAttempts: 1 },
          }
        );
        booking.qrStatus = "FAILED";
        booking.qrLastError = err.message;
      } catch (persistErr) {
        console.error("Failed to persist QR failure state:", persistErr.message);
      }
    }
  }

  // 2. Send confirmation email if not yet sent
  if (booking.emailStatus !== "SENT") {
    try {
      const [user, movie, theater, screen, resolvedShow] = await Promise.all([
        User.findById(booking.userId),
        Movie.findById(booking.movieId),
        Theater.findById(booking.theaterId),
        Screen.findById(booking.screenId),
        show ? Promise.resolve(show) : Show.findById(booking.showId),
      ]);

      if (!user || !movie || !theater || !screen || !resolvedShow) {
        throw new Error("Missing booking metadata required for email");
      }

      const template = bookingTemplate({
        userName: user.name,
        bookingId: booking.bookingId,
        movieName: movie.title,
        theaterName: theater.name,
        screenName: screen.name,
        showTime: resolvedShow.showTime,
        seats: booking.seats,
        amount: booking.totalAmount,
        qrCode: booking.qrCode,
      });

      await sendEmail({
        to: user.email,
        subject: template.subject,
        html: template.html,
        text: template.text,
      });

      const sentAt = new Date();
      await Booking.updateOne(
        { _id: booking._id },
        {
          $set: {
            emailStatus: "SENT",
            emailSentAt: sentAt,
            emailLastError: null,
          },
          $inc: { emailAttempts: 1 },
        }
      );

      booking.emailStatus = "SENT";
      booking.emailSentAt = sentAt;
      booking.emailLastError = null;
    } catch (err) {
      console.error("Email Failed:", err.message);
      try {
        await Booking.updateOne(
          { _id: booking._id },
          {
            $set: {
              emailStatus: "FAILED",
              emailLastError: err.message,
            },
            $inc: { emailAttempts: 1 },
          }
        );
        booking.emailStatus = "FAILED";
        booking.emailLastError = err.message;
      } catch (persistErr) {
        console.error("Failed to persist email failure state:", persistErr.message);
      }
    }
  }

  return booking;
};

/**
 * Retry QR generation and/or email sending for an already-confirmed booking.
 */
const retryPostBookingTasks = async (bookingId) => {
  const query = mongoose.Types.ObjectId.isValid(bookingId)
    ? { _id: bookingId }
    : { bookingId };

  const booking = await Booking.findOne(query);
  if (!booking) {
    throw new BookingConfirmationError("BOOKING_NOT_FOUND", "Booking not found.", {
      httpStatus: 404,
    });
  }

  if (booking.bookingStatus !== "CONFIRMED") {
    throw new BookingConfirmationError(
      "BOOKING_NOT_CONFIRMED",
      "Only confirmed bookings can retry QR or email delivery.",
      { httpStatus: 400 }
    );
  }

  return runPostBookingTasks(booking);
};

/**
 * Batch reconciliation helper for confirmed bookings whose QR or email failed.
 */
const retryPendingPostBookingTasks = async ({ limit = 20 } = {}) => {
  const bookings = await Booking.find({
    bookingStatus: "CONFIRMED",
    $or: [
      { qrStatus: { $in: ["PENDING", "FAILED"] } },
      { emailStatus: { $in: ["PENDING", "FAILED"] } },
    ],
  })
    .sort({ createdAt: 1 })
    .limit(limit);

  const results = [];
  for (const booking of bookings) {
    const updated = await runPostBookingTasks(booking);
    results.push({
      bookingId: updated.bookingId,
      qrStatus: updated.qrStatus,
      emailStatus: updated.emailStatus,
    });
  }
  return results;
};

/**
 * Confirm a booking transactionally after verifying payment & Redis seat-lock ownership.
 */
const createBooking = async ({ payment, verifiedPayment = null, lockToken = null }) => {
  if (!payment) {
    throw new BookingConfirmationError(
      "INVALID_PAYMENT",
      "Payment document is required.",
      { httpStatus: 400 }
    );
  }

  const userId = payment.userId;
  const showId = payment.showId;

  // 1. Idempotency check: return existing confirmed booking for this payment
  const existingBooking = await Booking.findOne({
    $or: [
      ...(payment.bookingId ? [{ _id: payment.bookingId }] : []),
      ...(payment.razorpayPaymentId
        ? [{ paymentId: payment.razorpayPaymentId }]
        : []),
    ],
  });

  if (existingBooking) {
    return existingBooking;
  }

  // 2. Trusted backend payment verification
  const rzpPayment = await verifyCapturedPaymentWithRazorpay({
    payment,
    verifiedPayment,
  });

  // 3. Verify Redis seat-lock ownership for this booking attempt
  const effectiveLockToken = lockToken || payment.lockToken || null;
  const expectedSeats =
    Array.isArray(payment.seats) && payment.seats.length > 0
      ? payment.seats
      : undefined;

  const lockValidation = await verifySeatLocks({
    showId,
    userId,
    lockToken: effectiveLockToken,
    expectedSeats,
  });

  if (!lockValidation.success) {
    throw new BookingConfirmationError(
      lockValidation.code || "LOCK_EXPIRED",
      lockValidation.message,
      { httpStatus: lockValidation.status || 409, shouldRefund: true }
    );
  }

  const seatLabels = lockValidation.seatLabels;
  const resolvedLockToken = lockValidation.lockToken;

  // 4. Execute MongoDB transaction with conditional atomic show update
  const session = await mongoose.startSession();
  let booking = null;
  let show = null;
  let alreadyExisted = false;

  try {
    await session.withTransaction(async () => {
      // Re-check inside transaction for idempotency
      const existingInTx = await Booking.findOne({
        paymentId: payment.razorpayPaymentId,
      }).session(session);

      if (existingInTx) {
        booking = existingInTx;
        alreadyExisted = true;
        return;
      }

      const bookingValidation = await validateBookingDetails(
        showId,
        seatLabels,
        { session }
      );

      if (!bookingValidation.isValid) {
        throw new BookingConfirmationError(
          "INVALID_BOOKING_DETAILS",
          bookingValidation.message,
          {
            httpStatus: bookingValidation.status || 400,
            shouldRefund: true,
          }
        );
      }

      const {
        show: freshShow,
        seatDocuments,
        totalAmount,
      } = bookingValidation;

      if (Number(totalAmount) !== Number(payment.amount)) {
        throw new BookingConfirmationError(
          "AMOUNT_MISMATCH",
          "Payment amount does not match current seat total.",
          { httpStatus: 400, shouldRefund: true }
        );
      }

      show = freshShow;

      // Calculate category-wise seat counts
      const categoryCount = {};
      for (const seat of seatDocuments) {
        categoryCount[seat.category] =
          (categoryCount[seat.category] || 0) + 1;
      }

      // Build conditional atomic update on Show to prevent double booking
      const showFilter = {
        _id: freshShow._id,
        status: "SCHEDULED",
        bookedSeats: { $nin: seatLabels },
      };

      const showInc = {};
      for (const category of Object.keys(categoryCount)) {
        const priceInfo = freshShow.priceMap.get(category);
        if (!priceInfo) {
          throw new BookingConfirmationError(
            "PRICING_NOT_FOUND",
            `Pricing not found for category ${category}`,
            { httpStatus: 400, shouldRefund: true }
          );
        }

        if (priceInfo.availableSeats < categoryCount[category]) {
          throw new BookingConfirmationError(
            "SEATS_UNAVAILABLE",
            `Not enough available seats in ${category}`,
            { httpStatus: 409, shouldRefund: true }
          );
        }

        showFilter[`priceMap.${category}.availableSeats`] = {
          $gte: categoryCount[category],
        };
        showInc[`priceMap.${category}.availableSeats`] =
          -categoryCount[category];
      }

      const updatedShow = await Show.findOneAndUpdate(
        showFilter,
        {
          $addToSet: { bookedSeats: { $each: seatLabels } },
          $inc: showInc,
        },
        { session, new: true }
      );

      if (!updatedShow) {
        throw new BookingConfirmationError(
          "SEATS_UNAVAILABLE",
          "One or more seats are already booked.",
          { httpStatus: 409, shouldRefund: true }
        );
      }

      show = updatedShow;

      const bookingId = `BK-${crypto
        .randomUUID()
        .split("-")[0]
        .toUpperCase()}`;

      const [createdBooking] = await Booking.create(
        [
          {
            bookingId,
            userId,
            showId: updatedShow._id,
            movieId: updatedShow.movieId,
            theaterId: updatedShow.theaterId,
            screenId: updatedShow.screenId,
            seats: seatLabels,
            totalAmount,
            paymentStatus: "SUCCESS",
            bookingStatus: "CONFIRMED",
            paymentId: payment.razorpayPaymentId,
            paymentMethod: payment.paymentMethod || rzpPayment.method || null,
            qrStatus: "PENDING",
            emailStatus: "PENDING",
          },
        ],
        { session }
      );

      await Payment.updateOne(
        { _id: payment._id },
        {
          $set: {
            bookingId: createdBooking._id,
            status: "CAPTURED",
            authorizationStatus: "CAPTURED",
            paymentMethod: payment.paymentMethod || rzpPayment.method || null,
            capturedAt: payment.capturedAt || new Date(),
            failureReason: null,
          },
        },
        { session }
      );

      booking = createdBooking;
    });
  } catch (err) {
    // Release only our verified lock attempt if transaction aborted
    try {
      await releaseSeatLocks({
        showId,
        userId,
        seatLabels,
        lockToken: resolvedLockToken,
      });
    } catch (releaseErr) {
      console.error("Redis lock release after abort failed:", releaseErr.message);
    }

    // If duplicate paymentId index triggered due to a simultaneous request, return existing booking
    if (err && err.code === 11000) {
      if (err.keyPattern?.paymentId || err.message?.includes("paymentId")) {
        const dupBooking = await Booking.findOne({
          paymentId: payment.razorpayPaymentId,
        });
        if (dupBooking) {
          return dupBooking;
        }
      }

      throw new BookingConfirmationError(
        "SEATS_UNAVAILABLE",
        "One or more selected seats are already booked.",
        { httpStatus: 409, shouldRefund: true }
      );
    }

    if (err instanceof BookingConfirmationError) {
      throw err;
    }

    throw new BookingConfirmationError(
      "BOOKING_TX_FAILED",
      err.message || "Booking transaction failed.",
      { httpStatus: 500, shouldRefund: true }
    );
  } finally {
    await session.endSession();
  }

  // 5. Release only locks owned by this exact booking attempt (atomic Lua compare-and-delete)
  try {
    await releaseSeatLocks({
      showId,
      userId,
      seatLabels,
      lockToken: resolvedLockToken,
    });
  } catch (err) {
    console.error("Redis lock release failed:", err.message);
  }

  if (alreadyExisted) {
    return booking;
  }

  // 6. Post-commit QR generation and email sending (failures never abort or refund)
  await runPostBookingTasks(booking, { show });

  return booking;
};

module.exports = {
  createBooking,
  runPostBookingTasks,
  retryPostBookingTasks,
  retryPendingPostBookingTasks,
  verifyCapturedPaymentWithRazorpay,
  BookingConfirmationError,
};
