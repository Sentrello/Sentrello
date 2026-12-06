import { ApiError } from "./api";

/**
 * Whether a refusal is the server saying "set up a second factor first".
 *
 * Read from the words, because that is all the refusal carries: a 403 with
 * the sentence `packages/auth/src/hono.ts` writes. Other 403s (HIPAA mode, a
 * missing permission) mean something else and keep their own screens.
 */
export function needsSecondFactor(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 403 &&
    (error.serverMessage ?? error.message).includes("second factor")
  );
}
