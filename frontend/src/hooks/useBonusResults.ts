import { fetchAllRows } from '../lib/fetchAllRows';
import { useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';
import { getCurrentWeek } from '../lib/displayWeek';
import { LIVE_SCORE_POLL_INTERVAL_MS } from '../lib/livePolling';
import type { TeamWithDuos } from '../types';
import { getScheduledMatchupsForWeek, REGULAR_SEASON_WEEKS } from '../lib/bonusSchedule';
import { computeTeamStats, computeWinProbability } from '../lib/winProbability';

export interface MatchupPlayer {
    sleeperPlayerId: string;
    playerName: string;
    playerPosition: string;
    points: number;
    /** Current NFL team, for "next game" info - only ever populated for the
     * current/upcoming week's live duo picks (see currentMainDuoByTeamId
     * below); null for past weeks' weekly_scores rows, since a "next game"
     * for an already-played week doesn't mean anything. */
    team: string | null;
    /** Populated for BOTH the current/upcoming week (from live duos, see
     * currentMainDuoByTeamId) AND any played week (straight off
     * weekly_scores' own sub_source/sub_original_name/sub_reason columns -
     * see 034-weekly-scores-sub-info.sql) - a real requested feature:
     * owners wanted to see who was subbed in and for whom on a matchup
     * card regardless of whether that week had already been played,
     * not just for an upcoming one. */
    isSub?: boolean;
    subSource?: 'owner' | 'auto' | 'admin' | null;
    originalPlayerName?: string | null;
    /** True specifically when the active substitution was a standby
     * stepping in (Monday Night player ruled out, pre-committed choice
     * activates) - neither an owner manually swapping mid-week nor the
     * normal kickoff-time auto-sub, so it needs its own label rather than
     * being lumped into either. Same reason-text prefix the Teams tab and
     * History tab both already key off, so all three places agree on
     * what counts. Only ever populated alongside isSub, for played weeks
     * and the current week alike (see isSub above). */
    isStandby?: boolean;
}

export interface Matchup {
    week: number;
    played: boolean; // false = scheduled but no result recorded yet (still upcoming)
    teamA: { teamId: string; teamName: string; score: number; players: MatchupPlayer[] };
    teamB: { teamId: string; teamName: string; score: number; players: MatchupPlayer[] };
    winnerTeamIds: string[]; // empty if not played; 1 team normally, 2 on a tie
    tier: number | null;
    bonusPointsEach: number;
    /** The closest-scoring matchup that week between two teams who were BOTH
     * in the top half of the league by CUMULATIVE total THROUGH that week
     * specifically - not today's standings, so a past week's pick never
     * changes later as the season moves on. */
    isMatchupOfTheWeek: boolean;
    /** Live scores update all week regardless of this - it only tracks
     * whether the week has genuinely concluded (matching standard fantasy
     * convention, official after the last game - typically Monday Night
     * Football). Only meaningful when played is true; always false
     * otherwise. */
    isFinal: boolean;
    /** Whether THIS SPECIFIC matchup's own winner is already decided -
     * independent of the rest of the week, unlike isFinal above (which
     * needs the whole week's tier ranking to settle). True as soon as
     * both teams' 4 total players have finished their own games. This is
     * what should drive the season-long W-L-T record updating matchup by
     * matchup, rather than every matchup waiting on the week's single
     * slowest game. */
    outcomeFinal: boolean;
    /** Team A's probability of winning, computed ONLY from scoring history
     * strictly BEFORE this week - a genuine pre-game prediction, not
     * hindsight. Stays fixed once computed, so a played week's "upset" (the
     * lower-probability team winning anyway) stays visible even as later
     * weeks accumulate more data. Null only when there's no data anywhere
     * in the league yet to base any estimate on (very start of the season). */
    teamAWinProbability: number | null;
}

interface SeasonBonusRanking {
    rank: number;
    teamId: string;
    teamName: string;
    totalBonus: number;
    wins: number;
    losses: number;
    ties: number;
}

interface HeadToHeadRecord {
    wins: number;
    losses: number;
    ties: number;
}

interface UseBonusResultsResult {
    matchupsByWeek: Map<number, Matchup[]>;
    weeksAvailable: number[]; // every scheduled week 1..REGULAR_SEASON_WEEKS, not just played ones
    seasonRankings: SeasonBonusRanking[];
    loading: boolean;
    error: string | null;
    /** Cumulative record between two teams across every played matchup so far this season. */
    getHeadToHead: (teamIdA: string, teamIdB: string) => HeadToHeadRecord;
    /** This team's next unplayed scheduled matchup, if any. */
    getUpcomingMatchup: (teamId: string, reviewedThroughWeek?: number) => Matchup | null;
    /** The week the automation is currently on, derived from the latest week that has score rows. */
    currentWeek: number;
}

export function useBonusResults(teamsWithDuos: TeamWithDuos[]): UseBonusResultsResult {
    const [matchupsByWeek, setMatchupsByWeek] = useState<Map<number, Matchup[]>>(new Map());
    const [seasonRankings, setSeasonRankings] = useState<SeasonBonusRanking[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [currentWeek, setCurrentWeek] = useState(1);

    useEffect(() => {
        if (teamsWithDuos.length === 0) {
            setLoading(false);
            return;
        }

        let cancelled = false;

        async function load() {
            const teams = teamsWithDuos.map(t => t.team);
            const teamIds = teams.map(t => t.id);

            const [bonusResultsRes, weeklyScoresRes] = await Promise.all([
                supabase.from('bonus_results')
                    .select('team_id, week, opponent_team_id, team_score, opponent_score, outcome, tier, bonus_points, is_final, outcome_final')
                    .in('team_id', teamIds),
                // Only Main Award scores are relevant here - bonus matchups are a
                // Main Award mechanic, Next Up never enters into this.
                fetchAllRows(() => supabase.from('weekly_scores')
                    .select('team_id, week, sleeper_player_id, points, player_name, player_position, sub_source, sub_original_name, sub_reason')
                    .eq('award_type', 'main')
                    .in('team_id', teamIds))
            ]);

            if (cancelled) return;

            if (bonusResultsRes.error) {
                setError(bonusResultsRes.error.message);
                setLoading(false);
                return;
            }
            if (weeklyScoresRes.error) {
                setError(weeklyScoresRes.error.message);
                setLoading(false);
                return;
            }

            const teamNameById: Record<string, string> = {};
            const currentMainDuoByTeamId: Record<string, MatchupPlayer[]> = {};
            teamsWithDuos.forEach(t => {
                teamNameById[t.team.id] = t.team.display_name;
                currentMainDuoByTeamId[t.team.id] = t.main
                    .filter((s): s is NonNullable<typeof s> => s !== null && !!s.sleeper_player_id)
                    .map(s => {
                        // Same isSubstituted logic DuoSlotDisplay already
                        // uses on the Teams tab - kept consistent so this
                        // badge and that one never disagree about whether
                        // a given slot is currently substituted.
                        const isSub = !s.player_departed && !!s.original_sleeper_player_id && s.original_sleeper_player_id !== s.sleeper_player_id;
                        // Same standby-detection prefix DuoSlotDisplay uses
                        // too - see current_sub_reason's own doc comment in
                        // types.ts for why this is checked rather than
                        // trusting subSource alone (a standby activation is
                        // logged with source: 'owner', same as a manual
                        // swap, so subSource can't distinguish them on its
                        // own).
                        const isStandby = isSub && !!s.current_sub_reason?.startsWith('Standby activated');
                        return {
                            sleeperPlayerId: s.sleeper_player_id!,
                            playerName: s.player_name,
                            playerPosition: s.player_position,
                            points: 0,
                            team: s.player_team,
                            isSub,
                            subSource: isSub ? s.current_sub_source : null,
                            originalPlayerName: isSub ? s.current_sub_original_name : null,
                            isStandby
                        };
                    });
            });

            const rows = bonusResultsRes.data ?? [];
            const scoreRows = weeklyScoresRes.data ?? [];

            const resultByWeekAndTeam = new Map<string, typeof rows[number]>();
            for (const row of rows) {
                resultByWeekAndTeam.set(`${row.week}|${row.team_id}`, row);
            }

            // Real Main Award players who actually scored that week - captured
            // at write time, so this stays accurate even after a later swap.
            // isSub/subSource/originalPlayerName/isStandby now come straight
            // off weekly_scores' own sub_source/sub_original_name/sub_reason
            // columns (see 034-weekly-scores-sub-info.sql) - previously these
            // were never set at all for a played week, since weekly_scores
            // carried nothing but raw points and player identity, meaning a
            // matchup card's Sub/Standby badge only ever worked for the
            // current, still-unplayed week.
            const playersByWeekAndTeam = new Map<string, MatchupPlayer[]>();
            for (const row of scoreRows) {
                const key = `${row.week}|${row.team_id}`;
                const list = playersByWeekAndTeam.get(key) || [];
                // Ignores rows whose reason isn't an actual substitution -
                // an initial pick, a pre-lock change, or an original
                // reclaiming his own slot. The automation and the
                // database both already strip these, so this only
                // matters if a row reaches the table some other way, but
                // a badge like "Auto-sub for JSN" on the original pick
                // himself is exactly what owners notice. Mirrors
                // substitution-reasons.js at the repo root.
                const isSub = !!row.sub_source
                    && row.sub_reason !== 'Owner set pick'
                    && row.sub_reason !== 'Owner changed pick before lock'
                    && !row.sub_reason?.startsWith('Reverted to original player');
                list.push({
                    sleeperPlayerId: row.sleeper_player_id,
                    playerName: row.player_name || 'Unknown player',
                    playerPosition: row.player_position || '',
                    points: Number(row.points),
                    team: null,
                    isSub,
                    subSource: isSub ? row.sub_source : null,
                    originalPlayerName: isSub ? row.sub_original_name : null,
                    isStandby: isSub && !!row.sub_reason?.startsWith('Standby activated')
                });
                playersByWeekAndTeam.set(key, list);
            }

            // Every scheduled week, 1 through the regular season's end - not
            // just played weeks. Unplayed weeks show the CURRENT duo picks
            // (no scores yet) instead of nothing.
            const byWeek = new Map<number, Matchup[]>();
            for (let week = 1; week <= REGULAR_SEASON_WEEKS; week++) {
                const scheduled = getScheduledMatchupsForWeek(teams, week);
                const weekMatchups: Matchup[] = scheduled.map(([teamIdA, teamIdB]) => {
                    const rowA = resultByWeekAndTeam.get(`${week}|${teamIdA}`);
                    const rowB = resultByWeekAndTeam.get(`${week}|${teamIdB}`);

                    if (!rowA || !rowB) {
                        return {
                            week,
                            played: false,
                            teamA: { teamId: teamIdA, teamName: teamNameById[teamIdA] || 'Unknown', score: 0, players: currentMainDuoByTeamId[teamIdA] || [] },
                            teamB: { teamId: teamIdB, teamName: teamNameById[teamIdB] || 'Unknown', score: 0, players: currentMainDuoByTeamId[teamIdB] || [] },
                            winnerTeamIds: [],
                            tier: null,
                            bonusPointsEach: 0,
                            isMatchupOfTheWeek: false,
                            teamAWinProbability: null,
                            isFinal: false,
                            outcomeFinal: false
                        };
                    }

                    const winnerTeamIds = rowA.outcome === 'tie'
                        ? [teamIdA, teamIdB]
                        : (rowA.outcome === 'win' ? [teamIdA] : [teamIdB]);

                    return {
                        week,
                        played: true,
                        teamA: { teamId: teamIdA, teamName: teamNameById[teamIdA] || 'Unknown', score: Number(rowA.team_score), players: playersByWeekAndTeam.get(`${week}|${teamIdA}`) || [] },
                        teamB: { teamId: teamIdB, teamName: teamNameById[teamIdB] || 'Unknown', score: Number(rowB.team_score), players: playersByWeekAndTeam.get(`${week}|${teamIdB}`) || [] },
                        winnerTeamIds,
                        tier: rowA.outcome === 'loss' ? rowB.tier : rowA.tier,
                        bonusPointsEach: rowA.outcome === 'loss' ? Number(rowB.bonus_points) : Number(rowA.bonus_points),
                        isMatchupOfTheWeek: false,
                        teamAWinProbability: null,
                        isFinal: !!rowA.is_final,
                        outcomeFinal: !!rowA.outcome_final
                    };
                });
                byWeek.set(week, weekMatchups);
            }

            // Matchup of the Week: for each week independently, find the
            // closest-scoring PLAYED matchup between two teams who were BOTH
            // in the top half of the league by their CUMULATIVE Main Award
            // total THROUGH that week - not current standings, so a past
            // week's pick stays accurate no matter how the season moves after.
            const cumulativeThroughWeek = (teamId: string, week: number): number =>
                scoreRows
                    .filter(r => r.team_id === teamId && r.week <= week)
                    .reduce((sum, r) => sum + Number(r.points), 0);

            const halfCount = Math.floor(teams.length / 2);
            for (let week = 1; week <= REGULAR_SEASON_WEEKS; week++) {
                const totalsThisWeek = teams
                    .map(t => ({ teamId: t.id, total: cumulativeThroughWeek(t.id, week) }))
                    .sort((a, b) => b.total - a.total);
                const topHalfIds = new Set(totalsThisWeek.slice(0, halfCount).map(t => t.teamId));

                const weekMatchups = byWeek.get(week) || [];
                const candidates = weekMatchups.filter(m =>
                    m.played && topHalfIds.has(m.teamA.teamId) && topHalfIds.has(m.teamB.teamId)
                );
                if (candidates.length === 0) continue;

                const closest = candidates.reduce((best, m) => {
                    const gap = Math.abs(m.teamA.score - m.teamB.score);
                    const bestGap = Math.abs(best.teamA.score - best.teamB.score);
                    return gap < bestGap ? m : best;
                });
                closest.isMatchupOfTheWeek = true;
            }

            // Win probability - computed strictly from each team's scoring
            // history BEFORE the matchup's own week (a genuine prediction,
            // not hindsight), plus a league-wide pool (also strictly before
            // that week) used as a fallback for teams with too little of
            // their own data yet to trust. See lib/winProbability.ts for the
            // actual math and its own verification.
            const weeklyTotalByTeamAndWeek = new Map<string, number>();
            for (const row of scoreRows) {
                const key = `${row.team_id}|${row.week}`;
                weeklyTotalByTeamAndWeek.set(key, (weeklyTotalByTeamAndWeek.get(key) || 0) + Number(row.points));
            }

            const getWeeklyTotalsBeforeWeek = (teamId: string, week: number): number[] => {
                const totals: number[] = [];
                for (let w = 1; w < week; w++) {
                    const val = weeklyTotalByTeamAndWeek.get(`${teamId}|${w}`);
                    if (val !== undefined) totals.push(val);
                }
                return totals;
            };

            const computeLeagueWideStatsBeforeWeek = (week: number): { mean: number | null; stdev: number | null } => {
                const allValues: number[] = [];
                for (const t of teams) {
                    for (let w = 1; w < week; w++) {
                        const val = weeklyTotalByTeamAndWeek.get(`${t.id}|${w}`);
                        if (val !== undefined) allValues.push(val);
                    }
                }
                if (allValues.length === 0) return { mean: null, stdev: null };
                const mean = allValues.reduce((a, b) => a + b, 0) / allValues.length;
                if (allValues.length < 2) return { mean, stdev: null };
                const variance = allValues.reduce((s, x) => s + (x - mean) ** 2, 0) / (allValues.length - 1);
                return { mean, stdev: Math.sqrt(variance) };
            };

            for (let week = 1; week <= REGULAR_SEASON_WEEKS; week++) {
                const weekMatchups = byWeek.get(week) || [];
                if (weekMatchups.length === 0) continue;

                const league = computeLeagueWideStatsBeforeWeek(week);
                for (const m of weekMatchups) {
                    const statsA = computeTeamStats(getWeeklyTotalsBeforeWeek(m.teamA.teamId, week), league.mean, league.stdev);
                    const statsB = computeTeamStats(getWeeklyTotalsBeforeWeek(m.teamB.teamId, week), league.mean, league.stdev);
                    m.teamAWinProbability = computeWinProbability(statsA, statsB);
                }
            }

            const bonusTotals = new Map<string, number>();
            const records = new Map<string, { wins: number; losses: number; ties: number }>();
            for (const t of teams) {
                bonusTotals.set(t.id, 0);
                records.set(t.id, { wins: 0, losses: 0, ties: 0 });
            }
            for (const row of rows) {
                // Bonus points genuinely aren't stable until the whole
                // week's matchups are done - tiers rank all of them
                // against each other in one shared sort, so a still-
                // pending matchup elsewhere could still reshuffle this
                // team's tier and bonus amount. This gate intentionally
                // stays on is_final, matching standard fantasy convention
                // (official after the week's last game).
                if (row.is_final) {
                    bonusTotals.set(row.team_id, (bonusTotals.get(row.team_id) || 0) + Number(row.bonus_points));
                }

                // The W-L-T record, in contrast, only needs THIS
                // matchup's own winner to be decided - independent of the
                // rest of the week. Confirmed as a real reported case:
                // gating this on is_final too forced every matchup's
                // record to wait on the week's single slowest game, even
                // though most winners were already known hours earlier.
                if (!row.outcome_final) continue;
                const rec = records.get(row.team_id) || { wins: 0, losses: 0, ties: 0 };
                if (row.outcome === 'win') rec.wins++;
                else if (row.outcome === 'loss') rec.losses++;
                else rec.ties++;
                records.set(row.team_id, rec);
            }

            const rankings: SeasonBonusRanking[] = [...bonusTotals.entries()]
                .map(([teamId, totalBonus]) => ({
                    teamId,
                    teamName: teamNameById[teamId] || 'Unknown',
                    totalBonus,
                    ...(records.get(teamId) || { wins: 0, losses: 0, ties: 0 })
                }))
                .sort((a, b) => b.totalBonus - a.totalBonus)
                .map((r, i) => ({ ...r, rank: i + 1 }));

            if (!cancelled) {
                setMatchupsByWeek(byWeek);
                setSeasonRankings(rankings);
                // The later of the newest week with score rows and the
                // calendar week (Wednesday noon ET) - so Showdown's own
                // rollover happens at the same moment as the rest of the
                // app, not whenever the automation first writes rows.
                setCurrentWeek(Math.max(getCurrentWeek(), scoreRows.reduce((max, r) => Math.max(max, Number(r.week)), 0)));
                setLoading(false);
            }
        }

        load();
        // Poll while this tab is open - see LIVE_SCORE_POLL_INTERVAL_MS.
        const intervalId = setInterval(load, LIVE_SCORE_POLL_INTERVAL_MS);
        return () => { cancelled = true; clearInterval(intervalId); };
    }, [teamsWithDuos]);

    function getHeadToHead(teamIdA: string, teamIdB: string): HeadToHeadRecord {
        let wins = 0, losses = 0, ties = 0;
        for (const matchups of matchupsByWeek.values()) {
            for (const m of matchups) {
                if (!m.played) continue;
                const involvesBoth = (m.teamA.teamId === teamIdA && m.teamB.teamId === teamIdB) ||
                    (m.teamA.teamId === teamIdB && m.teamB.teamId === teamIdA);
                if (!involvesBoth) continue;

                if (m.winnerTeamIds.length === 2) ties++;
                else if (m.winnerTeamIds[0] === teamIdA) wins++;
                else losses++;
            }
        }
        return { wins, losses, ties };
    }

    function getUpcomingMatchup(teamId: string, reviewedThroughWeek = 0): Matchup | null {
        for (let week = 1; week <= REGULAR_SEASON_WEEKS; week++) {
            const matchups = matchupsByWeek.get(week) || [];
            const mine = matchups.find(m => m.teamA.teamId === teamId || m.teamB.teamId === teamId);
            if (!mine) continue;

            // A week is left behind only when the season has moved to the
            // next week, or the WHOLE week is final and this device has
            // already shown the owner that result. isFinal, not
            // outcomeFinal: an owner's own matchup is decided as soon as
            // their four players finish (often Sunday afternoon), and
            // advancing on that sent them to next week while other
            // matchups were still live and their own bonus tier could
            // still change - confirmed as a real reported issue, several
            // weeks running.
            const weekHasRolledOver = currentWeek > week;
            const ownerHasReviewed = mine.isFinal && week <= reviewedThroughWeek;
            if (!weekHasRolledOver && !ownerHasReviewed) return mine;
        }
        return null;
    }

    const weeksAvailable = Array.from({ length: REGULAR_SEASON_WEEKS }, (_, i) => i + 1);

    return { matchupsByWeek, weeksAvailable, seasonRankings, loading, error, getHeadToHead, getUpcomingMatchup, currentWeek };
}
