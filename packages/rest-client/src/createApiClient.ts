import { Configuration, DefaultApi } from './generated';
import { createQueuedFetch } from './queuedFetch';

/**
 * Create a DefaultApi instance with built-in serial request queue.
 *
 * All HTTP requests made through the returned client are automatically
 * serialized through a FIFO queue, ensuring at most one request is
 * in flight at any time.
 *
 * @param basePath - Base URL for API requests (default: '' for relative paths)
 * @param options.fetch - fetch to send requests with (default: the global fetch), e.g. one
 *   that trusts the CANsub root certificate in Node
 */
export function createApiClient(basePath: string = '', options: { fetch?: typeof fetch } = {}): DefaultApi {
  const config = new Configuration({
    basePath,
    fetchApi: createQueuedFetch(options.fetch),
  });
  return new DefaultApi(config);
}
