import { createAdapterRegistry } from './providers.mjs';
import { createWazzupImplementation } from './wazzup.mjs';

export function createRuntimeAdapterRegistry({ env = process.env, fetchImpl = fetch } = {}) {
  return createAdapterRegistry({ env, implementations: { wazzup: createWazzupImplementation({ fetchImpl }) } });
}
