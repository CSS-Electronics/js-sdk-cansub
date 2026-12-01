import { lookup } from 'node:dns/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import { createApiClient } from '@csselectronics/rest-client';
import type { DefaultApi } from '@csselectronics/rest-client';
import { CansubError } from './errors';

/** Root certificate that every CANsub server certificate is issued by (valid until 2046). */
export const CANSUB_ROOT_CA = `-----BEGIN CERTIFICATE-----
MIIBkDCCATegAwIBAgIUXNdJNtJWKeOF1jo//9d5b4ogt8MwCgYIKoZIzj0EAwIw
FjEUMBIGA1UEAwwLQ0FOc3ViIHJvb3QwHhcNMjYwNDIxMDQ1NDQwWhcNNDYwNDE2
MDQ1NDQwWjAWMRQwEgYDVQQDDAtDQU5zdWIgcm9vdDBZMBMGByqGSM49AgEGCCqG
SM49AwEHA0IABE/d9+b3ev4iv6R2K75IE+V+6Tiy7F0FZCOfh/XgcUDrHjGRFdG1
HM7g77ca+yBXebiZOLAhSaDgVghdF4nCLy6jYzBhMB0GA1UdDgQWBBQLrD8RSEnY
1TuXPi9/acQRBcMD9zAfBgNVHSMEGDAWgBQLrD8RSEnY1TuXPi9/acQRBcMD9zAP
BgNVHRMBAf8EBTADAQH/MA4GA1UdDwEB/wQEAwICBDAKBggqhkjOPQQDAgNHADBE
AiAknEW1MJy1PUO5I8T94ruNSqoFJ0aqrBXM8qBSEmWYhQIgc1wRS3jTucldvwKZ
yXf3o3Cmm+ebthFrKw7Bk5LtbkY=
-----END CERTIFICATE-----
`;

/** How to reach and trust a device. */
export interface DeviceOptions {
  /** Certificate(s) to trust instead of {@link CANSUB_ROOT_CA}. */
  ca?: string | Buffer | Array<string | Buffer>;
  /** Client certificate (PEM), for a device with mutual TLS enabled. */
  cert?: string | Buffer;
  /** Private key (PEM) of the client certificate. */
  key?: string | Buffer;
  /** Timeout per REST request and for the WebSocket upgrade, in ms (default 3000). */
  timeoutMs?: number;
}

/** A device's resolved address. */
export interface DeviceAddress {
  /** The name or IP as given, e.g. `97622d1f-eth.local`. */
  hostname: string;
  port: number;
  /** IPv4 address used for every connection. */
  ip: string;
  /** True when `hostname` is an IP: then only the certificate chain is checked, not the name. */
  isIp: boolean;
}

/** A device's REST client plus what a WebSocket to the same device needs. */
export interface DeviceConnection {
  api: DefaultApi;
  address: DeviceAddress;
  /** `https://host[:port]`, for building URLs. */
  baseUrl: string;
  /** TLS and address options for `https.request`, `tls.connect` or a `ws` WebSocket. */
  connectOptions: https.AgentOptions;
  /** Close idle REST connections. */
  destroy(): void;
}

export const DEFAULT_TIMEOUT_MS = 3_000;

/**
 * Parse `host`, `host:port` or `https://host[:port]` and resolve the name to IPv4 once.
 *
 * Resolving once matters on Windows, where `.local` (mDNS) lookups are slow and flaky.
 */
export async function resolveDevice(host: string): Promise<DeviceAddress> {
  const bare = host.trim().replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '');
  if (bare.split(':').length > 2) {
    throw new CansubError('CONNECTION', `IPv6 addresses are not supported: ${host}`);
  }
  let url: URL;
  try {
    url = new URL(`https://${bare}`);
  } catch {
    throw new CansubError('CONNECTION', `Invalid device address: ${host}`);
  }
  const hostname = url.hostname;
  const port = url.port ? Number(url.port) : 443;
  if (isIP(hostname)) return { hostname, port, ip: hostname, isIp: true };
  try {
    const { address } = await lookup(hostname, { family: 4 });
    return { hostname, port, ip: address, isIp: false };
  } catch (error) {
    throw new CansubError('CONNECTION', `Cannot resolve ${hostname}`, { cause: error });
  }
}

/** Always answer with the pre-resolved address, so the name is looked up only once. */
function pinnedLookup(ip: string): LookupFunction {
  return ((_hostname: string, options: any, callback: any) => {
    if (typeof options === 'function') callback = options;
    if (options?.all) callback(null, [{ address: ip, family: 4 }]);
    else callback(null, ip, 4);
  }) as LookupFunction;
}

/** TLS options for a device: trust our root, check the name unless connecting by IP. */
export function deviceConnectOptions(address: DeviceAddress, options: DeviceOptions = {}): https.AgentOptions {
  return {
    ca: options.ca ?? CANSUB_ROOT_CA,
    cert: options.cert,
    key: options.key,
    lookup: pinnedLookup(address.ip),
    // An IP carries no name to check the certificate against; the chain is still checked.
    ...(address.isIp ? { checkServerIdentity: () => undefined } : {}),
  };
}

/** A fetch over Node's https, so TLS uses the device options rather than the global trust store. */
export function createDeviceFetch(agent: https.Agent, timeoutMs = DEFAULT_TIMEOUT_MS): typeof fetch {
  return ((input: RequestInfo | URL, init: RequestInit = {}) =>
    new Promise<Response>((resolve, reject) => {
      const headers = init.headers instanceof Headers
        ? Object.fromEntries(init.headers.entries())
        : (init.headers as Record<string, string> | undefined);
      const req = https.request(String(input), { method: init.method ?? 'GET', headers, agent }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const body = status === 204 || status === 304 ? null : globalThis.Buffer.concat(chunks);
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (value !== undefined) responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : value);
          }
          resolve(new Response(body, { status, headers: responseHeaders }));
        });
        res.on('error', reject);
      });
      req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error(`timed out after ${timeoutMs} ms`), { code: 'ETIMEDOUT' })));
      req.on('error', reject);
      req.end(init.body as string | undefined);
    })) as typeof fetch;
}

/** Resolve a device and build its REST client. Call `destroy()` when done. */
export async function connectDevice(host: string, options: DeviceOptions = {}): Promise<DeviceConnection> {
  const address = await resolveDevice(host);
  const connectOptions = deviceConnectOptions(address, options);
  // One kept-alive socket: the device has few socket slots and TLS handshakes are slow.
  const agent = new https.Agent({ ...connectOptions, keepAlive: true, maxSockets: 1 });
  const baseUrl = `https://${address.hostname}${address.port === 443 ? '' : `:${address.port}`}`;
  const api = createApiClient(baseUrl, { fetch: createDeviceFetch(agent, options.timeoutMs) });
  return { api, address, baseUrl, connectOptions, destroy: () => agent.destroy() };
}

/**
 * A REST client for a device that trusts the CANsub root certificate, for calls beyond
 * opening a channel (device info, configuration, ...).
 */
export async function createDeviceApi(host: string, options: DeviceOptions = {}): Promise<DefaultApi> {
  return (await connectDevice(host, options)).api;
}
