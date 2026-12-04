/**
 * The pieces the host lends this module at runtime.
 *
 * Declared once, in the SDK, and imported here. This file used to carry its own
 * description of the host's surface — as did every other module's, none of them
 * agreeing, which meant a primitive was usable only by the modules whose copy
 * happened to mention it.
 */
import { makeModuleRuntime } from "@sentrello/module-sdk/ui-runtime";

export const {
  ui,
  money,
  api,
  listUi,
  charts,
  open,
  openedRecord,
  registerScreen,
} = makeModuleRuntime("@sentrello/mod-shop");
