import type { DefaultApi, Filter } from '@csselectronics/rest-client';

/** A mask filter: passes IDs where `(id & mask) === (canId & mask)`. */
export function maskFilter(canId: number, mask: number, extended: boolean): Filter {
  return { isExtended: extended, isRange: false, f1: canId, f2: mask };
}

/** A range filter: passes IDs from `from` to `to`, inclusive. */
export function rangeFilter(from: number, to: number, extended: boolean): Filter {
  return { isExtended: extended, isRange: true, f1: from, f2: to };
}

/**
 * Filters that pass every frame, one per ID type.
 *
 * The device passes nothing while no filter is installed, so "everything" must be explicit.
 */
export function acceptAllFilters(): Filter[] {
  return [maskFilter(0, 0, false), maskFilter(0, 0, true)];
}

/** Delete every filter on a channel. */
export async function clearFilters(api: DefaultApi, channel: number): Promise<void> {
  for (const filterId of await api.apiCanChannelFilterGet({ channel })) {
    await api.apiCanChannelFilterFilterIdDelete({ channel, filterId });
  }
}

/** Install filters on a channel; none (or an empty list) installs {@link acceptAllFilters}. */
export async function installFilters(api: DefaultApi, channel: number, filters?: readonly Filter[]): Promise<void> {
  for (const filter of filters?.length ? filters : acceptAllFilters()) {
    await api.apiCanChannelFilterPost({ channel, filter });
  }
}
