/**
 * @file Admin status and authentication capability discovery.
 * The initial status call must be able to recover from an expired application session.
 */
import { API_BASE } from '../config/apiConfig';
import type { StatusResponse } from '../types/api';
import { requestJson } from './http';

export type { StatusResponse };

/**
 * Read server capabilities/status, including the anonymous login gate.
 * Bootstrap callers may handle a stale-session 401 themselves and retry after revocation.
 */
export async function fetchStatus(signal?: AbortSignal, suppressAuthReset = false): Promise<StatusResponse> {
  return requestJson(`${API_BASE}/info`, {
    signal,
    suppressAuthReset,
    includeBodyInError: false,
    errorMessage: (res) => `Failed to fetch status (${res.status})`,
  });
}
