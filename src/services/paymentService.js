const Payment = require("../models/paymentSchema");
const Booking = require("../models/bookingSchema");
const {
  createBooking,
  BookingConfirmationError,
} = require("./bookingService");
const {
  initiateRefundForPayment,
  sendRefundNotificationEmail,
} = require("./refundService");
const {
  verifySeatLocks,
  releaseSeatLocks,
} = require("../utils/redis/seatLock");
const {
  validateBookingDetails,
  validateBookedSeats,
} = require("../utils/users/bookingValidation");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const markWebhookEventProcessed = async (paymentId, webhookEventId) => {
  if (!paymentId || !webhookEventId) return;
  try {
    await Payment.updateOne(
      { _id: paymentId },
      { $addToSet: { processedWebhookEvents: String(webhookEventId) } }
    );
  } catch (err) {
    console.error("Failed to record webhook event id:", err.message);
  }
};

/**
 * Handles a captured Razorpay payment from either webhook or /payments/verify.
 * Safe against concurrent verification calls, duplicate webhooks, and expired locks.
 */
const handleCapturedPayment = async ({
  razorpayOrderId,
  razorpayPaymentId,
  paymentMethod = null,
  amountPaise = null,
  webhookEventId = null,
  verifiedPayment = null,
}) => {
  const payment = await Payment.findOne({ razorpayOrderId });

  if (!payment) {
    return { outcome: "NOT_FOUND", message: "Payment not found in database." };
  }

  // 1. Check if a confirmed booking already exists (never refund an existing booking!)
  const existingBooking = await Booking.findOne({
    $or: [
      ...(payment.bookingId ? [{ _id: payment.bookingId }] : []),
      ...(razorpayPaymentId ? [{ paymentId: razorpayPaymentId }] : []),
      ...(payment.razorpayPaymentId
        ? [{ paymentId: payment.razorpayPaymentId }]
        : []),
    ],
  });

  if (existingBooking) {
    await markWebhookEventProcessed(payment._id, webhookEventId);
    return {
      outcome: "CONFIRMED",
      alreadyProcessed: true,
      booking: existingBooking,
      payment,
    };
  }

  // 2. Check if refund has already been initiated or processed
  if (
    payment.refundId ||
    ["PENDING", "PROCESSING", "PROCESSED"].includes(payment.refundStatus) ||
    ["REFUND_PENDING", "REFUNDED"].includes(payment.status)
  ) {
    await markWebhookEventProcessed(payment._id, webhookEventId);
    return {
      outcome: "REFUND_INITIATED",
      alreadyProcessed: true,
      payment,
      reason: payment.refundReason || payment.failureReason,
    };
  }

  // 3. Atomically claim this payment to serialize simultaneous /verify + webhook calls
  const lockUntil = new Date(Date.now() + 30_000);
  const claimed = await Payment.findOneAndUpdate(
    {
      _id: payment._id,
      bookingId: null,
      status: {
        $in: ["PENDING", "AUTHORIZED", "CAPTURED", "FAILED"],
      },
      $or: [
        { processingLockUntil: null },
        { processingLockUntil: { $lt: new Date() } },
      ],
    },
    {
      $set: {
        processingLockUntil: lockUntil,
        razorpayPaymentId: razorpayPaymentId || payment.razorpayPaymentId,
        paymentMethod: paymentMethod || payment.paymentMethod,
        capturedAt: payment.capturedAt || new Date(),
        status: "CAPTURED",
        authorizationStatus: "CAPTURED",
      },
    },
    { new: true }
  );

  // Another concurrent request is actively processing this payment
  if (!claimed) {
    for (let i = 0; i < 4; i++) {
      await sleep(120);
      const latestPayment = await Payment.findById(payment._id);
      if (latestPayment?.bookingId) {
        const booking = await Booking.findById(latestPayment.bookingId);
        if (booking) {
          return {
            outcome: "CONFIRMED",
            alreadyProcessed: true,
            booking,
            payment: latestPayment,
          };
        }
      }
      if (
        latestPayment &&
        (latestPayment.refundId ||
          ["PENDING", "PROCESSING", "PROCESSED", "FAILED"].includes(
            latestPayment.refundStatus
          ))
      ) {
        return {
          outcome: "REFUND_INITIATED",
          alreadyProcessed: true,
          payment: latestPayment,
          reason: latestPayment.refundReason || latestPayment.failureReason,
        };
      }
    }

    return {
      outcome: "PROCESSING",
      message: "Payment verification is currently in progress.",
      payment,
    };
  }

  try {
    if (
      amountPaise != null &&
      Number(amountPaise) !== Math.round(Number(claimed.amount) * 100)
    ) {
      throw new BookingConfirmationError(
        "PAYMENT_AMOUNT_MISMATCH",
        "Captured payment amount does not match order amount.",
        { httpStatus: 400, shouldRefund: true }
      );
    }

    const booking = await createBooking({
      payment: claimed,
      verifiedPayment,
      lockToken: claimed.lockToken,
    });

    await markWebhookEventProcessed(claimed._id, webhookEventId);

    const updatedPayment = await Payment.findById(claimed._id);

    return {
      outcome: "CONFIRMED",
      alreadyProcessed: false,
      booking,
      payment: updatedPayment,
    };
  } catch (err) {
    if (err instanceof BookingConfirmationError && err.shouldRefund) {
      const refundResult = await initiateRefundForPayment({
        payment: claimed,
        reason: err.message,
        notifyUser: true,
      });

      await markWebhookEventProcessed(claimed._id, webhookEventId);

      // If refundResult found an existing confirmed booking, return it instead
      if (refundResult.alreadyBooked && refundResult.booking) {
        return {
          outcome: "CONFIRMED",
          alreadyProcessed: true,
          booking: refundResult.booking,
          payment: refundResult.payment,
        };
      }

      return {
        outcome: "REFUND_INITIATED",
        alreadyProcessed: false,
        reason: err.message,
        code: err.code,
        refundResult,
        payment: refundResult.payment,
      };
    }

    if (err instanceof BookingConfirmationError && err.shouldVoidAuth) {
      return handleAuthorizedPayment({
        razorpayOrderId: claimed.razorpayOrderId,
        razorpayPaymentId: claimed.razorpayPaymentId,
        paymentMethod: claimed.paymentMethod,
        webhookEventId,
      });
    }

    throw err;
  } finally {
    await Payment.updateOne(
      { _id: claimed._id },
      { $set: { processingLockUntil: null } }
    ).catch((unlockErr) => {
      console.error("Failed to release payment processing lock:", unlockErr.message);
    });
  }
};

