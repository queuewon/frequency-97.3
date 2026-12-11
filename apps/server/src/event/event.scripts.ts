// Lua script so "is an anomaly running on this frequency?", "is this rule's
// cooldown free?" and "start the anomaly" happen in one atomic step:
// concurrent judgments of one frequency (listener changes, ticks, on-air)
// can never fire two anomalies at once.
//
// Single Redis instance (MVP); the two keys share no hash tag, so a Redis
// Cluster setup would need a different layout.

// KEYS[1] active key (event:active:<freq>), KEYS[2] cooldown key
// (event:cooldown:<freq>:<ruleId>)
// ARGV[1] AnomalyPayload JSON, ARGV[2] active PX (durationMs), ARGV[3] cooldown PX
// Returns 'busy' (an anomaly is running; nothing changed), 'cooldown' (this
// rule's cooldown is taken; nothing changed) or 'fired' (cooldown and active set).
export const FIRE_ANOMALY_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  return 'busy'
end
if not redis.call('SET', KEYS[2], '1', 'NX', 'PX', ARGV[3]) then
  return 'cooldown'
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 'fired'
`;

export type FireAnomalyResult = 'busy' | 'cooldown' | 'fired';
