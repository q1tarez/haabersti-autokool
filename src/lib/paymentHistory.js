const { getAsync, runAsync } = require("../db/database");
const { verifyMontonioNotification } = require("./montonio");

async function recordPaymentHistory({ registrationId, provider, status, amount = null, currency = "EUR", reference = null }) {
  if (!registrationId || !provider || !status) return false;

  const parsedAmount = amount == null || amount === "" ? null : Number(amount);
  const numericAmount = parsedAmount != null && Number.isFinite(parsedAmount) ? parsedAmount : null;
  const last = await getAsync(
    `SELECT status, amount FROM payment_history
     WHERE registration_id = ? AND provider = ? AND COALESCE(provider_reference, '') = COALESCE(?, '')
     ORDER BY id DESC LIMIT 1`,
    [registrationId, provider, reference]
  );
  if (
    last &&
    last.status === status &&
    (last.amount == null ? numericAmount == null : Number(last.amount) === numericAmount)
  ) {
    return false;
  }

  await runAsync(
    `INSERT INTO payment_history
      (registration_id, provider, status, amount, currency, provider_reference, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [registrationId, provider, status, numericAmount, currency, reference, new Date().toISOString()]
  );
  return true;
}

async function applyMontonioOrderToken(token) {
  const payload = verifyMontonioNotification(token);
  if (!payload) return { ok: false, reason: "invalid_token" };

  const reference = String(payload.merchantReference || "");
  const match = /^reg-(\d+)$/.exec(reference);
  if (!match) return { ok: false, reason: "invalid_reference" };

  const registrationId = match[1];
  const registration = await getAsync(
    "SELECT payment_status, payment_amount FROM course_registrations WHERE id = ?",
    [registrationId]
  );
  if (!registration) return { ok: false, reason: "registration_not_found" };

  const paymentStatus = String(payload.paymentStatus || payload.status || "").toUpperCase();
  const statusMap = {
    PENDING: "pending",
    PAID: "paid",
    COMPLETED: "paid",
    FINALIZED: "paid",
    ABANDONED: "failed",
    FAILED: "failed",
    CANCELED: "failed",
    CANCELLED: "failed",
    PARTIALLY_REFUNDED: "partially_refunded",
    REFUNDED: "refunded",
  };
  const historyStatus = statusMap[paymentStatus];
  if (!historyStatus) return { ok: true, registrationId, reference, status: paymentStatus, ignored: true };

  const paid = ["PAID", "COMPLETED", "FINALIZED"].includes(paymentStatus);
  const amount = Number(payload.grandTotal);
  const expectedAmount = registration.payment_amount == null ? null : Number(registration.payment_amount);
  const currency = String(payload.currency || "").toUpperCase();
  const amountMatches = Number.isFinite(amount) && (expectedAmount == null || Math.abs(amount - expectedAmount) < 0.001);
  const accessKeyMatches = String(payload.accessKey || "") === String(process.env.MONTONIO_ACCESS_KEY || "").trim();
  if (paid && (!amountMatches || currency !== "EUR" || !accessKeyMatches)) {
    return { ok: false, reason: "payment_mismatch" };
  }

  await recordPaymentHistory({
    registrationId,
    provider: "montonio",
    status: historyStatus,
    amount: Number.isFinite(amount) ? amount : expectedAmount,
    currency: currency || "EUR",
    reference,
  });

  if (paid && registration.payment_status !== "paid") {
    await runAsync("UPDATE course_registrations SET payment_status = ? WHERE id = ?", ["paid", registrationId]);
  } else if (paymentStatus === "REFUNDED" && registration.payment_status === "paid") {
    await runAsync("UPDATE course_registrations SET payment_status = ? WHERE id = ?", ["unpaid", registrationId]);
  }

  return { ok: true, registrationId, reference, status: historyStatus, paid };
}

module.exports = { recordPaymentHistory, applyMontonioOrderToken };
