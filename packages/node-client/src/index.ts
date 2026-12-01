/**
 * @csselectronics/node-client - connect to a CANsub from Node.js.
 *
 * Builds on `@csselectronics/rest-client` and `@csselectronics/websocket-client`; browser apps
 * use those directly. Frames are the SDK's `CanFrame` (received) and `TxFrame` (to send).
 */

export { openChannel, CansubChannel } from './channel';
export type { OpenChannelOptions, CloseInfo } from './channel';
export { CANSUB_ROOT_CA, createDeviceApi, resolveDevice } from './device';
export type { DeviceOptions, DeviceAddress } from './device';
export { CansubError } from './errors';
export type { CansubErrorCode } from './errors';
export { acceptAllFilters, maskFilter, rangeFilter, clearFilters, installFilters } from './filters';
export type { CanFrame } from '@csselectronics/websocket-client/models/CanFrame';
export { getErrorTypeName } from '@csselectronics/websocket-client/models/CanErrorTypes';
export { API_VERSION } from '@csselectronics/rest-client';
export type { Bittiming, Filter, Status } from '@csselectronics/rest-client';
export type { TxFrame } from '@csselectronics/websocket-client/protocol/CANSubProtocol';
