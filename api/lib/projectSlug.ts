/** Convert a display name into the Core project's DNS-style slug. */
export function slugifyProjectName(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .split('')
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code < 0x300 || code > 0x36f;
    })
    .join('')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
  return slug || 'projekt';
}

/** Choose a deterministic free slug, adding -2, -3, … when names collide. */
export function uniqueProjectSlug(baseValue: string, existing: Iterable<string>): string {
  const base = slugifyProjectName(baseValue);
  const used = new Set(existing);
  if (!used.has(base)) return base;
  let counter = 2;
  while (true) {
    const suffix = `-${counter}`;
    const truncatedBase = base.slice(0, 80 - suffix.length).replace(/-+$/g, '');
    const candidate = `${truncatedBase}${suffix}`;
    if (!used.has(candidate)) return candidate;
    counter += 1;
  }
}
