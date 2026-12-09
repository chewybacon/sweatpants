// Recorded chat requests contain structural data. Unknown object kinds fail
// closed instead of comparing equal merely because they have no own keys.
export function matchesRequest(actual: unknown, accepted: unknown): boolean {
  if (Object.is(actual, accepted)) {
    return true;
  }
  if (
    actual === null ||
    accepted === null ||
    typeof actual !== "object" ||
    typeof accepted !== "object"
  ) {
    return false;
  }
  if (Object.getPrototypeOf(actual) !== Object.getPrototypeOf(accepted)) {
    return false;
  }
  if (actual instanceof Date && accepted instanceof Date) {
    return Object.is(actual.getTime(), accepted.getTime());
  }
  if (Array.isArray(actual) && Array.isArray(accepted)) {
    return (
      actual.length === accepted.length &&
      actual.every((value, index) => matchesRequest(value, accepted[index]))
    );
  }
  if (
    Object.getPrototypeOf(actual) !== Object.prototype &&
    Object.getPrototypeOf(actual) !== null
  ) {
    return false;
  }
  const left = actual as Record<string, unknown>;
  const right = accepted as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && matchesRequest(left[key], right[key]))
  );
}
