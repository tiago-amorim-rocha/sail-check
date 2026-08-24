import type { Env } from "./env";
import { app } from "./routes/app";
import { runDeadlineScheduler, runRetentionCleanup } from "./scheduler/engine";
import { scheduledProcessingTime, systemClock } from "./services/clock";

export default {
  fetch: app.fetch,
  async scheduled(controller, env): Promise<void> {
    const processingTime = scheduledProcessingTime(
      controller.scheduledTime,
      env.APP_ENV,
      env.ALLOW_SCHEDULED_TIME_OVERRIDE,
    );
    const scheduledClock = {
      now: () => processingTime,
    };
    if (controller.cron === "* * * * *") {
      const leaseClock =
        env.APP_ENV !== "production" && env.ALLOW_SCHEDULED_TIME_OVERRIDE === "true"
          ? scheduledClock
          : systemClock;
      await runDeadlineScheduler(env, scheduledClock, undefined, undefined, true, leaseClock);
      return;
    }
    if (controller.cron === "15 2 * * *") {
      await runRetentionCleanup(env, scheduledClock);
    }
  },
} satisfies ExportedHandler<Env>;
