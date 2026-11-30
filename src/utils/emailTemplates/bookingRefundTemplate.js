const bookingRefundTemplate = ({
  userName,
  orderId,
  paymentId,
  refundId,
  refundStatus,
  amount,
  seats,
  reason,
  isAuthorizationVoided = false,
}) => {
  const title = isAuthorizationVoided
    ? "Booking Not Confirmed — Payment Authorization Released"
    : "Booking Failed — Refund Initiated";

  const statusLabel = isAuthorizationVoided
    ? "AUTHORIZATION NOT CAPTURED"
    : `REFUND ${refundStatus || "PENDING"}`;

  const explanation = isAuthorizationVoided
    ? "Your seats could not be confirmed because the seat lock expired or the seats became unavailable. Your payment was only authorized and was NOT captured, so no money will be deducted (any temporary hold will automatically expire)."
    : "Your payment was received, however your booking could not be confirmed because the seat lock expired or the seats were booked by another user. We have automatically initiated a full refund to your original payment method.";

  return {
    subject: `QuickBook — ${title}`,
    html: `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <title>${title}</title>
</head>
<body style="margin:0;padding:24px;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;color:#111827;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb;">
    <tr>
      <td style="background:#09090b;padding:24px;text-align:center;">
        <div style="font-size:24px;font-weight:bold;color:#ffffff;">QUICK<span style="color:#ed1c24;">BOOK</span></div>
      </td>
    </tr>
    <tr>
      <td style="padding:28px;">
        <h1 style="margin:0 0 12px;font-size:22px;color:#111827;">${title}</h1>
        <p style="margin:0 0 16px;font-size:14px;color:#4b5563;line-height:1.6;">
          Hi <strong>${userName || "Customer"}</strong>,<br/><br/>
          ${explanation}
        </p>
        <table width="100%" cellpadding="8" cellspacing="0" style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;font-size:13px;">
          <tr><td style="color:#6b7280;">Order ID</td><td style="font-weight:bold;">${orderId || "-"}</td></tr>
          <tr><td style="color:#6b7280;">Payment ID</td><td style="font-weight:bold;">${paymentId || "-"}</td></tr>
          ${refundId ? `<tr><td style="color:#6b7280;">Refund ID</td><td style="font-weight:bold;">${refundId}</td></tr>` : ""}
          <tr><td style="color:#6b7280;">Status</td><td style="font-weight:bold;">${statusLabel}</td></tr>
          <tr><td style="color:#6b7280;">Amount</td><td style="font-weight:bold;">₹${amount}</td></tr>
          ${Array.isArray(seats) && seats.length ? `<tr><td style="color:#6b7280;">Seats</td><td style="font-weight:bold;">${seats.join(", ")}</td></tr>` : ""}
          ${reason ? `<tr><td style="color:#6b7280;">Reason</td><td>${reason}</td></tr>` : ""}
        </table>
        <p style="margin:18px 0 0;font-size:12px;color:#6b7280;line-height:1.5;">
          Refunds typically reflect in 5–7 business days depending on your bank or payment provider.
        </p>
      </td>
    </tr>
  </table>
</body>
</html>
`,
    text: `QUICKBOOK - ${title}

Hi ${userName || "Customer"},

${explanation}

Order ID: ${orderId || "-"}
Payment ID: ${paymentId || "-"}
${refundId ? `Refund ID: ${refundId}\n` : ""}Status: ${statusLabel}
Amount: ₹${amount}
${Array.isArray(seats) && seats.length ? `Seats: ${seats.join(", ")}\n` : ""}${reason ? `Reason: ${reason}\n` : ""}
`,
  };
};

module.exports = bookingRefundTemplate;

