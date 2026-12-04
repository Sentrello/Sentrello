import type { defineMiddleware } from "@sentrello/module-sdk";

/**
 * The per-request entitlement gate each register function is handed.
 *
 * Named through the SDK rather than as Hono's own type: the container links a
 * bundle against the SDK and not against Hono, so Hono's name for a
 * middleware is a name this package cannot use.
 */
export type ModuleOnly = ReturnType<typeof defineMiddleware>;

export { refuseUnwritable } from "@sentrello/db/request-values";
