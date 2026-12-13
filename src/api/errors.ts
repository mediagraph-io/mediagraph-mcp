import type { ApiError } from './types.js';

/** 403 envelope when the server's scope check rejects a request. */
export interface InsufficientScopeBody extends ApiError {
  error: 'insufficient_scope';
  reason?: 'scope' | 'admin_required';
  required?: string;
}

export class MediagraphApiError extends Error {
  /** Retry-After value (ms) on 429/503 — callers honor this for backoff. */
  public retryAfterMs?: number;
  /** True when the server set X-PAT-Disabled (PAT was disabled by an admin). */
  public patDisabled?: boolean;
  /** Method + path of the blocked request, when known. */
  public method?: string;
  public path?: string;

  constructor(
    public statusCode: number,
    public errorBody: ApiError,
  ) {
    super(errorBody.message || errorBody.error || Object.values(errorBody.errors ?? {}).flat().join(' ') || 'API Error');
    this.name = 'MediagraphApiError';
  }

  /** True when the 403 body is the structured insufficient_scope envelope. */
  get insufficientScope(): boolean {
    return this.statusCode === 403 && this.errorBody.error === 'insufficient_scope';
  }
  get requiredScope(): string | undefined {
    return this.insufficientScope ? (this.errorBody as InsufficientScopeBody).required : undefined;
  }
  get scopeReason(): 'scope' | 'admin_required' | undefined {
    if (!this.insufficientScope) return undefined;
    const r = (this.errorBody as InsufficientScopeBody).reason;
    return r === 'admin_required' || r === 'scope' ? r : undefined;
  }
}
