export type MessagePlaceholderType = 'string' | 'number' | 'date';

export interface MessageDescriptor {
  readonly id: string;
  readonly defaultMessage: string;
  readonly description: string;
  readonly surface: string;
  readonly placeholders?: Readonly<Record<string, MessagePlaceholderType>>;
  readonly maxLengthHint?: number;
  readonly doNotTranslate?: readonly string[];
}

export type MessageValues = Readonly<Record<string, unknown>>;

export type RuntimeMessageDescriptor = Pick<
  MessageDescriptor,
  'id' | 'defaultMessage' | 'placeholders'
>;

export function defineMessage<const T extends MessageDescriptor>(descriptor: T): T {
  return descriptor;
}
