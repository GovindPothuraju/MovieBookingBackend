const express = require("express");
const crypto = require("crypto");

const paymentRouter = express.Router();

const razorpay = require("../../config/razorpay");
const Payment = require("../../models/paymentSchema");
const { userAuth } = require("../../middleware/userAuth");
const {
  validateCreateOrderRequest,
  validateVerifyPaymentRequest,
} = require("../../utils/users/paymentValidation");
const { verifySeatLocks } = require("../../utils/redis/seatLock");
const {
  validateBookingDetails,
  validateBookedSeats,
} = require("../../utils/users/bookingValidation");
const {
  handleCapturedPayment,
  handleAuthorizedPayment,
  handleFailedPayment,
} = require("../../services/paymentService");
const {
  handleRefundWebhook,
  initiateRefundForPayment,
} = require("../../services/refundService");

const {
  validateWebhookSignature,
  validatePaymentVerification,
} = require("razorpay/dist/utils/razorpay-utils");

/**
 * POST /payments/create-order
 * User: create a Razorpay order for currently locked seats
 */
paymentRouter.post("/payments/create-order", userAuth, async (req, res) => {
  try {
    const { showId, lockToken } = req.body;

    const error = validateCreateOrderRequest(showId);
    if (error) {
      return res.status(400).json({
        success: false,
        message: error,
      });
    }

    // Verify Redis lock ownership for this user + booking attempt
    const lockValidation = await verifySeatLocks({
      showId,
      userId: req.user._id,
      lockToken,
    });

    if (!lockValidation.success) {
      return res.status(lockValidation.status).json({
        success: false,
        message: lockValidation.message,
      });
    }

    const { seatLabels, lockToken: resolvedLockToken } = lockValidation;

    // Validate show, seats, and server-side pricing
    const bookingValidation = await validateBookingDetails(showId, seatLabels);
    if (!bookingValidation.isValid) {
      return res.status(bookingValidation.status).json({
        success: false,
        message: bookingValidation.message,
      });
    }

    const { show, seatDocuments, totalAmount } = bookingValidation;

    // Revalidate against DB booked seats before creating payment order
    const bookedValidation = await validateBookedSeats(show._id, seatDocuments);
    if (!bookedValidation.isValid) {
      return res.status(bookedValidation.status).json({
        success: false,
        message: bookedValidation.message,
      });
    }

    // Reuse active PENDING payment order if user retries create-order for same lock attempt
    const existingPendingOrder = await Payment.findOne({
      userId: req.user._id,
      showId: show._id,
      lockToken: resolvedLockToken,
      status: "PENDING",
      amount: totalAmount,
    });

    if (existingPendingOrder) {
      return res.status(200).json({
        success: true,
        data: {
          orderId: existingPendingOrder.razorpayOrderId,
          amount: Math.round(existingPendingOrder.amount * 100),
          currency: existingPendingOrder.currency,
          key: process.env.RAZORPAY_KEY_ID,
          paymentId: existingPendingOrder._id,
          lockToken: resolvedLockToken,
          seats: existingPendingOrder.seats,
        },
      });
    }

    const receipt = crypto.randomUUID();
    const razorpayOrder = await razorpay.orders.create({
      amount: Math.round(totalAmount * 100),
      currency: "INR",
      receipt,
      notes: {
        userId: req.user._id.toString(),
        showId: show._id.toString(),
        lockToken: resolvedLockToken,
      },
    });

    const payment = await Payment.create({
      razorpayOrderId: razorpayOrder.id,
      receipt,
      userId: req.user._id,
      showId: show._id,
      seats: seatLabels,
      lockToken: resolvedLockToken,
      amount: totalAmount,
      currency: "INR",
      status: "PENDING",
    });

    return res.status(201).json({
      success: true,
      data: {
        orderId: razorpayOrder.id,
        amount: razorpayOrder.amount,
        currency: razorpayOrder.currency,
        key: process.env.RAZORPAY_KEY_ID,
        paymentId: payment._id,
        lockToken: resolvedLockToken,
        seats: seatLabels,
      },
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
});

/**
 * POST /payments/verify
 * User: verify Razorpay checkout payment and confirm booking (or initiate refund if seats unavailable)
 */
paymentRouter.post("/payments/verify", userAuth, async (req, res) => {
  try {
    const error = validateVerifyPaymentRequest(req.body);
    if (error) {
      return res.status(400).json({
        success: false,
        message: error,
      });
    }

    const razorpayOrderId =
      req.body.razorpay_order_id || req.body.razorpayOrderId;
    const razorpayPaymentId =
      req.body.razorpay_payment_id || req.body.razorpayPaymentId;
    const razorpaySignature =
      req.body.razorpay_signature || req.body.razorpaySignature;

    if (!process.env.RAZORPAY_KEY_SECRET) {
      return res.status(500).json({
        success: false,
        message: "Payment verification secret is not configured.",
      });
    }

    const isSignatureValid = validatePaymentVerification(
      {
        order_id: razorpayOrderId,
        payment_id: razorpayPaymentId,
      },
      razorpaySignature,
      process.env.RAZORPAY_KEY_SECRET
    );

    if (!isSignatureValid) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment signature.",
      });
    }

    const payment = await Payment.findOne({
      razorpayOrderId,
      userId: req.user._id,
    });

    if (!payment) {
      return res.status(404).json({
        success: false,
        message: "Payment order not found.",
      });
    }

    // Fetch authoritative payment state from Razorpay backend
    const rzpPayment = await razorpay.payments.fetch(razorpayPaymentId);

    if (!rzpPayment || rzpPayment.order_id !== razorpayOrderId) {
      return res.status(400).json({
        success: false,
        message: "Payment does not belong to this order.",
      });
    }

    if (Number(rzpPayment.amount) !== Math.round(Number(payment.amount) * 100)) {
      return res.status(400).json({
        success: false,
        message: "Payment amount mismatch.",
      });
    }

    if (rzpPayment.status === "captured") {
      const result = await handleCapturedPayment({
        razorpayOrderId,
        razorpayPaymentId: rzpPayment.id,
        paymentMethod: rzpPayment.method || null,
        amountPaise: rzpPayment.amount,
        verifiedPayment: rzpPayment,
      });

      if (result.outcome === "CONFIRMED") {
        return res.status(200).json({
          success: true,
          message: "Payment verified and booking confirmed.",
          data: {
            booking: result.booking,
            alreadyProcessed: Boolean(result.alreadyProcessed),
          },
        });
      }

      if (result.outcome === "REFUND_INITIATED") {
        const updatedPayment = result.payment;
        return res.status(409).json({
          success: false,
          bookingConfirmed: false,
          message:
            "Your seats could not be confirmed because your seat lock expired or the seats were booked by another user. A full refund has been initiated.",
          data: {
            reason: result.reason,
            paymentId: updatedPayment?.razorpayPaymentId || razorpayPaymentId,
            refundId: updatedPayment?.refundId || null,
            refundAmount: updatedPayment?.refundAmount || payment.amount,
            refundStatus: updatedPayment?.refundStatus || "PENDING",
          },
        });
      }

      return res.status(202).json({
        success: true,
        processing: true,
        message: result.message || "Payment verification is in progress.",
      });
    }

    if (rzpPayment.status === "authorized") {
      const authResult = await handleAuthorizedPayment({
        razorpayOrderId,
        razorpayPaymentId: rzpPayment.id,
        paymentMethod: rzpPayment.method || null,
      });

      if (authResult.outcome === "CONFIRMED") {
        return res.status(200).json({
          success: true,
          message: "Booking already confirmed.",
          data: {
            booking: authResult.booking,
            alreadyProcessed: true,
          },
        });
      }

      if (authResult.outcome === "AUTHORIZATION_RELEASED") {
        return res.status(409).json({
          success: false,
          bookingConfirmed: false,
          message: authResult.message,
          data: {
            authorizationStatus: authResult.payment?.authorizationStatus,
            paymentStatus: authResult.payment?.status,
          },
        });
      }

      return res.status(202).json({
        success: true,
        bookingConfirmed: false,
        message: authResult.message,
        data: {
          paymentStatus: authResult.payment?.status,
        },
      });
    }

    if (rzpPayment.status === "failed") {
      await handleFailedPayment({
        razorpayOrderId,
        razorpayPaymentId: rzpPayment.id,
        paymentMethod: rzpPayment.method || null,
        failureReason:
          rzpPayment.error_description || "Payment failed at Razorpay",
      });

      return res.status(400).json({
        success: false,
        message: "Payment failed.",
      });
    }

    return res.status(400).json({
      success: false,
      message: `Unsupported payment status: ${rzpPayment.status}`,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
});

/**
 * POST /payments/webhook
 * Razorpay Webhook (idempotent & signature-verified)
 */
paymentRouter.post("/payments/webhook", async (req, res) => {
  try {
    const webhookSignature = req.get("X-Razorpay-Signature");

    if (!webhookSignature) {
      return res.status(400).json({
        success: false,
        message: "Webhook signature missing.",
      });
    }

    if (!process.env.RAZORPAY_WEBHOOK_SECRET) {
      return res.status(500).json({
        success: false,
        message: "Webhook secret is not configured.",
      });
    }

    const payloadToVerify = req.rawBody ?? JSON.stringify(req.body);
    const isWebhookValid = validateWebhookSignature(
      payloadToVerify,
      webhookSignature,
      process.env.RAZORPAY_WEBHOOK_SECRET
    );

    if (!isWebhookValid) {
      return res.status(400).json({
        success: false,
        message: "Webhook signature is invalid.",
      });
    }

    const event = req.body?.event;
    const webhookEventId = req.get("X-Razorpay-Event-Id") || null;
    const paymentEntity = req.body?.payload?.payment?.entity || null;
    const refundEntity = req.body?.payload?.refund?.entity || null;

    if (event === "payment.captured" && paymentEntity) {
      const result = await handleCapturedPayment({
        razorpayOrderId: paymentEntity.order_id,
        razorpayPaymentId: paymentEntity.id,
        paymentMethod: paymentEntity.method || null,
        amountPaise: paymentEntity.amount,
        webhookEventId,
        verifiedPayment: paymentEntity,
      });

      if (result.outcome === "NOT_FOUND") {
        return res.status(200).json({
          success: true,
          message: "Payment not found in database.",
        });
      }

      if (result.outcome === "REFUND_INITIATED") {
        return res.status(200).json({
          success: true,
          bookingConfirmed: false,
          message:
            "Payment captured but seats were unavailable; refund initiated.",
          data: {
            refundId: result.payment?.refundId || null,
            refundStatus: result.payment?.refundStatus || "PENDING",
            refundAmount: result.payment?.refundAmount || null,
          },
        });
      }

      return res.status(200).json({
        success: true,
        message:
          result.outcome === "PROCESSING"
            ? "Payment is already being processed."
            : "Payment captured and booking confirmed.",
        data: result.booking ? { bookingId: result.booking.bookingId } : undefined,
      });
    }

    if (event === "payment.authorized" && paymentEntity) {
      const authResult = await handleAuthorizedPayment({
        razorpayOrderId: paymentEntity.order_id,
        razorpayPaymentId: paymentEntity.id,
        paymentMethod: paymentEntity.method || null,
        webhookEventId,
      });

      return res.status(200).json({
        success: true,
        message: authResult.message || "Authorization event processed.",
      });
    }

    if (event === "payment.failed" && paymentEntity) {
      await handleFailedPayment({
        razorpayOrderId: paymentEntity.order_id,
        razorpayPaymentId: paymentEntity.id,
        paymentMethod: paymentEntity.method || null,
        failureReason:
          paymentEntity.error_description || "Payment failed webhook",
        webhookEventId,
      });

      return res.status(200).json({
        success: true,
        message: "Payment marked as failed.",
      });
    }

    if (
      event === "refund.created" ||
      event === "refund.processed" ||
      event === "refund.failed"
    ) {
      await handleRefundWebhook({
        event,
        refundEntity,
        paymentEntity,
      });

      return res.status(200).json({
        success: true,
        message: `Webhook ${event} processed successfully.`,
      });
    }

    return res.status(200).json({
      success: true,
      message: "Webhook received successfully.",
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
});

/**
 * GET /payments/:orderId/status
 * User: inspect payment, booking confirmation, and refund tracking status
 */
paymentRouter.get("/payments/:orderId/status", userAuth, async (req, res) => {
  try {
    const payment = await Payment.findOne({
      razorpayOrderId: req.params.orderId,
      userId: req.user._id,
    })
      .populate("bookingId")
      .lean();

    if (!payment) {
      return res.status(404).json({
        success: false,
        message: "Payment not found.",
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        orderId: payment.razorpayOrderId,
        paymentId: payment.razorpayPaymentId,
        status: payment.status,
        authorizationStatus: payment.authorizationStatus,
        amount: payment.amount,
        seats: payment.seats,
        booking: payment.bookingId || null,
        refund: payment.refundStatus !== "NONE"
          ? {
              refundId: payment.refundId,
              refundAmount: payment.refundAmount,
              refundStatus: payment.refundStatus,
              razorpayRefundStatus: payment.razorpayRefundStatus,
              refundReason: payment.refundReason,
              refundLastError: payment.refundLastError,
            }
          : null,
        failureReason: payment.failureReason,
      },
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
});

/**
 * POST /payments/:orderId/reconcile-refund
 * User: safely retry or reconcile a pending/failed refund without risking duplicate refunds
 */
paymentRouter.post(
  "/payments/:orderId/reconcile-refund",
  userAuth,
  async (req, res) => {
    try {
      const payment = await Payment.findOne({
        razorpayOrderId: req.params.orderId,
        userId: req.user._id,
      });

      if (!payment) {
        return res.status(404).json({
          success: false,
          message: "Payment not found.",
        });
      }

      if (payment.bookingId) {
        return res.status(409).json({
          success: false,
          message: "Booking is already confirmed for this payment.",
        });
      }

      if (
        payment.refundStatus === "NONE" &&
        payment.status !== "CAPTURED" &&
        payment.status !== "REFUND_PENDING" &&
        payment.status !== "REFUND_FAILED"
      ) {
        return res.status(400).json({
          success: false,
          message: "Payment is not eligible for refund reconciliation.",
        });
      }

      const result = await initiateRefundForPayment({
        payment,
        reason: payment.refundReason || "Manual refund reconciliation",
        notifyUser: false,
      });

      return res.status(200).json({
        success: true,
        data: {
          refundId: result.payment?.refundId || null,
          refundStatus: result.payment?.refundStatus || null,
          refundAmount: result.payment?.refundAmount || null,
          paymentStatus: result.payment?.status || null,
          refundLastError: result.payment?.refundLastError || null,
        },
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        message: err.message,
      });
    }
  }
);

module.exports = paymentRouter;
