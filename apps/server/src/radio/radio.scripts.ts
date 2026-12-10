// Lua scripts so a socket's session key and its listener-set membership change
// in one atomic step (concurrent radio:tune events from the same socket cannot
// leave it in two listener sets).
//
// The previous frequency's set key is built inside the script from ARGV prefix,
// so it is not declared in KEYS. Fine for a single Redis instance (MVP); a Redis
// Cluster setup would need hash tags or a different layout.

// KEYS[1] socket key, KEYS[2] new listeners key
// ARGV[1] socket id, ARGV[2] new frequency (key part), ARGV[3] listeners key prefix
// Returns the previously stored frequency string, or nil.
export const TUNE_SCRIPT = `
local prev = redis.call('GET', KEYS[1])
redis.call('SET', KEYS[1], ARGV[2])
if prev and prev ~= ARGV[2] then
  redis.call('SREM', ARGV[3] .. prev, ARGV[1])
end
redis.call('SADD', KEYS[2], ARGV[1])
return prev
`;

// KEYS[1] socket key
// ARGV[1] socket id, ARGV[2] listeners key prefix
// Returns the frequency string the socket left, or nil.
export const LEAVE_SCRIPT = `
local prev = redis.call('GET', KEYS[1])
if prev then
  redis.call('DEL', KEYS[1])
  redis.call('SREM', ARGV[2] .. prev, ARGV[1])
end
return prev
`;
