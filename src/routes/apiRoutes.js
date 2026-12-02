const express = require("express");
const { getStaleReminders, formatRemindersTelegram } = require("../lib/reminders");
const { applyMontonioOrderToken } = require("../lib/paymentHistory");
const { verifyMontonioNotification } = require("../lib/montonio");
const { getSystemStatus } = require("../lib/systemStatus");

const router = express.Router();

router.get("/health", async (_req, res) => {
  const status = await getSystemStatus();
  const ok = status.db.ok;
  res.status(ok ? 200 : 503).json({ ok });
});

router.get("/cron/reminders", async (req, res) => {
  const secret = String(process.env.CRON_SECRET || "").trim();
  const auth = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
  const queryKey = String(req.query.key || "").trim();
  if (!secret || (auth !== secret && queryKey !== secret)) {
    res.status(401).json({ ok: false, error: "unauthorized" });
    return;
  }
  const data = await getStaleReminders();
  const text = formatRemindersTelegram(data);
  if (!text) {
    res.json({ ok: true, sent: false, students: 0, contacts: 0 });
    return;
  }
  const { sendTelegram } = require("../mail/notifySchool");
  const sent = await sendTelegram(text);
  res.json({
    ok: true,
    sent,
    students: data.students.length,
    contacts: data.contacts.length,
  });
});

router.post("/webhooks/montonio", express.json({ limit: "256kb" }), async (req, res) => {
  const refundToken = String(req.body?.refundToken || "").trim();
  if (refundToken) {
    const refund = verifyMontonioNotification(refundToken);
    if (!refund || String(refund.accessKey || "") !== String(process.env.MONTONIO_ACCESS_KEY || "").trim()) {
      res.status(400).json({ ok: false, error: "invalid_token" });
      return;
    }
    // Refund details are not linked to registrations yet; acknowledge valid
    // notifications so Montonio does not retry an event we cannot process.
    res.json({ ok: true, received: true, refundProcessed: false });
    return;
  }
  const token =
    String(req.body?.orderToken || req.body?.data || req.body?.token || "").trim() ||
    (typeof req.body === "string" ? req.body : "");
  const result = await applyMontonioOrderToken(token);
  if (!result.ok) {
    res.status(400).json({ ok: false, error: result.reason || "invalid_token" });
    return;
  }
  res.json({ ok: true, received: true, paid: Boolean(result.paid) });
});

module.exports = router;
