/**
 * Keys, all under `inv:gate:`
 *   <variant>        hash: avail, version, pending; or absent=1 for a variant with no stock row
 *   <variant>:adm    zset: `order:quantity` places, scored by when they lapse
 *   order:<order>    hash: user, and the quantity per variant the order has a place for
 *   user:<user>      zset: orders with a place, scored by when they lapse
 *   index            zset: variants with a level, scored by last use
 *
 * `pending` is the sum of the places in `:adm`. Scripts work their keys out from ids, because only the
 * order's hash knows which variants to free, so they need a Redis that is not a Cluster.
 */
export const GATE_PREFIX = 'inv:gate:';
export const GATE_INDEX = `${GATE_PREFIX}index`;
export const LEVEL_TTL_MS = 3_600_000;
const ABSENT_TTL_MS = 30_000;

// One clock, Redis's own: the replicas' clocks would disagree on when a place lapses.
const PRELUDE = `
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local function level_key(variant) return '${GATE_PREFIX}' .. variant end
local function places_key(variant) return '${GATE_PREFIX}' .. variant .. ':adm' end
local function order_key(order) return '${GATE_PREFIX}order:' .. order end
local function user_key(user) return '${GATE_PREFIX}user:' .. user end

local function units_in(places)
  local units = 0
  for _, place in ipairs(places) do units = units + tonumber(string.match(place, ':(%d+)$')) end
  return units
end

local function leave(order)
  local fields = redis.call('HGETALL', order_key(order))
  for i = 1, #fields, 2 do
    local name, value = fields[i], fields[i + 1]
    if name == 'user' then
      redis.call('ZREM', user_key(value), order)
    elseif redis.call('ZREM', places_key(name), order .. ':' .. value) == 1
      and redis.call('HEXISTS', level_key(name), 'avail') == 1 then
      redis.call('HINCRBY', level_key(name), 'pending', '-' .. value)
    end
  end
  redis.call('DEL', order_key(order))
end

local function keep(variant)
  redis.call('PEXPIRE', level_key(variant), ${LEVEL_TTL_MS})
  redis.call('PEXPIRE', places_key(variant), ${LEVEL_TTL_MS})
  redis.call('ZADD', '${GATE_INDEX}', now, variant)
end
`;

/**
 * ARGV: order, user, user limit, hold ms, then variant and quantity per line. SOLD_OUT is followed by a
 * variant and its pending units for each line short, UNKNOWN by the variants.
 */
export const ADMIT_SCRIPT = `${PRELUDE}
local order, user, limit, hold = ARGV[1], ARGV[2], tonumber(ARGV[3]), tonumber(ARGV[4])
leave(order)

local unknown, short, counted = {'UNKNOWN'}, {'SOLD_OUT'}, {}
for i = 5, #ARGV, 2 do
  local variant, quantity = ARGV[i], tonumber(ARGV[i + 1])
  local level = redis.call('HMGET', level_key(variant), 'avail', 'pending', 'absent')
  if level[1] then
    local pending = tonumber(level[2])
    local lapsed = redis.call('ZRANGEBYSCORE', places_key(variant), '-inf', now)
    if #lapsed > 0 then
      redis.call('ZREMRANGEBYSCORE', places_key(variant), '-inf', now)
      pending = redis.call('HINCRBY', level_key(variant), 'pending', '-' .. units_in(lapsed))
    end
    if tonumber(level[1]) - pending < quantity then
      short[#short + 1] = variant
      short[#short + 1] = pending
    end
    counted[#counted + 1] = {variant, ARGV[i + 1]}
    keep(variant)
  elseif not level[3] then
    unknown[#unknown + 1] = variant
  end
end
if #unknown > 1 then return unknown end

redis.call('ZREMRANGEBYSCORE', user_key(user), '-inf', now)
if redis.call('ZCARD', user_key(user)) >= limit then return {'USER_LIMIT'} end
if #short > 1 then return short end

for _, line in ipairs(counted) do
  redis.call('ZADD', places_key(line[1]), now + hold, order .. ':' .. line[2])
  redis.call('PEXPIRE', places_key(line[1]), ${LEVEL_TTL_MS})
  redis.call('HINCRBY', level_key(line[1]), 'pending', line[2])
  redis.call('HSET', order_key(order), line[1], line[2])
end
redis.call('HSET', order_key(order), 'user', user)
redis.call('PEXPIRE', order_key(order), hold)
redis.call('ZADD', user_key(user), now + hold, order)
redis.call('PEXPIRE', user_key(user), ${LEVEL_TTL_MS})
return {'ADMITTED'}
`;

/** ARGV: order. */
export const CANCEL_SCRIPT = `${PRELUDE}
leave(ARGV[1])
`;

export const ABSENT_VERSION = -1;

/**
 * ARGV: order or '', only-known flag, then variant, available and version per level. Only-known is the
 * reconcile, which also recounts `pending`: places deleted apart from their level would count for ever.
 */
export const SETTLE_SCRIPT = `${PRELUDE}
local function recount(variant)
  redis.call('ZREMRANGEBYSCORE', places_key(variant), '-inf', now)
  return units_in(redis.call('ZRANGE', places_key(variant), 0, -1))
end

if ARGV[1] ~= '' then leave(ARGV[1]) end
local only_known = ARGV[2] == '1'
for i = 3, #ARGV, 3 do
  local variant, available, version = ARGV[i], ARGV[i + 1], tonumber(ARGV[i + 2])
  local stored = redis.call('HGET', level_key(variant), 'version')
  if version == ${ABSENT_VERSION} then
    if redis.call('EXISTS', level_key(variant)) == 0 then
      redis.call('HSET', level_key(variant), 'absent', '1')
      redis.call('PEXPIRE', level_key(variant), ${ABSENT_TTL_MS})
    end
  elseif stored then
    if version >= tonumber(stored) then
      redis.call('HSET', level_key(variant), 'avail', available, 'version', ARGV[i + 2])
    end
    if only_known then
      redis.call('HSET', level_key(variant), 'pending', recount(variant))
    else
      keep(variant)
    end
  elseif not only_known then
    redis.call('HDEL', level_key(variant), 'absent')
    redis.call('HSET', level_key(variant), 'avail', available, 'version', ARGV[i + 2], 'pending', recount(variant))
    keep(variant)
  end
end
`;
