import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { API_VERSION, StatusStateEnum, getTiming } from '@csselectronics/rest-client';
import type { Bittiming, DefaultApi, Filter, Status } from '@csselectronics/rest-client';
import {
  FrameBatchWriter,
  cansub_decode_stream,
  cansub_encode_frame,
  cansub_encode_frames,
  parseFrameBatch,
} from '@csselectronics/websocket-client/protocol/CANSubProtocol';
import type { TxFrame } from '@csselectronics/websocket-client/protocol/CANSubProtocol';
import { Buffer as RxBuffer } from '@csselectronics/websocket-client/protocol/Buffer';
import type { CanFrame } from '@csselectronics/websocket-client/models/CanFrame';
import { connectDevice, DEFAULT_TIMEOUT_MS } from './device';
import type { DeviceConnection, DeviceOptions } from './device';
import { CansubError, toCansubError } from './errors';
import { clearFilters, installFilters } from './filters';

/** Options for {@link openChannel}. Defaults follow python-can-cansub. */
export interface OpenChannelOptions extends DeviceOptions {
  /** Device address: `97622d1f-eth.local`, an IP, optionally with `:port`. */
  host: string;
  /** CAN channel, 1-4. */
  channel: number;
  /** Nominal bitrate in bit/s, e.g. 500000. Required unless `timing` is given. */
  bitrate?: number;
  /** CAN FD data-phase bitrate in bit/s. Omit for classic CAN. */
  dataBitrate?: number;
  /** Sample point in percent for both phases (default 80). */
  samplePoint?: number;
  /**
   * Raw bit-timing (80 MHz clock), used instead of `bitrate` / `dataBitrate` / `samplePoint`.
   * Omit `timingData` for classic CAN.
   */
  timing?: { timing: Bittiming; timingData?: Bittiming };
  /** Receive only: never acknowledge or transmit (default false). */
  listenOnly?: boolean;
  /** Restart the controller automatically after bus-off (default true). */
  autoReset?: boolean;
  /** Deliver bus error frames (default false). */
  errorFrames?: boolean;
  /** Echo each transmitted frame back once it was on the bus, with `is_tx` set (default false). */
  txConfirm?: boolean;
  /** Hardware filters. Omitted or empty passes every frame. */
  filters?: readonly Filter[];
  /**
   * Set the device clock to this computer's time if it is more than 1 s off (default true).
   * The device clock restarts at 2025-01-01 on every boot. A manual set disables PTP sync
   * until the next power cycle, so pass false where PTP keeps the time.
   */
  syncTime?: boolean;
}

/** Details of a closed channel. */
export interface CloseInfo {
  /** WebSocket close code (1000 = normal, 1006 = connection lost). */
  code: number;
  reason: string;
  /** True when `close()` was called, false when the device or network ended the channel. */
  byClient: boolean;
}

/** Data-phase bitrate the device gets for classic CAN, where the data phase is unused. */
const CLASSIC_DATA_BITRATE = 1_000_000;
const DEFAULT_SAMPLE_POINT = 80;
/** Data-phase timing for classic CAN given as raw timing (python-can-cansub's device default). */
const CLASSIC_DATA_TIMING: Bittiming = { brp: 4, seg1: 15, seg2: 4, sjw: 4 };
/** python-can-cansub's `max_device_time_skew`. */
const MAX_TIME_SKEW_MS = 1_000;
/** The device starts the CAN controller after the upgrade; frames sent before that are lost. */
const CONTROLLER_START_MS = 300;
/** python-can-cansub's `shutdown_timeout`: how long a close may take before queued frames are dropped. */
const CLOSE_TIMEOUT_MS = 3_000;
/** Frames per WebSocket message when sending a batch (one HDLC frame, one CRC). */
const MAX_FRAMES_PER_MESSAGE = 64;
/** Frames kept for the first `frames` listener; beyond this a channel nobody reads stops keeping them. */
const MAX_EARLY_FRAMES = 10_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function resolveTiming(options: OpenChannelOptions): { timing: Bittiming; timingData: Bittiming } {
  if (options.timing) return { timing: options.timing.timing, timingData: options.timing.timingData ?? CLASSIC_DATA_TIMING };
  if (!options.bitrate) throw new CansubError('CONFIG', 'Either bitrate or timing is required');
  const dataBitrate = options.dataBitrate ?? CLASSIC_DATA_BITRATE;
  const samplePoint = options.samplePoint ?? DEFAULT_SAMPLE_POINT;
  const found = getTiming(options.bitrate, dataBitrate, samplePoint);
  if (!found) {
    throw new CansubError('CONFIG', `No bit-timing for ${options.bitrate}/${dataBitrate} bit/s at ${samplePoint}% sample point`);
  }
  return found;
}