/**
 * Scenario A: Payment is authorized but not yet captured.
 * Never confirms an unavailable booking and never calls refund on an uncaptured authorization.
 */
const handleAuthorizedPayment = async ({
  razorpayOrderId,
  razorpayPaymentId,
  paymentMethod = null,
  webhookEventId = null,
}) => {
  const payment = await Payment.findOne({ razorpayOrderId });
  if (!payment) {
    return { outcome: "NOT_FOUND", message: "Payment not found in database." };
  }

  // If already booked or captured, ignore out-of-order authorization event
  if (payment.bookingId || payment.status === "CAPTURED" || payment.status === "REFUNDED") {
    const existingBooking = payment.bookingId
      ? await Booking.findById(payment.bookingId)
      : null;
    await markWebhookEventProcessed(payment._id, webhookEventId);
    return {
      outcome: existingBooking ? "CONFIRMED" : "ALREADY_CAPTURED",
      alreadyProcessed: true,
      booking: existingBooking,
      payment,
    };
  }

  const lockValidation = await verifySeatLocks({
    showId: payment.showId,
    userId: payment.userId,
    lockToken: payment.lockToken,
    expectedSeats: payment.seats,
  });

  let seatsAvailableInDb = false;
  let unavailabilityReason = lockValidation.message;

  if (lockValidation.success) {
    const bookingDetails = await validateBookingDetails(
      payment.showId,
      lockValidation.seatLabels
    );

    if (!bookingDetails.isValid) {
      unavailabilityReason = bookingDetails.message;
    } else {
      const bookedCheck = await validateBookedSeats(
        bookingDetails.show._id,
        bookingDetails.seatDocuments
      );
      if (!bookedCheck.isValid) {
        unavailabilityReason = bookedCheck.message;
      } else {
        seatsAvailableInDb = true;
      }
    }
  }

  if (!lockValidation.success || !seatsAvailableInDb) {
    // Razorpay does not provide a standalone void API for uncaptured authorizations;
    // skipping capture ensures the authorization expires/auto-voids without charging the user.
    const updated = await Payment.findOneAndUpdate(
      {
        _id: payment._id,
        bookingId: null,
        status: { $in: ["PENDING", "AUTHORIZED"] },
      },
      {
        $set: {
          status: "AUTH_VOIDED",
          authorizationStatus: "VOID_NOT_SUPPORTED_AUTO_EXPIRE",
          razorpayPaymentId: razorpayPaymentId || payment.razorpayPaymentId,
          paymentMethod: paymentMethod || payment.paymentMethod,
          failureReason:
            unavailabilityReason ||
            "Seats unavailable; authorization was not captured and will auto-void.",
        },
      },
      { new: true }
    );

    await releaseSeatLocks({
      showId: payment.showId,
      userId: payment.userId,
      seatLabels: payment.seats,
      lockToken: payment.lockToken,
    }).catch(() => {});

    await markWebhookEventProcessed(payment._id, webhookEventId);

    if (updated) {
      await sendRefundNotificationEmail({
        payment: updated,
        reason: updated.failureReason,
        isAuthorizationVoided: true,
      });
    }

    return {
      outcome: "AUTHORIZATION_RELEASED",
      reason: unavailabilityReason,
      payment: updated || payment,
      message:
        "Booking cannot be confirmed because seats are no longer held. Payment was only authorized (not captured) and will automatically void.",
    };
  }

  const updated = await Payment.findOneAndUpdate(
    {
      _id: payment._id,
      bookingId: null,
      status: { $in: ["PENDING", "AUTHORIZED"] },
    },
    {
      $set: {
        status: "AUTHORIZED",
        authorizationStatus: "AUTHORIZED",
        razorpayPaymentId: razorpayPaymentId || payment.razorpayPaymentId,
        paymentMethod: paymentMethod || payment.paymentMethod,
      },
    },
    { new: true }
  );

  await markWebhookEventProcessed(payment._id, webhookEventId);

  return {
    outcome: "AUTHORIZED_PENDING_CAPTURE",
    payment: updated || payment,
    message: "Payment authorized and awaiting capture.",
  };
};

