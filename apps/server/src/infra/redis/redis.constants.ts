// DI token for the shared ioredis client. Inject with @Inject(REDIS_CLIENT) redis: Redis.
export const REDIS_CLIENT = Symbol('REDIS_CLIENT');
