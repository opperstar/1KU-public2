/** Fixed Immich getMethodNames: own prototype only; do not invoke accessors. */
export function getMethodNames(instance: Record<string, unknown>): string[] {
  const prototype: object = Object.getPrototypeOf(instance);
  return Object.getOwnPropertyNames(prototype).filter((name) => {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
    return descriptor && !descriptor.get && !descriptor.set && typeof instance[name] === 'function';
  });
}
