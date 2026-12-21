import { createBackgroundController } from "./background-controller";
import { createIndexedDbPayloadStore } from "./lib/offline-queue";
import { tryGetWebExtApi } from "./lib/webext";

const runtimeApi = tryGetWebExtApi();
if (runtimeApi !== null) {
  const controller = createBackgroundController({
    api: runtimeApi,
    payloadStore: createIndexedDbPayloadStore(),
  });
  controller.registerListeners();
}
