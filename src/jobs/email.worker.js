const { Worker } = require("bullmq");
const connection = require("../config/redis");
const logger = require("../utils/logger");
const processEmailNotification = require("./processEmailNotification");

const worker = new Worker(
  "email-notifications",
  async (job) => {
    await processEmailNotification(job.data);
  },
  { connection, concurrency: 5 },
);

worker.on("completed", (job) => {
  logger.info(`Email job ${job.id} completed (${job.data.type})`);
});

worker.on("failed", (job, err) => {
  logger.error(`Email job ${job?.id} failed after retries: ${err.message}`);
});

module.exports = { worker, processEmailNotification };
