// Cross-domain envelope and error codes shared by every WS request/ack.

export const CommonErrorCode = {
  ValidationFailed: 'VALIDATION_FAILED',
  Internal: 'INTERNAL',
} as const;
export type CommonErrorCode = (typeof CommonErrorCode)[keyof typeof CommonErrorCode];

export interface WsError<TCode extends string = string> {
  code: TCode;
  message: string;
}

// Server reply to a client→server event (sent as the WS ack).
export type WsAck<TData, TCode extends string = string> =
  { ok: true; data: TData } | { ok: false; error: WsError<TCode | CommonErrorCode> };
