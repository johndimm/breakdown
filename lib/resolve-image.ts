// The base is applied when drawing rather than when storing, because search
// looks in image columns and would match the base in every row.
export function resolveImage(value: string, base?: string) {
  if (!base || /^https?:\/\//i.test(value)) return value;
  return `${base.replace(/\/$/, "")}/${value.replace(/^\//, "")}`;
}