/** Set the device clock to host time if it is off by more than {@link MAX_TIME_SKEW_MS}. */
async function syncDeviceTime(api: DefaultApi): Promise<void> {
  const deviceMs = (await api.apiTimeGet()).utc.getTime();
  if (Number.isNaN(deviceMs) || Math.abs(deviceMs - Date.now()) > MAX_TIME_SKEW_MS) {
    // rate_ppb 0: the host knows no clock rate correction.
    await api.apiTimePut({ time: { utc: new Date(), ratePpb: 0 } });
  }
}

async function clearTransmitSequences(api: DefaultApi, channel: number): Promise<void> {
  for (const transmitId of await api.apiCanChannelTransmitGet({ channel })) {
    await api.apiCanChannelTransmitTransmitIdDelete({ channel, transmitId });
  }
}

/** Poll until the channel reports `stopped`; false if it did not within `deadlineMs`. */
async function waitForStopped(api: DefaultApi, channel: number, deadlineMs: number): Promise<boolean> {
  const until = Date.now() + deadlineMs;
  for (;;) {
    try {
      if ((await api.apiCanChannelGet({ channel })).state === StatusStateEnum.Stopped) return true;
    } catch {
      // Device busy or briefly unreachable: keep polling until the deadline.
    }
    if (Date.now() >= until) return false;
    await sleep(100);
  }
}

function openSocket(device: DeviceConnection, channel: number, timeoutMs: number): Promise<WebSocket> {
  const url = `${device.baseUrl.replace(/^https/, 'wss')}/api/can/${channel}/ws`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      ...(device.connectOptions as WebSocket.ClientOptions),
      handshakeTimeout: timeoutMs,
      perMessageDeflate: false,
    });
    const fail = (error: unknown) => {
      ws.removeAllListeners();
      ws.on('error', () => {});
      ws.terminate();
      reject(error instanceof CansubError ? error : toCansubError(error, `Opening CAN${channel} failed`));
    };
    ws.once('open', () => {
      ws.removeAllListeners();
      resolve(ws);
    });
    ws.once('error', fail);
    ws.once('unexpected-response', (_req, res) => {
      fail(new CansubError('SOCKET', `Opening CAN${channel} failed: device answered HTTP ${res.statusCode}`));
    });
  });
}

/**
 * An open CAN channel on a CANsub.
 *
 * Events:
 * - `frames` (`CanFrame[]`): received frames in arrival order, including TX echoes
 *   (`txConfirm`, `is_tx` set) and error frames (`errorFrames`, `is_error` set). Frames that
 *   arrive before the first listener is attached (e.g. while `openChannel` runs) go to it.
 * - `error` (`CansubError`): the connection failed. Followed by `close`. Only emitted while
 *   an `error` listener is attached, so an unhandled socket error cannot crash the process.
 * - `close` (`CloseInfo`): the channel is closed; it cannot be reopened, call `openChannel` again.
 */
