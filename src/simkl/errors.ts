/** Errors raised by the Simkl client. Messages never contain tokens, client IDs or query strings. */

class SimklError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Simkl answered with an error the client does not handle specially. */
export class SimklApiError extends SimklError {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly operation: string,
  ) {
    super(`Simkl ${operation} failed with HTTP ${status}${code ? ` (${code})` : ''}`);
  }
}

/** A user's (or the app's) daily allowance is spent; retry after `resetAt`. */
export class SimklQuotaError extends SimklError {
  constructor(
    readonly code: 'user_limit_exceeded' | 'app_limit_exceeded',
    readonly resetAt: Date,
  ) {
    super(`Simkl daily limit reached (${code}); it resets at ${resetAt.toISOString()}`);
  }
}

/** 412 client_id_failed: the app's client_id is wrong or throttled. Operators must act; never retried. */
export class SimklClientIdError extends SimklError {
  constructor() {
    super('Simkl rejected this server\'s client_id (412 client_id_failed); the operator must check the Simkl app registration');
  }
}

export class SimklPremiumError extends SimklError {
  constructor() {
    super('Simkl requires PRO or VIP for this operation (VIP for collaborators). Do not retry or reconnect.');
  }
}

/** Simkl returned 401/403 for the user's token. */
export class SimklAuthError extends SimklError {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
  ) {
    super(`Simkl refused the request (HTTP ${status}${code ? ` ${code}` : ''})`);
  }
}

/** A non-idempotent write may or may not have been applied by Simkl. */
export class SimklUncertainOutcomeError extends SimklError {
  constructor(readonly operation: string) {
    super(`Simkl may or may not have applied ${operation}; check the library before retrying`);
  }
}

/** The scheduler could not dispatch within its pre-dispatch budget. Nothing was sent by that attempt. */
export class SimklSchedulerBusyError extends SimklError {
  constructor() {
    super('Simkl is busy, nothing was sent; try again');
  }
}
