// Supabase/PostgREST returns at most 1000 rows per request and does NOT say
// when it cut the result off. weekly_scores passed 1000 rows in week 16
// (12 teams x 3 awards x 2 players x 16 weeks), so every screen that read it
// with one plain query silently dropped the extra rows - an owner's season
// total lost whole weeks. Use this for any table that grows past ~500 rows.
//
// `build` must return a FRESH query each call. Rows are ordered by id so the
// pages never overlap or skip.
const PAGE = 1000;

export async function fetchAllRows<T = any>(
    build: () => any
): Promise<{ data: T[] | null; error: { message: string } | null }> {
    const all: T[] = [];
    for (let from = 0; ; from += PAGE) {
        const { data, error } = await build().order('id', { ascending: true }).range(from, from + PAGE - 1);
        if (error) return { data: null, error };
        all.push(...((data ?? []) as T[]));
        if (!data || data.length < PAGE) break;
    }
    return { data: all, error: null };
}
