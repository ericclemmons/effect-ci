import { WorkerProvider } from "./worker-provider.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Layer from "effect/Layer"
import { WorkflowProvider } from "./workflow.ts"
import { WorkerEventTriggersProvider } from "./worker-event-triggers.ts"
import { WriteOnceWorkerSecretProvider } from "./write-once-worker-secret.ts"
export { WorkerProvider } from "./worker-provider.ts"
export { WriteOnceWorkerSecret, WriteOnceWorkerSecretProvider } from "./write-once-worker-secret.ts"
export { Workflow, WorkflowProvider } from "./workflow.ts"
export { WorkerEventTriggers, WorkerEventTriggersProvider } from "./worker-event-triggers.ts"
export { tokenCredentials, withCredentials } from "./scoped-credentials.ts"
/** Native Cloudflare providers, with Workflow exports, concurrency and event subscriptions. */
export const providers = Layer.mergeAll(WorkerProvider, WorkflowProvider, WorkerEventTriggersProvider, WriteOnceWorkerSecretProvider).pipe(Layer.provideMerge(Cloudflare.providers()))
