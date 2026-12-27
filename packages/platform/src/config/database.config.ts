import { IsInt, IsNotEmpty, IsOptional, IsString, Min, ValidateBy, type ValidationArguments } from 'class-validator';
import { parseIntOr } from './env-parsers';
import { StrictInt } from './strict-env-decorators';
import type { EnvBase } from './validate-env';

const STATEMENT_TIMEOUT_DEFAULT_MS = 10_000;
const QUERY_TIMEOUT_DEFAULT_MS = 15_000;

function effectiveTimeouts(args?: ValidationArguments): { statementMs: number; queryMs: number } {
  const env = (args?.object ?? {}) as { DB_STATEMENT_TIMEOUT_MS?: number; DB_QUERY_TIMEOUT_MS?: number };
  return {
    statementMs: env.DB_STATEMENT_TIMEOUT_MS ?? STATEMENT_TIMEOUT_DEFAULT_MS,
    queryMs: env.DB_QUERY_TIMEOUT_MS ?? QUERY_TIMEOUT_DEFAULT_MS,
  };
}

/** On both fields, because @IsOptional skips the one left unset and its default still counts. */
function ServerCancelsFirst(): PropertyDecorator {
  return ValidateBy({
    name: 'serverCancelsFirst',
    validator: {
      validate: (_value, args) => {
        const { statementMs, queryMs } = effectiveTimeouts(args);
        return statementMs === 0 || queryMs === 0 || !(queryMs <= statementMs);
      },
      defaultMessage: (args) => {
        const { statementMs, queryMs } = effectiveTimeouts(args);
        return `DB_QUERY_TIMEOUT_MS (${queryMs}) must exceed DB_STATEMENT_TIMEOUT_MS (${statementMs}), or either must be 0`;
      },
    },
  });
}

export function DatabaseEnv<TBase extends EnvBase>(Base: TBase) {
  class DatabaseEnv extends Base {
    @IsString()
    @IsNotEmpty()
    DATABASE_URL!: string;

    // The production image sets this because it ships migrations/ without the src/ tree. Read by the
    // migrate CLI outside Nest, declared here so a blank value fails the boot.
    @IsOptional()
    @IsString()
    @IsNotEmpty()
    MIGRATIONS_DIR?: string;

    // The timeouts allow 0, which opts back into pg's native behaviour (wait forever / never reap idle).
    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(1)
    DB_POOL_MAX?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(0)
    DB_POOL_CONNECTION_TIMEOUT_MS?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(0)
    DB_POOL_IDLE_TIMEOUT_MS?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(0)
    @ServerCancelsFirst()
    DB_STATEMENT_TIMEOUT_MS?: number;

    @IsOptional()
    @StrictInt()
    @IsInt()
    @Min(0)
    @ServerCancelsFirst()
    DB_QUERY_TIMEOUT_MS?: number;
  }
  return DatabaseEnv;
}

// class-validator coerces "" to 0 and passes @Min(0), so the blank-string guard must live here,
// where the raw string is read. A NaN pool timeout is falsy to pg, which silently reverts to
// wait-forever/never-reap — defeating the bound.
export const databaseConfig = () => ({
  database: {
    url: process.env.DATABASE_URL,
    // The stack has no external pooler (a PgBouncer drop-in is owned by deploy), so this caps the
    // backend connections Postgres faces.
    poolMax: parseIntOr(process.env.DB_POOL_MAX, 10),
    // Fail an acquire after this long instead of pg's default of waiting forever, so a saturated
    // pool surfaces as a fast failure rather than an unbounded request backlog.
    connectionTimeoutMs: parseIntOr(process.env.DB_POOL_CONNECTION_TIMEOUT_MS, 5000),
    idleTimeoutMs: parseIntOr(process.env.DB_POOL_IDLE_TIMEOUT_MS, 10000),
    // The server cancels the statement itself, so the transaction can roll back and the connection
    // stays usable. 0 turns either timeout off.
    statementTimeoutMs: parseIntOr(process.env.DB_STATEMENT_TIMEOUT_MS, STATEMENT_TIMEOUT_DEFAULT_MS),
    // Client-side and last: for a server that stopped answering. It costs the connection.
    queryTimeoutMs: parseIntOr(process.env.DB_QUERY_TIMEOUT_MS, QUERY_TIMEOUT_DEFAULT_MS),
  },
});
