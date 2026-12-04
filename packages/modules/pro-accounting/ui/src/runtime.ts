/**
 * The pieces the host lends this module at runtime.
 *
 * Declared once, in the SDK, and imported here — see the other bundles'
 * `runtime.ts` for why this file used to carry its own copy of the host's
 * surface and no longer does.
 */
import { makeModuleRuntime } from "@sentrello/module-sdk/ui-runtime";

export const {
  ui,
  may,
  money,
  api,
  listUi,
  openedRecord,
  registerScreen,
  open,
} = makeModuleRuntime("@sentrello/pro-accounting");
