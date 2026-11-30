const mongoose = require("mongoose");

const validateCreateOrderRequest = (showId) => {
  if (!showId) {
    return "showId is required.";
  }
  if (!mongoose.Types.ObjectId.isValid(showId)) {
    return "Invalid showId.";
  }
  return null;
};

const validateVerifyPaymentRequest = (body = {}) => {
  const orderId = body.razorpay_order_id || body.razorpayOrderId;
  const paymentId = body.razorpay_payment_id || body.razorpayPaymentId;
  const signature = body.razorpay_signature || body.razorpaySignature;

  if (!orderId || typeof orderId !== "string") {
    return "razorpay_order_id is required.";
  }
  if (!paymentId || typeof paymentId !== "string") {
    return "razorpay_payment_id is required.";
  }
  if (!signature || typeof signature !== "string") {
    return "razorpay_signature is required.";
  }

  return null;
};

module.exports = {
  validateCreateOrderRequest,
  validateVerifyPaymentRequest,
};
