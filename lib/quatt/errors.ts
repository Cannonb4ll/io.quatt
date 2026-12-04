export class QuattApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuattApiError';
  }
}

/**
 * The CiC could not be reached at all (timeout, connection refused, host unreachable, ...),
 * as opposed to the CiC answering with an unexpected response.
 */
export class QuattNetworkError extends QuattApiError {
  constructor(message: string) {
    super(message);
    this.name = 'QuattNetworkError';
  }
}

export class DeviceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeviceUnavailableError';
  }
}
