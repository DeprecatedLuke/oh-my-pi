import type { EventBus } from "../utils/event-bus";
import type { AsyncJobManager } from "./job-manager";

/** EventBus channel carrying the authoritative number of unfinished background jobs. */
export const ASYNC_JOBS_CHANGED_CHANNEL = "async:jobs:changed";

export interface AsyncJobsChangedPayload {
	running: number;
}

/** Forward changes of the process-global running-job count to extensions bound to the root session. */
export function forwardAsyncJobChanges(jobManager: AsyncJobManager, eventBus: EventBus): () => void {
	let last = 0;
	return jobManager.onJobsChanged(() => {
		const running = jobManager.getRunningJobs().length;
		if (running === last) return;
		last = running;
		eventBus.emit(ASYNC_JOBS_CHANGED_CHANNEL, { running } satisfies AsyncJobsChangedPayload);
	});
}
