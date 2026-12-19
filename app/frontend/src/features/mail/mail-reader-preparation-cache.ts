const maxPreparedEntries = 4;
const maxSourceCharacters = 64 * 1024;

/** Short-lived reader cache; detached layout only, never persisted to disk. */
export class MailReaderPreparationCache<T> {
  private entries: Array<{ body: string; options: string; result: T }> = [];

  read(body: string, options: string, prepare: () => T): T {
    if (!body || body.length > maxSourceCharacters) return prepare();
    const index = this.entries.findIndex((item) => item.body === body && item.options === options);
    if (index !== -1) {
      const [entry] = this.entries.splice(index, 1);
      this.entries.push(entry);
      return entry.result;
    }
    const result = prepare();
    this.entries.push({ body, options, result });
    if (this.entries.length > maxPreparedEntries) this.entries.shift();
    return result;
  }
}
