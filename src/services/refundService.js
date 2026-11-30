const razorpay = require("../config/razorpay");
const Payment = require("../models/paymentSchema");
const Booking = require("../models/bookingSchema");
const User = require("../models/users/userModel");
const sendEmail = require("../utils/emailTemplates/sendEmail");
const bookingRefundTemplate = require("../utils/emailTemplates/bookingRefundTemplate");

/**
 * Map Razorpay's refund status ("pending" | "processed" | "failed")
 * to our internal refund tracking enum.
 */
const mapRazorpayRefundStatus = (rzpStatus) => {
  switch (String(rzpStatus || "").toLowerCase()) {
    case "processed":
      return "PROCESSED";
    case "pending":
      return "PROCESSING";
    case "failed":
      return "FAILED";
    default:
      return "PENDING";
  }
};

const mapPaymentStatusFromRefundStatus = (refundStatus) => {
  switch (refundStatus) {
    case "PROCESSED":
      return "REFUNDED";
    case "FAILED":
      return "REFUND_FAILED";
    default:
      return "REFUND_PENDING";
  }
};

const isRetryableRazorpayError = (err) => {
  if (!err) return true;
  const code = err.code || err.statusCode;
  if (
    ["ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"].includes(
      code
    )
  ) {
    return true;
  }
  const statusCode = Number(err.statusCode || err.response?.status);
  if (!Number.isFinite(statusCode)) return true;
  return statusCode === 429 || statusCode >= 500;
};

const sendRefundNotificationEmail = async ({
  payment,
  reason,
  isAuthorizationVoided = false,
}) => {
  try {
    const user = await User.findById(payment.userId);
    if (!user || !user.email) return;

    const template = bookingRefundTemplate({
      userName: user.name,
      orderId: payment.razorpayOrderId,
      paymentId: payment.razorpayPaymentId,
      refundId: payment.refundId,
      refundStatus: payment.refundStatus,
      amount: payment.refundAmount || payment.amount,
      seats: payment.seats,
      reason,
      isAuthorizationVoided,
    });

    await sendEmail({
      to: user.email,
      subject: template.subject,
      html: template.html,
      text: template.text,
    });
  } catch (err) {
    console.error("Refund notification email failed:", err.message);
  }
};

const adoptExistingRazorpayRefund = async (payment) => {
  if (!payment.razorpayPaymentId || !razorpay.payments.fetchMultipleRefund) {
    return null;
  }

  try {
    const list = await razorpay.payments.fetchMultipleRefund(
      payment.razorpayPaymentId,
      { count: 10 }
    );
    const items = Array.isArray(list?.items) ? list.items : [];
    const existing = items.find(
      (item) =>
        item &&
        item.id &&
        String(item.status || "").toLowerCase() !== "failed"
    );

    if (!existing) return null;

    const normalizedStatus = mapRazorpayRefundStatus(existing.status);
    const nextStatus = mapPaymentStatusFromRefundStatus(normalizedStatus);

    return Payment.findByIdAndUpdate(
      payment._id,
      {
        $set: {
          refundId: existing.id,
          refundAmount:
            existing.amount != null ? existing.amount / 100 : payment.amount,
          refundStatus: normalizedStatus,
          razorpayRefundStatus: existing.status || null,
          status: nextStatus,
          refundRetryable: false,
          refundLastError: null,
          refundNextRetryAt: null,
          refundCompletedAt:
            normalizedStatus === "PROCESSED" ? new Date() : null,
          refundLockUntil: null,
        },
      },
      { new: true }
    );
  } catch (fetchErr) {
    console.error("Fetch multiple refunds failed:", fetchErr.message);
    return null;
  }
};

/**
 * Idempotently initiate a Razorpay refund for a captured payment whose booking failed.
 * Guarantees at most one active refund per payment and never refunds a confirmed booking.
 */
