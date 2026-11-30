const mongoose = require("mongoose");

const paymentSchema = new mongoose.Schema({
  razorpayOrderId: {
    type: String,
    required: true,
    unique: true,
  },

  razorpayPaymentId: {
    type: String,
    default: null,
  },

  receipt: {
    type: String,
    required: true,
    unique: true,
  },

  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
  },

  showId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Show",
    required: true,
  },

  seats: [{
    type: String,
    required: true,
  }],

  lockToken: {
    type: String,
    default: null,
  },

  amount: {
    type: Number,
    required: true,
  },

  currency: {
    type: String,
    default: "INR",
  },

  status: {
    type: String,
    enum: [
      "PENDING",
      "AUTHORIZED",
      "CAPTURED",
      "FAILED",
      "AUTH_VOIDED",
      "REFUND_PENDING",
      "REFUND_FAILED",
      "REFUNDED",
    ],
    default: "PENDING",
  },

  paymentMethod: {
    type: String,
    default: null,
  },

  capturedAt: {
    type: Date,
    default: null,
  },

  bookingId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Booking",
    default: null,
  },

  authorizationStatus: {
    type: String,
    enum: ["NONE", "AUTHORIZED", "VOID_NOT_SUPPORTED_AUTO_EXPIRE", "CAPTURED"],
    default: "NONE",
  },

  refundId: {
    type: String,
    default: null,
  },

  refundAmount: {
    type: Number,
    default: null,
  },

  refundStatus: {
    type: String,
    enum: ["NONE", "PENDING", "PROCESSING", "PROCESSED", "FAILED"],
    default: "NONE",
  },

  razorpayRefundStatus: {
    type: String,
    default: null,
  },

  refundReason: {
    type: String,
    default: null,
  },

  refundAttempts: {
    type: Number,
    default: 0,
  },

  refundRetryable: {
    type: Boolean,
    default: false,
  },

  refundLastError: {
    type: String,
    default: null,
  },

  refundNextRetryAt: {
    type: Date,
    default: null,
  },

  refundInitiatedAt: {
    type: Date,
    default: null,
  },

  refundCompletedAt: {
    type: Date,
    default: null,
  },

  refundLockUntil: {
    type: Date,
    default: null,
  },

  processingLockUntil: {
    type: Date,
    default: null,
  },

  failureReason: {
    type: String,
    default: null,
  },

  processedWebhookEvents: {
    type: [String],
    default: [],
  },
}, {
  timestamps: true,
});
paymentSchema.index({ userId: 1, createdAt: -1 });

paymentSchema.index({ showId: 1 });

paymentSchema.index(
  { razorpayPaymentId: 1 },
  {
    unique: true,
    partialFilterExpression: { razorpayPaymentId: { $type: "string" } },
  }
);

paymentSchema.index(
  { refundId: 1 },
  {
    unique: true,
    partialFilterExpression: { refundId: { $type: "string" } },
  }
);

paymentSchema.index({
  refundStatus: 1,
  refundRetryable: 1,
  refundNextRetryAt: 1,
});

module.exports = mongoose.model("Payment", paymentSchema);