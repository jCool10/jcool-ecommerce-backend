import { parseIntOr } from '@jcool/platform/config';

export const STOCK_GATE_MODES = ['off', 'shadow', 'enforce'] as const;
export type StockGateMode = (typeof STOCK_GATE_MODES)[number];

export const stockGateConfig = () => ({
  // shadow asks the gate and counts what it said, but lets every checkout through. The inventory-service
  // answers "go ahead" to all until its own STOCK_GATE_ENABLED is on.
  stockGate: {
    mode: (process.env.STOCK_GATE_MODE ?? 'off') as StockGateMode,
    timeoutMs: parseIntOr(process.env.STOCK_GATE_TIMEOUT_MS, 500),
  },
});
