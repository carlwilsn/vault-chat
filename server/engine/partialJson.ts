/** What a JSON text cut off anywhere says so far: its open string, lists and objects closed where it stops. Null: cut where that is not possible (inside a key, after a colon). */
export function soFar(json: string): unknown {
  const close: string[] = [];
  let str = false;
  let cut = json.length;
  for (let i = 0; i < json.length; i++) {
    const c = json[i]!;
    if (str) {
      if (c === "\\") {
        const n = json[i + 1] === "u" ? 6 : 2;
        if (i + n > json.length) {
          cut = i;
          break;
        }
        i += n - 1;
      } else if (c === '"') str = false;
    } else if (c === '"') str = true;
    else if (c === "{") close.push("}");
    else if (c === "[") close.push("]");
    else if (c === "}" || c === "]") close.pop();
  }
  try {
    return JSON.parse(json.slice(0, cut) + (str ? '"' : "") + close.reverse().join(""));
  } catch {
    return null;
  }
}