export class CansubChannel extends EventEmitter {
  private readonly rxBuffer = new RxBuffer();
  private readonly writer = new FrameBatchWriter();
  private closing: Promise<void> | null = null;
  private closedByClient = false;
  /** Frames received before the first `frames` listener (e.g. during `openChannel`), then null. */
  private early: CanFrame[] | null = [];

  /** @internal Use {@link openChannel}. */
  constructor(
    /** REST client of the device, for calls beyond this class. */
    readonly api: DefaultApi,
    /** CAN channel number. */
    readonly channel: number,
    private readonly device: DeviceConnection,
    private readonly ws: WebSocket,
  ) {
    super();
    super.on('newListener', (event: string | symbol) => {
      // Deliver after the listener is registered (newListener fires just before).
      if (event === 'frames' && this.early) queueMicrotask(() => this.flushEarly());
    });
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary) this.receive(data);
    });
    ws.on('error', (error) => {
      if (this.listenerCount('error') > 0) this.emit('error', toCansubError(error, `CAN${channel} socket error`));
    });
    ws.on('close', (code, reason) => {
      this.device.destroy();
      this.emit('close', { code, reason: reason.toString(), byClient: this.closedByClient } satisfies CloseInfo);
    });
  }

  private receive(data: Buffer): void {
    const chunk = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    let decoded: number;
    try {
      decoded = cansub_decode_stream(this.rxBuffer, chunk, this.channel, this.writer);
    } catch {
      this.rxBuffer.reset();
      this.writer.reset();
      return;
    }
    if (decoded === 0) return;
    const frames = parseFrameBatch(this.writer.finish());
    this.writer.reset();
    if (this.early) {
      if (this.early.length + frames.length <= MAX_EARLY_FRAMES) this.early.push(...frames);
      else this.early = null;
      return;
    }
    this.emit('frames', frames);
  }

  private flushEarly(): void {
    const frames = this.early;
    this.early = null;
    if (frames?.length) this.emit('frames', frames);
  }

  /** True while frames can be sent. */
  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN && this.closing === null;
  }

  /** Bytes queued for sending but not yet written to the network: the backpressure signal. */
  get bufferedAmount(): number {
    return this.ws.bufferedAmount;
  }

  /**
   * Transmit one frame, or several (sent together in as few messages as possible).
   * Returns once the frames are queued; use `txConfirm` to learn when each was on the bus.
   */
  send(frames: TxFrame | readonly TxFrame[]): void {
    if (!Array.isArray(frames)) {
      this.sendEncoded(cansub_encode_frame(frames as TxFrame));
      return;
    }
    for (let i = 0; i < frames.length; i += MAX_FRAMES_PER_MESSAGE) {
      this.sendEncoded(cansub_encode_frames(frames.slice(i, i + MAX_FRAMES_PER_MESSAGE)));
    }
  }

  /** Send bytes already encoded with the SDK's HDLC encoders (e.g. by a `TxScheduler`). */
  sendEncoded(bytes: Uint8Array): void {
    if (!this.isOpen) throw new CansubError('SOCKET', `CAN${this.channel} is not open`);
    this.ws.send(bytes);
  }

  /** Bus state and frame / error counters. */
  async status(): Promise<Status> {
    try {
      return await this.api.apiCanChannelGet({ channel: this.channel });
    } catch (error) {
      throw toCansubError(error, `Reading CAN${this.channel} status failed`);
    }
  }

  /**
   * Close the channel and wait until the device reports it stopped, so it can be reopened at once.
   *
   * The WebSocket close handshake lets the device send its queued frames first. Only if that
   * stalls does it fall back to `DELETE /api/can/N/ws`, which drops them; using DELETE for every
   * close degrades the device.
   */
  close(): Promise<void> {
    this.closing ??= this.doClose();
    return this.closing;
  }

  private async doClose(): Promise<void> {
    this.closedByClient = true;
    const handshakeDone = await new Promise<boolean>((resolve) => {
      if (this.ws.readyState === WebSocket.CLOSED) return resolve(true);
      const timer = setTimeout(() => resolve(false), CLOSE_TIMEOUT_MS);
      this.ws.once('close', () => {
        clearTimeout(timer);
        resolve(true);
      });
      this.ws.close(1000);
    });
    if (handshakeDone && (await waitForStopped(this.api, this.channel, 2_000))) {
      this.device.destroy();
      return;
    }
    try {
      await this.api.apiCanChannelWsDelete({ channel: this.channel });
    } catch {
      // Already released.
    }
    if (!handshakeDone) this.ws.terminate();
    await waitForStopped(this.api, this.channel, 3_000);
    this.device.destroy();
  }
}