/**
 * Handles payment.failed events safely without clobbering captured/confirmed payments.
 */
const handleFailedPayment = async ({
  razorpayOrderId,
  razorpayPaymentId,
  paymentMethod = null,
  failureReason = "Payment failed",
  webhookEventId = null,
}) => {
  const payment = await Payment.findOne({ razorpayOrderId });
  if (!payment) {
    return { outcome: "NOT_FOUND" };
  }

  if (
    payment.bookingId ||
    ["CAPTURED", "REFUND_PENDING", "REFUNDED"].includes(payment.status)
  ) {
    await markWebhookEventProcessed(payment._id, webhookEventId);
    return { outcome: "IGNORED", payment };
  }

  const updated = await Payment.findOneAndUpdate(
    {
      _id: payment._id,
      bookingId: null,
      status: { $in: ["PENDING", "AUTHORIZED"] },
    },
    {
      $set: {
        status: "FAILED",
        razorpayPaymentId: razorpayPaymentId || payment.razorpayPaymentId,
        paymentMethod: paymentMethod || payment.paymentMethod,
        failureReason,
      },
    },
    { new: true }
  );

  await releaseSeatLocks({
    showId: payment.showId,
    userId: payment.userId,
    seatLabels: payment.seats,
    lockToken: payment.lockToken,
  }).catch(() => {});

  await markWebhookEventProcessed(payment._id, webhookEventId);

  return { outcome: "FAILED", payment: updated || payment };
};

module.exports = {
  handleCapturedPayment,
  handleAuthorizedPayment,
  handleFailedPayment,
};