const initiateRefundForPayment = async ({
  payment,
  reason = "Seats became unavailable before booking confirmation",
  notifyUser = true,
}) => {
  const paymentId = payment?._id || payment;
  const freshPayment = await Payment.findById(paymentId);

  if (!freshPayment) {
    throw new Error("Payment record not found for refund.");
  }

  // 1. Never refund a payment that already has a confirmed booking
  const existingBooking = await Booking.findOne({
    $or: [
      ...(freshPayment.bookingId ? [{ _id: freshPayment.bookingId }] : []),
      ...(freshPayment.razorpayPaymentId
        ? [{ paymentId: freshPayment.razorpayPaymentId }]
        : []),
    ],
    bookingStatus: "CONFIRMED",
  });

  if (existingBooking) {
    return {
      refunded: false,
      refundInitiated: false,
      alreadyBooked: true,
      booking: existingBooking,
      payment: freshPayment,
    };
  }

  if (!freshPayment.razorpayPaymentId) {
    throw new Error("Cannot refund payment without razorpayPaymentId.");
  }

  // Never attempt Razorpay refund for uncaptured authorizations
  if (
    freshPayment.status === "AUTHORIZED" ||
    freshPayment.status === "AUTH_VOIDED"
  ) {
    return {
      refunded: false,
      refundInitiated: false,
      authorizationOnly: true,
      payment: freshPayment,
    };
  }

  // If refund already exists and is processing or processed, return idempotently
  if (
    freshPayment.refundId &&
    ["PROCESSING", "PROCESSED"].includes(freshPayment.refundStatus)
  ) {
    return {
      refunded: freshPayment.refundStatus === "PROCESSED",
      refundInitiated: true,
      alreadyRefunded: true,
      payment: freshPayment,
    };
  }

  // 2. Atomically claim refund execution
  const claimed = await Payment.findOneAndUpdate(
    {
      _id: freshPayment._id,
      bookingId: null,
      refundStatus: { $in: ["NONE", "PENDING", "FAILED"] },
      $or: [
        { refundLockUntil: null },
        { refundLockUntil: { $lt: new Date() } },
      ],
    },
    {
      $set: {
        refundStatus: "PENDING",
        status: "REFUND_PENDING",
        refundAmount: freshPayment.amount,
        refundReason: reason || freshPayment.refundReason,
        refundInitiatedAt: freshPayment.refundInitiatedAt || new Date(),
        refundLockUntil: new Date(Date.now() + 30_000),
        failureReason: reason || freshPayment.failureReason,
      },
      $inc: { refundAttempts: 1 },
    },
    { new: true }
  );

  if (!claimed) {
    const latest = await Payment.findById(freshPayment._id);
    return {
      refunded: latest?.refundStatus === "PROCESSED",
      refundInitiated: ["PENDING", "PROCESSING", "PROCESSED"].includes(
        latest?.refundStatus
      ),
      alreadyRefunded: Boolean(latest?.refundId),
      payment: latest,
    };
  }

  // 3. Reconcile before retrying if this isn't the first attempt
  if (claimed.refundId || claimed.refundAttempts > 1) {
    const adopted = await adoptExistingRazorpayRefund(claimed);
    if (adopted) {
      return {
        refunded: adopted.refundStatus === "PROCESSED",
        refundInitiated: true,
        reconciled: true,
        payment: adopted,
      };
    }
  }

  // 4. Call Razorpay Refund API
  try {
    const amountPaise = Math.round(Number(claimed.amount) * 100);
    const rzpRefund = await razorpay.payments.refund(
      claimed.razorpayPaymentId,
      {
        amount: amountPaise,
        speed: "normal",
        notes: {
          reason: claimed.refundReason || "Booking confirmation failed",
          orderId: claimed.razorpayOrderId,
          showId: String(claimed.showId),
          userId: String(claimed.userId),
        },
      }
    );

    const normalizedRefundStatus = mapRazorpayRefundStatus(rzpRefund?.status);
    const nextPaymentStatus = mapPaymentStatusFromRefundStatus(
      normalizedRefundStatus
    );

    const updatedPayment = await Payment.findByIdAndUpdate(
      claimed._id,
      {
        $set: {
          refundId: rzpRefund.id,
          refundAmount:
            rzpRefund.amount != null ? rzpRefund.amount / 100 : claimed.amount,
          refundStatus: normalizedRefundStatus,
          razorpayRefundStatus: rzpRefund.status || null,
          status: nextPaymentStatus,
          refundRetryable: normalizedRefundStatus === "FAILED",
          refundLastError: null,
          refundNextRetryAt: null,
          refundCompletedAt:
            normalizedRefundStatus === "PROCESSED" ? new Date() : null,
          refundLockUntil: null,
        },
      },
      { new: true }
    );

    if (notifyUser && claimed.refundAttempts === 1) {
      await sendRefundNotificationEmail({
        payment: updatedPayment,
        reason: claimed.refundReason,
      });
    }

    return {
      refunded: normalizedRefundStatus === "PROCESSED",
      refundInitiated: true,
      payment: updatedPayment,
    };
  } catch (err) {
    // Handle case where Razorpay already created/completed the refund
    const msg = String(err?.error?.description || err?.message || "");
    if (msg.toLowerCase().includes("already been fully refunded")) {
      const adopted = await adoptExistingRazorpayRefund(claimed);
      if (adopted) {
        return {
          refunded: adopted.refundStatus === "PROCESSED",
          refundInitiated: true,
          reconciled: true,
          payment: adopted,
        };
      }
    }

    const retryable = isRetryableRazorpayError(err);
    const backoffMs = Math.min(
      60 * 60 * 1000,
      30_000 * Math.pow(2, Math.max(0, claimed.refundAttempts - 1))
    );

    const updatedPayment = await Payment.findByIdAndUpdate(
      claimed._id,
      {
        $set: {
          refundStatus: "FAILED",
          status: "REFUND_FAILED",
          refundRetryable: retryable,
          refundLastError: msg || "Refund request failed",
          refundNextRetryAt: retryable ? new Date(Date.now() + backoffMs) : null,
          refundLockUntil: null,
        },
      },
      { new: true }
    );

    return {
      refunded: false,
      refundInitiated: false,
      retryScheduled: retryable,
      error: msg,
      payment: updatedPayment,
    };
  }
};

