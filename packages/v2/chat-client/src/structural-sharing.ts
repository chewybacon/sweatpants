function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (
    typeof left !== "object" ||
    typeof right !== "object" ||
    left === null ||
    right === null ||
    Array.isArray(left) !== Array.isArray(right)
  ) {
    return false;
  }
  if (Array.isArray(left)) {
    const other = right as readonly unknown[];
    return (
      left.length === other.length && left.every((item, index) => sameJsonValue(item, other[index]))
    );
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  return (
    keys.length === Object.keys(rightRecord).length &&
    keys.every(
      (key) => Object.hasOwn(rightRecord, key) && sameJsonValue(leftRecord[key], rightRecord[key]),
    )
  );
}

/** Return `previous` when it is structurally equal to `next` (JSON wire values), so
 * identity-keyed consumers keep their work across unchanged snapshots. */
export function shareEqualValue<T>(previous: T | undefined, next: T): T {
  return previous !== undefined && sameJsonValue(previous, next) ? previous : next;
}
