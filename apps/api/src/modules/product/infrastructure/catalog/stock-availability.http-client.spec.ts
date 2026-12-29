import type { ClsService } from 'nestjs-cls';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_AVAILABILITY_BATCH } from '@jcool/internal-contracts';
import {
  InventoryServiceRejection,
  StockAvailabilityHttpClient,
  isInventoryServiceFault,
} from './stock-availability.http-client';

const TOKEN = 'unit-api-to-inventory-token-not-a-secret';

function build(answer: (variantIds: string[]) => Response) {
  const fetchMock = vi.fn((_url: URL, init: RequestInit) =>
    Promise.resolve(answer((JSON.parse(init.body as string) as { variantIds: string[] }).variantIds)),
  );
  vi.stubGlobal('fetch', fetchMock);
  const client = new StockAvailabilityHttpClient(
    { url: 'http://inventory-service:3000', token: TOKEN, timeoutMs: 500 },
    { run: (task) => task() },
    { isActive: () => false } as unknown as ClsService,
  );
  return { client, fetchMock };
}

const allInStock = (variantIds: string[]) =>
  Response.json({ levels: Object.fromEntries(variantIds.map((id) => [id, 'IN_STOCK'])) });

describe('StockAvailabilityHttpClient', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asks as the api, on the contract path', async () => {
    const { client, fetchMock } = build(allInStock);

    await expect(client.fetchLevels(['1'])).resolves.toEqual(new Map([['1', 'IN_STOCK']]));

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('http://inventory-service:3000/internal/v1/stock/availability');
    expect(init.headers).toMatchObject({ authorization: `Bearer ${TOKEN}` });
  });

  it('splits a product with more variants than one call takes', async () => {
    const { client, fetchMock } = build(allInStock);
    const variantIds = Array.from({ length: MAX_AVAILABILITY_BATCH + 1 }, (_, i) => String(i));

    const levels = await client.fetchLevels(variantIds);

    expect([...levels.keys()]).toEqual(variantIds);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('refuses an answer that leaves out a variant it was asked for', async () => {
    const { client } = build(() => Response.json({ levels: {} }));

    await expect(client.fetchLevels(['1'])).rejects.toBeInstanceOf(InventoryServiceRejection);
  });

  it('counts only a 5xx or no answer against the service', () => {
    const faults = [503, 500, 429, 401, 200].filter((status) =>
      isInventoryServiceFault(new InventoryServiceRejection(status)),
    );

    expect(faults).toEqual([503, 500]);
    expect(isInventoryServiceFault(new Error('connection refused'))).toBe(true);
  });
});
