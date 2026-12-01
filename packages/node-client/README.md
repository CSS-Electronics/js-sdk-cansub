# @csselectronics/node-client

Connect to a CSS Electronics CANsub from Node.js: servers, command-line tools, Electron apps and VS Code extensions. One call opens a CAN channel. It covers TLS with the CANsub root certificate, the REST setup and the WebSocket, and it decodes frames split across or batched within messages. Browser apps use `@csselectronics/websocket-client` instead.

Part of the [CANsub JS SDK](https://github.com/CSS-Electronics/js-sdk-cansub). The source is in [`packages/node-client`](https://github.com/CSS-Electronics/js-sdk-cansub/tree/main/packages/node-client).

```
npm install @csselectronics/node-client
```

Needs Node.js 18 or later. The package is an ES module; from CommonJS, load it with `await import('@csselectronics/node-client')`.

## Example

```ts
import { openChannel } from '@csselectronics/node-client';

const ch = await openChannel({ host: '2c08fbb4-eth.local', channel: 1, bitrate: 500_000 });

ch.on('frames', (frames) => {
  for (const f of frames) console.log(f.arbitration_id.toString(16), f.data);
});
ch.on('close', ({ code, byClient }) => console.log('closed', code, byClient));

ch.send({ arbitration_id: 0x123, is_extended: false, is_fd: false, is_brs: false, is_rtr: false, data: new Uint8Array([1, 2, 3]) });

await ch.close();
```

## Options

| Option | Default | Meaning |
|---|---|---|
| `host` | | Device name or IP, optionally with `:port` |
| `channel` | | CAN channel, 1-4 |
| `bitrate` | | Nominal bitrate in bit/s |
| `dataBitrate` | classic CAN | CAN FD data-phase bitrate |
| `samplePoint` | 80 | Sample point in percent |
| `timing` | | Raw bit-timing (80 MHz clock) instead of `bitrate`; omit `timingData` for classic CAN |
| `listenOnly` | false | Never acknowledge or transmit |
| `autoReset` | true | Restart after bus-off |
| `errorFrames` | false | Deliver bus error frames (`is_error`) |
| `txConfirm` | false | Echo each sent frame once it was on the bus (`is_tx`) |
| `filters` | all frames | Hardware filters (`maskFilter`, `rangeFilter`) |
| `syncTime` | true | Set the device clock if it is more than 1 s off. Pass false where PTP keeps the time |
| `ca`, `cert`, `key` | CANsub root | Trusted certificate; client certificate for mutual TLS |
| `timeoutMs` | 3000 | Per REST request and WebSocket upgrade |

## Behaviour

- **One client per channel.** If another client (webCAN, python-can, ...) has the channel open, `openChannel` throws a `CansubError` with code `CHANNEL_BUSY`. Other codes: `CONNECTION`, `TLS`, `API_VERSION`, `CONFIG`, `SOCKET`.
- **Certificates.** The device is verified against the built-in CANsub root certificate, no installation needed. A name such as `…-eth.local` must match the device certificate; with an IP address only the certificate chain is checked.
- **Name lookup.** A name is resolved to IPv4 once and reused, which avoids slow `.local` lookups on Windows.
- **Clean start.** Opening replaces filters and transmit sequences a previous client left on the channel.
- **Close.** `close()` lets the device send its queued frames, then waits until the channel is stopped, so it can be reopened right away.
- **No early frames lost.** Frames that arrive while `openChannel` runs go to the first `frames` listener.
- **Backpressure.** `send()` returns at once; `bufferedAmount` shows the bytes not yet sent.
- **Other REST calls.** `createDeviceApi(host)` returns a REST client (`@csselectronics/rest-client`) that trusts the CANsub certificate; `channel.api` is the one an open channel uses.

## Licence

MIT. See `LICENSE`.
