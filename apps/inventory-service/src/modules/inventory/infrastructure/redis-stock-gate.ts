import { Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { RedisService } from '@jcool/platform/redis';
import type {
  GateAdmission,
  GateAnswer,
  GateSettlement,
  ShortVariant,
  StockGatePort,
} from '../application/ports/stock-gate.port';
import type { StockStamp } from '../application/ports/stock-repository.port';
import {
  ABSENT_VERSION,
  ADMIT_SCRIPT,
  CANCEL_SCRIPT,
  GATE_INDEX,
  GATE_PREFIX,
  LEVEL_TTL_MS,
  SETTLE_SCRIPT,
} from './stock-gate.scripts';

// Below the client's own timeout: a checkout, or a Try that has committed, is waiting on the answer.
const ANSWER_WITHIN_MS = 150;

type GateClient = Redis & {
  stockGateAdmit(...args: (string | number)[]): Promise<[GateAnswer['decision'], ...(string | number)[]]>;
  stockGateCancel(orderId: string): Promise<null>;
  stockGateSettle(...args: (string | number)[]): Promise<null>;
};

@Injectable()
export class RedisStockGate implements StockGatePort {
  private readonly client: GateClient;

  constructor(redis: RedisService) {
    this.client = redis.getClient() as GateClient;
    this.client.defineCommand('stockGateAdmit', { lua: ADMIT_SCRIPT, numberOfKeys: 0 });
    this.client.defineCommand('stockGateCancel', { lua: CANCEL_SCRIPT, numberOfKeys: 0 });
    this.client.defineCommand('stockGateSettle', { lua: SETTLE_SCRIPT, numberOfKeys: 0 });
  }

  async admit({ orderId, userId, lines, userLimit, holdMs }: GateAdmission): Promise<GateAnswer> {
    const perLine = lines.flatMap(({ variantId, quantity }) => [variantId, quantity]);
    const [decision, ...rest] = await inTime(
      this.client.stockGateAdmit(orderId, userId, userLimit, holdMs, ...perLine),
    );
    if (decision === 'UNKNOWN') return { decision, variantIds: rest.map(String) };
    if (decision !== 'SOLD_OUT') return { decision };
    const short: ShortVariant[] = [];
    for (let i = 0; i < rest.length; i += 2) short.push({ variantId: String(rest[i]), placed: Number(rest[i + 1]) });
    return { decision, short };
  }

  async cancel(orderId: string): Promise<void> {
    await inTime(this.client.stockGateCancel(orderId));
  }

  async settle({ orderId = '', levels, absent = [], onlyKnown = false }: GateSettlement): Promise<void> {
    const perLevel = [
      ...levels.flatMap(({ variantId, available, version }) => [variantId, available, version]),
      ...absent.flatMap((variantId) => [variantId, 0, ABSENT_VERSION]),
    ];
    await inTime(this.client.stockGateSettle(orderId, onlyKnown ? 1 : 0, ...perLevel));
  }

  async unknownAmong(variantIds: string[]): Promise<string[]> {
    const pipeline = this.client.pipeline();
    for (const variantId of variantIds) pipeline.exists(GATE_PREFIX + variantId);
    const answers = (await inTime(pipeline.exec())) ?? [];
    return variantIds.filter((_, index) => answers[index]?.[1] !== 1);
  }

  async levelsOf(variantIds: string[]): Promise<StockStamp[]> {
    const pipeline = this.client.pipeline();
    for (const variantId of variantIds) pipeline.hmget(GATE_PREFIX + variantId, 'avail', 'version');
    const answers = (await inTime(pipeline.exec())) ?? [];
    // A pipeline resolves even when its commands failed, and a failed read is not a missing level.
    const failed = answers.find(([error]) => error)?.[0];
    if (failed) throw failed;
    return variantIds.flatMap((variantId, index) => {
      const [available, version] = (answers[index]?.[1] ?? []) as (string | null)[];
      return available && version ? [{ variantId, available: Number(available), version: Number(version) }] : [];
    });
  }

  async knownVariants(): Promise<string[]> {
    await this.client.zremrangebyscore(GATE_INDEX, '-inf', String(Date.now() - LEVEL_TTL_MS));
    return this.client.zrange(GATE_INDEX, '0', '-1');
  }
}

async function inTime<T>(command: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Redis did not answer within ${ANSWER_WITHIN_MS}ms`)), ANSWER_WITHIN_MS);
  });
  try {
    return await Promise.race([command, late]);
  } finally {
    clearTimeout(timer);
  }
}
