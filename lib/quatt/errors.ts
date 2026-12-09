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

/**
 * There are no remote API credentials for the CiC: it was never paired through Repair,
 * or the CiC device has been removed.
 */
export class QuattNotPairedError extends QuattApiError {
  constructor(message: string = 'Not authenticated or CIC not paired') {
    super(message);
    this.name = 'QuattNotPairedError';
  }
}

/**
 * The Quatt API keeps rejecting the credentials, even straight after a refresh. That happens
 * when the identity was unpaired server-side, and only a new pairing (Repair) fixes it.
 */
export class QuattCredentialsRejectedError extends QuattApiError {
  constructor(message: string = 'Quatt rejected the remote control credentials. Run Repair on the Quatt CiC device.') {
    super(message);
    this.name = 'QuattCredentialsRejectedError';
  }
}
