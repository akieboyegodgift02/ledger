import { recoverStaleJobs } from "../../src/modules/jobs/job.service.js";
import { processNextJob } from "../../src/modules/jobs/job.worker.js";

const MAX_JOBS_PER_RUN = 25;

export const handler = async () => {
  const recovery = await recoverStaleJobs();
  let processed = 0;

  while (processed < MAX_JOBS_PER_RUN) {
    const job = await processNextJob();
    if (!job) break;
    processed++;
  }

  return {
    statusCode: 200,
    body: JSON.stringify({ recovery, processed }),
  };
};
