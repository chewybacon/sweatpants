export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export function utf8(value: string) {
  // In Unicode mode the pattern only matches unpaired surrogates.
  return !/[\uD800-\uDFFF]/u.test(value);
}

/** Inspect before serialization: JSON.stringify drops fields, fills holes and calls toJSON. */
export function portable(value: unknown): value is Json {
  let left = 10000;
  function visit(item: unknown, depth: number): boolean {
    if (--left < 0 || depth > 32) {
      return false;
    }
    if (typeof item === "number") {
      return Number.isFinite(item) && Math.abs(item) <= Number.MAX_SAFE_INTEGER;
    }
    if (typeof item === "string") {
      return utf8(item);
    }
    if (item === null || typeof item === "boolean") {
      return true;
    }
    if (typeof item !== "object") {
      return false;
    }
    const keys = Reflect.ownKeys(item);
    if (Array.isArray(item)) {
      if (
        Object.getPrototypeOf(item) !== Array.prototype ||
        keys.length !== item.length + 1 ||
        item.length > left
      ) {
        return false;
      }
      for (let i = 0; i < item.length; i++) {
        const field = Object.getOwnPropertyDescriptor(item, i);
        if (!field || !field.enumerable || !("value" in field) || !visit(field.value, depth + 1)) {
          return false;
        }
      }
      return true;
    }
    const proto = Object.getPrototypeOf(item);
    return (
      (proto === Object.prototype || proto === null) &&
      keys.every((key) => {
        const field = Object.getOwnPropertyDescriptor(item, key)!;
        return (
          typeof key === "string" &&
          utf8(key) &&
          !["__workflow_json_array", "__workflow_json_null"].includes(key) &&
          !!field.enumerable &&
          "value" in field &&
          visit(field.value, depth + 1)
        );
      })
    );
  }
  return visit(value, 0);
}

/** Order does not matter for records. Validate both values before comparing. */
export function sameJson(a: Json, b: Json): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameJson(item, b[i]!));
  }
  return (
    !Array.isArray(b) &&
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([key, value]) => Object.hasOwn(b, key) && sameJson(value, b[key]!))
  );
}
