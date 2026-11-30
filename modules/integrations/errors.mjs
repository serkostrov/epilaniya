export class IntegrationError extends Error {
  constructor(code, message, { retryable = false, effect = 'none', details = {} } = {}) {
    super(message);
    this.name = 'IntegrationError';
    this.code = code;
    this.retryable = retryable;
    this.effect = effect;
    this.details = details;
  }
}

export function fail(code, message, details = {}) {
  throw new IntegrationError(code, message, { details });
}

// Persist codes only. Provider errors can contain tokens, headers or personal data.
export function failureState(error, { external = false } = {}) {
  if (!external && error?.name === 'DomainError' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code ?? '') && Number.isInteger(error.status)) {
    return { code: error.code, retryable: ['CONCURRENT_UPDATE', 'INTEGRATION_OPERATION_UNRESOLVED'].includes(error.code) || (error.status >= 500 && error.code !== 'INTEGRATION_NOT_CONFIGURED'), effect: 'none' };
  }
  if (!(error instanceof IntegrationError)) {
    return { code: external ? 'EXTERNAL_EFFECT_UNKNOWN' : 'INTERNAL_PROCESSING_ERROR', retryable: !external, effect: external ? 'unknown' : 'none' };
  }
  return { code: /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code) ? error.code : 'INTEGRATION_ERROR', retryable: error.retryable === true, effect: error.effect === 'none' ? 'none' : 'unknown' };
}
