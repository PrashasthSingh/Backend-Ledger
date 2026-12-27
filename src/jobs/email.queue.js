const useQueue = !process.env.RENDER || Boolean(process.env.REDIS_HOST?.trim());
const { Queue } = require("bullmq");
const transactionEvents = require("../events/transaction.events");
const logger = require("../utils/logger");
const processEmailNotification = require("./processEmailNotification");

const emailQueue = useQueue
  ? new Queue("email-notifications", { connection: require("../config/redis") })
  : null;

if (useQueue) {
  require("./email.worker");
} else {
  logger.warn("REDIS_HOST is unset on Render. Using direct email delivery without retries.");
}

function sendDirect(payload) {
  return processEmailNotification(payload).catch((err) => {
    logger.error(`Direct email delivery failed: ${err.message}`);
  });
}

// Bridges the in-process event emitter to a durable, retryable Redis-backed job.
// If Redis is offline, falls back to direct async background sending.
transactionEvents.on("email.notify", async (payload) => {
  if (!emailQueue) return sendDirect(payload);
  try {
    await emailQueue.add("sendTransactionEmail", payload, {
      attempts: 3,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: { age: 86400 },
    });
  } catch (err) {
    logger.warn(`Redis queue notice: ${err.message}. Falling back to direct email delivery...`);
    return sendDirect(payload);
  }
});

module.exports = emailQueue;