/**
 * Sync refund status from Razorpay refund.* webhook events.
 */
const handleRefundWebhook = async ({ event, refundEntity, paymentEntity }) => {
  const refundId = refundEntity?.id || null;
  const rzpPaymentId = refundEntity?.payment_id || paymentEntity?.id || null;

  if (!refundId && !rzpPaymentId) {
    return { handled: false, reason: "Missing refund and payment identifiers" };
  }

  const payment = await Payment.findOne({
    $or: [
      ...(refundId ? [{ refundId }] : []),
      ...(rzpPaymentId ? [{ razorpayPaymentId: rzpPaymentId }] : []),
    ],
  });

  if (!payment) {
    return { handled: false, reason: "Payment not found" };
  }

  // Never override an active confirmed booking unless explicitly cancelled
  if (payment.bookingId) {
    const booking = await Booking.findById(payment.bookingId);
    if (booking && booking.bookingStatus === "CONFIRMED") {
      return {
        handled: true,
        ignored: true,
        reason: "Confirmed booking exists; ignoring non-booking refund event.",
      };
    }
  }

  let rawStatus = refundEntity?.status;
  if (!rawStatus) {
    if (event === "refund.processed") rawStatus = "processed";
    else if (event === "refund.failed") rawStatus = "failed";
    else rawStatus = "pending";
  }

  const normalizedRefundStatus = mapRazorpayRefundStatus(rawStatus);
  // Don't regress a PROCESSED refund back to PROCESSING/PENDING on out-of-order webhooks
  if (
    payment.refundStatus === "PROCESSED" &&
    normalizedRefundStatus !== "PROCESSED"
  ) {
    return { handled: true, ignored: true, payment };
  }

  const nextPaymentStatus = mapPaymentStatusFromRefundStatus(
    normalizedRefundStatus
  );

  const updated = await Payment.findByIdAndUpdate(
    payment._id,
    {
      $set: {
        refundId: refundId || payment.refundId,
        refundAmount:
          refundEntity?.amount != null
            ? refundEntity.amount / 100
            : payment.refundAmount || payment.amount,
        refundStatus: normalizedRefundStatus,
        razorpayRefundStatus: rawStatus,
        status: nextPaymentStatus,
        refundRetryable: normalizedRefundStatus === "FAILED",
        refundLastError:
          normalizedRefundStatus === "FAILED"
            ? refundEntity?.failure_reason || "Razorpay refund failed"
            : null,
        refundCompletedAt:
          normalizedRefundStatus === "PROCESSED"
            ? payment.refundCompletedAt || new Date()
            : payment.refundCompletedAt,
        refundLockUntil: null,
      },
    },
    { new: true }
  );

  return { handled: true, payment: updated };
};

/**
 * Reconcile pending, processing, or transiently failed refunds safely.
 */
const reconcilePendingRefunds = async ({ limit = 20 } = {}) => {
  const now = new Date();
  const payments = await Payment.find({
    bookingId: null,
    razorpayPaymentId: { $ne: null },
    $or: [
      { refundStatus: { $in: ["PENDING", "PROCESSING"] } },
      {
        refundStatus: "FAILED",
        refundRetryable: true,
        $or: [
          { refundNextRetryAt: null },
          { refundNextRetryAt: { $lte: now } },
        ],
      },
    ],
  })
    .sort({ updatedAt: 1 })
    .limit(limit);

  const results = [];

  for (const payment of payments) {
    try {
      if (payment.refundId && payment.refundStatus !== "FAILED") {
        const fetched = razorpay.refunds?.fetch
          ? await razorpay.refunds.fetch(payment.refundId)
          : await razorpay.payments.fetchRefund(
              payment.razorpayPaymentId,
              payment.refundId
            );

        const normalizedStatus = mapRazorpayRefundStatus(fetched.status);
        const nextPaymentStatus =
          mapPaymentStatusFromRefundStatus(normalizedStatus);

        const updated = await Payment.findByIdAndUpdate(
          payment._id,
          {
            $set: {
              refundStatus: normalizedStatus,
              razorpayRefundStatus: fetched.status || null,
              status: nextPaymentStatus,
              refundRetryable: normalizedStatus === "FAILED",
              refundCompletedAt:
                normalizedStatus === "PROCESSED" ? new Date() : null,
            },
          },
          { new: true }
        );

        results.push({
          orderId: updated.razorpayOrderId,
          refundId: updated.refundId,
          refundStatus: updated.refundStatus,
        });
      } else {
        const res = await initiateRefundForPayment({
          payment,
          reason: payment.refundReason,
          notifyUser: false,
        });
        results.push({
          orderId: payment.razorpayOrderId,
          refundId: res.payment?.refundId || null,
          refundStatus: res.payment?.refundStatus || null,
        });
      }
    } catch (err) {
      results.push({
        orderId: payment.razorpayOrderId,
        error: err.message,
      });
    }
  }

  return results;
};

module.exports = {
  initiateRefundForPayment,
  handleRefundWebhook,
  reconcilePendingRefunds,
  sendRefundNotificationEmail,
  mapRazorpayRefundStatus,
};

