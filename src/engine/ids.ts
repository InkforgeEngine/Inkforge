let idCounter = 0;

/** Allocate a monotonic runtime ID. */
export function nextId(prefix: string): string {
  return `${prefix}_${++idCounter}`;
}

export function resetIds(): void {
  idCounter = 0;
}