export interface CansubChannel {
  on(event: 'frames', listener: (frames: CanFrame[]) => void): this;
  on(event: 'error', listener: (error: CansubError) => void): this;
  on(event: 'close', listener: (info: CloseInfo) => void): this;
  once(event: 'frames', listener: (frames: CanFrame[]) => void): this;
  once(event: 'error', listener: (error: CansubError) => void): this;
  once(event: 'close', listener: (info: CloseInfo) => void): this;
  off(event: 'frames', listener: (frames: CanFrame[]) => void): this;
  off(event: 'error', listener: (error: CansubError) => void): this;
  off(event: 'close', listener: (info: CloseInfo) => void): this;
}

/**
 * Open a CAN channel on a CANsub, the way python-can-cansub does: check the API version,
 * check the channel is free, set the clock, replace filters and transmit sequences left by a
 * previous client, configure the bitrate, then open the WebSocket.
 *
 * Throws a {@link CansubError}; `CHANNEL_BUSY` means another client has the channel.
 */
export async function openChannel(options: OpenChannelOptions): Promise<CansubChannel> {
  const { channel } = options;
  if (!Number.isInteger(channel) || channel < 1 || channel > 4) {
    throw new CansubError('CONFIG', `Invalid channel ${channel} (1-4)`);
  }
  const bitTiming = resolveTiming(options);
  const device = await connectDevice(options.host, options);
  const { api } = device;
  let ws: WebSocket | undefined;
  try {
    const version = await api.apiVersionGet().catch((e) => { throw toCansubError(e, `Connecting to ${options.host} failed`); });
    if (version !== API_VERSION) {
      throw new CansubError('API_VERSION', `Device API ${version} is not supported (needs ${API_VERSION})`);
    }
    const status = await api.apiCanChannelGet({ channel }).catch((e) => {
      if ((e as any)?.response?.status === 404) throw new CansubError('CONFIG', `The device has no CAN${channel}`);
      throw e;
    });
    if (status.state !== StatusStateEnum.Stopped) {
      throw new CansubError('CHANNEL_BUSY', `CAN${channel} is in use (state "${status.state}"): close the other client first`);
    }
    if (options.syncTime ?? true) await syncDeviceTime(api);
    await clearFilters(api, channel);
    await clearTransmitSequences(api, channel);
    await installFilters(api, channel, options.filters);
    await api.apiCanChannelPhyPut({
      channel,
      phy: {
        listenOnly: options.listenOnly ?? false,
        autoReset: options.autoReset ?? true,
        errorFrames: options.errorFrames ?? false,
        txAckFrames: options.txConfirm ?? false,
        timing: bitTiming.timing,
        timingData: bitTiming.timingData,
      },
    });
    ws = await openSocket(device, channel, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    // Detect a lost connection (e.g. unplugged cable), as python-can-cansub does.
    (ws as any)._socket?.setKeepAlive?.(true, 1_000);
    const opened = new CansubChannel(api, channel, device, ws);
    await sleep(CONTROLLER_START_MS);
    return opened;
  } catch (error) {
    ws?.terminate();
    device.destroy();
    throw toCansubError(error, `Opening CAN${channel} failed`);
  }
}
