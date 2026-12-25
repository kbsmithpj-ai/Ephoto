/** Small things this browser remembers. Both keep quiet when it can't: a private window, or a value that was damaged. */
export const stored = <T>(key: string, other: T): T => { try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? other } catch { return other } }
export const store = (key: string, value: unknown) => { try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* private window */ } }
