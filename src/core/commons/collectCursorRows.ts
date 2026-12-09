/** Read cursor pages, accepting the old single-response format as the last page. */
export async function collectCursorRows<T>(
    read: (cursor?: string) => Promise<{ rows: T[]; next_cursor?: unknown }>,
    idOf: (row: T) => unknown,
): Promise<T[]> {
    const seen = new Set<string>();
    const rows: T[] = [];
    const ids = new Set<unknown>();
    let cursor: string | undefined;
    do {
        const page = await read(cursor);
        for (const item of page.rows) {
            const id = idOf(item);
            if (id === undefined || !ids.has(id)) rows.push(item);
            if (id !== undefined) ids.add(id);
        }
        cursor = typeof page.next_cursor === 'string' && page.next_cursor ? page.next_cursor : undefined;
        if (cursor) {
            if (seen.has(cursor)) throw new Error('Relay cursor did not advance');
            seen.add(cursor);
        }
    } while (cursor);
    return rows;
}
