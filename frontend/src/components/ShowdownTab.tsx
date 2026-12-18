import { useState, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { useBonusResults } from '../hooks/useBonusResults';
import { useWeeklyRecap } from '../hooks/useWeeklyRecap';
import { usePredictions } from '../hooks/usePredictions';
import { useTaunts } from '../hooks/useTaunts';
import { duoNameKey } from '../hooks/useDuoNames';
import { PredictionWidget } from './PredictionWidget';
import { PredictionStandings } from './PredictionStandings';
import { TauntBox } from './TauntBox';
import { PlayerGameInfo } from './PlayerGameInfo';
import type { TeamWithDuos, NFLGameInfo } from '../types';
import { REGULAR_SEASON_WEEKS } from '../lib/bonusSchedule';

// The owner's own answer to "ready to move on to next week?" - the only
// thing that moves Showdown off a week before the season's Wednesday
// rollover. A new key rather than the old 'brownbell:showdown-reviewed:'
// one: that was written automatically the moment the owner's own matchup
// was decided, so honoring those marks would skip a week nobody chose to
// leave.
const REVIEWED_KEY_PREFIX = 'brownbell:showdown-moved-on:';
// "Stay on this week" only holds for the current visit (sessionStorage),
// so the question comes back the next time the app is opened.
const STAY_KEY_PREFIX = 'brownbell:showdown-stay:';

function readStayChoice(teamId: string, week: number): boolean {
    try {
        return window.sessionStorage.getItem(STAY_KEY_PREFIX + teamId) === String(week);
    } catch {
        return false;
    }
}

function writeStayChoice(teamId: string, week: number) {
    try {
        window.sessionStorage.setItem(STAY_KEY_PREFIX + teamId, String(week));
    } catch {
        // Storage unavailable: the prompt just shows again on this visit.
    }
}

// Highest week this team's owner has chosen, on this device, to move on from.
function readReviewedThroughWeek(teamId: string | null | undefined): number {
    if (!teamId) return 0;
    try {
        const n = Number(window.localStorage.getItem(REVIEWED_KEY_PREFIX + teamId) || 0);
        return Number.isFinite(n) ? n : 0;
    } catch {
        return 0;
    }
}

function writeReviewedThroughWeek(teamId: string, week: number) {
    try {
        if (week > readReviewedThroughWeek(teamId)) {
            window.localStorage.setItem(REVIEWED_KEY_PREFIX + teamId, String(week));
        }
    } catch {
        // Storage unavailable: the tab just won't advance early on this device.
    }
}

interface ShowdownTabProps {
    teams: TeamWithDuos[];
    myTeamId?: string | null;
    /** Required to actually submit a prediction - voting requires being
     * logged into a claimed team. */
    deviceToken?: string | null;
    /** Jumps to the bonus rules section of the Rules tab. */
    onLearnMore?: () => void;
    /** Matchups are always about the Main Award duo specifically. */
    duoNames?: Map<string, string>;
    /** Looks up an NFL team's next game info (opponent, kickoff time) for
     * the currently-displayed week - shown next to each player. */
    getGameInfo?: (nflTeam: string | null) => NFLGameInfo | undefined;
    /** Seeds which sub-view and week this opens on - used by the
     * #/predictions/<week> deep link (see App.tsx), so the recap page's
     * "Vote for next week" CTA lands directly on that week's prediction
     * voting rather than always opening on Matchups regardless. */
    initialView?: 'matchups' | 'season' | 'recap' | 'predictions';
    initialWeek?: number;
}

function PillToggle<T extends string>({ options, value, onChange }: { options: { id: T; label: string }[]; value: T; onChange: (v: T) => void }) {
    return (
        <div className="inline-flex rounded border border-panel-line p-0.5">
            {options.map(opt => (
                <button
                    key={opt.id}
                    onClick={() => onChange(opt.id)}
                    className={`rounded px-3 py-1 font-mono text-xs uppercase tracking-widest transition-colors ${
                        value === opt.id ? 'bg-bell text-field' : 'text-chalk-dim'
                    }`}
                >
                    {opt.label}
                </button>
            ))}
        </div>
    );
}

interface MatchupSideProps {
    team: { teamId: string; teamName: string; score: number; players: { sleeperPlayerId: string; playerName: string; playerPosition: string; points: number; team: string | null; isSub?: boolean; subSource?: 'owner' | 'auto' | 'admin' | null; originalPlayerName?: string | null; isStandby?: boolean }[] };
    isMe: boolean;
    isWinner: boolean;
    align: 'left' | 'right';
    name?: string;
    /** Only set once this matchup's own outcome is genuinely decided
     * (outcomeFinal) - distinct from isWinner above, which reflects
     * whoever's currently leading live and can still flip before the
     * matchup actually concludes. Renders a small, explicit W/L/T badge,
     * since a real report showed the existing bold-vs-dimmed styling
     * alone wasn't a clear enough signal that a result was actually
     * locked in versus just presently ahead. */
    outcome?: 'win' | 'loss' | 'tie' | null;
    /** Looks up an NFL team's next game info (opponent, kickoff time) for
     * the currently-displayed week - only ever has anything to show for
     * the current/upcoming week's live picks, since a "next game" for an
     * already-played week doesn't mean anything (see MatchupPlayer.team). */
    getGameInfo?: (nflTeam: string | null) => NFLGameInfo | undefined;
}

const OUTCOME_BADGE_STYLES: Record<'win' | 'loss' | 'tie', string> = {
    win: 'bg-bell/20 text-bell',
    loss: 'bg-brick/20 text-brick',
    tie: 'bg-panel-line text-chalk-dim'
};

function MatchupSide({ team, isMe, isWinner, align, name, outcome, getGameInfo }: MatchupSideProps) {
    const alignClass = align === 'right' ? 'items-end text-right' : 'items-start text-left';
    return (
        <div className={`flex min-w-0 flex-col ${alignClass}`}>
            <p className={`truncate font-body text-sm font-semibold ${isWinner ? 'text-chalk' : 'text-chalk-dim'}`}>
                {team.teamName}
                {isMe && <span className="ml-1 text-xs text-bell">(You)</span>}
                {outcome && (
                    <span className={`ml-1.5 rounded px-1 py-0.5 align-middle font-mono text-[9px] font-bold uppercase tracking-wide ${OUTCOME_BADGE_STYLES[outcome]}`}>
                        {outcome === 'win' ? 'W' : outcome === 'loss' ? 'L' : 'T'}
                    </span>
                )}
            </p>
            {name && <p className="truncate font-body text-xs italic text-chalk-dim">&ldquo;{name}&rdquo;</p>}
            <div className="mt-1 space-y-0.5">
                {team.players.map(p => (
                    <div key={p.sleeperPlayerId} className="font-mono text-[11px] text-chalk-dim">
                        <p>
                            {p.playerName} ({p.playerPosition}) <span className="text-chalk">{p.points.toFixed(1)}</span>
                            {p.isSub && (
                                <span className="ml-1 rounded bg-panel-line px-1 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-chalk-dim">
                                    {p.isStandby ? 'Standby' : p.subSource === 'auto' ? 'Auto-sub' : 'Sub'}
                                </span>
                            )}
                        </p>
                        {p.isSub && p.originalPlayerName && (
                            <p className="text-[9px] text-chalk-dim">for {p.originalPlayerName}</p>
                        )}
                        <PlayerGameInfo gameInfo={getGameInfo?.(p.team)} />
                    </div>
                ))}
            </div>
            <p className={`mt-1.5 font-mono text-xl font-bold ${isWinner ? 'text-chalk' : 'text-chalk-dim'}`}>
                {team.score.toFixed(1)}
            </p>
        </div>
    );
}

function RecapCard({ title, children }: { title: string; children: ReactNode }) {
    return (
        <div className="rounded-lg border border-panel-line bg-panel p-3">
            <p className="font-mono text-[10px] font-semibold uppercase tracking-widest text-bell">{title}</p>
            <div className="mt-1 font-body text-sm text-chalk">{children}</div>
        </div>
    );
}

function WeeklyRecapSection({ teams, week }: { teams: TeamWithDuos[]; week: number }) {
    const { recap, loading, error } = useWeeklyRecap(teams, week);

    if (loading) return <p className="font-body text-sm text-chalk-dim">Loading recap&hellip;</p>;
    if (error) return <p className="font-body text-sm text-chalk-dim">Couldn&rsquo;t load recap: {error}</p>;
    if (!recap) return null;

    if (!recap.weekIsFinal) {
        return (
            <div className="rounded border border-dashed border-panel-line px-4 py-6 text-center">
                <p className="font-body text-sm text-chalk-dim">
                    Week {week} isn&rsquo;t final yet &mdash; the recap fills in once every game for the week has wrapped up.
                </p>
            </div>
        );
    }

    return (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <RecapCard title="Upset of the Week">
                {recap.upsetOfWeek ? (
                    <>
                        <span className="font-semibold">{recap.upsetOfWeek.teamName}</span> knocked off{' '}
                        <span className="font-semibold">{recap.upsetOfWeek.opponent.teamName}</span>, overcoming a{' '}
                        {recap.upsetOfWeek.cumulativeGapBeaten.toFixed(1)}-point season gap to do it.
                    </>
                ) : <span className="text-chalk-dim">No upsets this week &mdash; chalk held.</span>}
            </RecapCard>

            <RecapCard title="Most Dominant">
                {recap.mostDominant ? (
                    <>
                        <span className="font-semibold">{recap.mostDominant.teamName}</span> demolished{' '}
                        <span className="font-semibold">{recap.mostDominant.opponent.teamName}</span> by{' '}
                        {recap.mostDominant.margin.toFixed(1)} points.
                    </>
                ) : <span className="text-chalk-dim">No matchups played yet this week.</span>}
            </RecapCard>

            <RecapCard title="Closest Call">
                {recap.closestCall ? (
                    <>
                        <span className="font-semibold">{recap.closestCall.teamA.teamName}</span> ({recap.closestCall.teamA.score.toFixed(1)}) vs{' '}
                        <span className="font-semibold">{recap.closestCall.teamB.teamName}</span> ({recap.closestCall.teamB.score.toFixed(1)})
                        &mdash; decided by just {recap.closestCall.margin.toFixed(1)} points.
                    </>
                ) : <span className="text-chalk-dim">No matchups played yet this week.</span>}
            </RecapCard>

            <RecapCard title="Next Up Spotlight">
                {recap.nextUpSpotlight ? (
                    <>
                        <span className="font-semibold">{recap.nextUpSpotlight.teamName}</span>&rsquo;s Next Up duo led the pack with{' '}
                        {recap.nextUpSpotlight.points.toFixed(1)} points.
                    </>
                ) : <span className="text-chalk-dim">No Next Up scores yet this week.</span>}
            </RecapCard>

            <RecapCard title="Most Improved">
                {recap.mostImproved ? (
                    <>
                        <span className="font-semibold">{recap.mostImproved.teamName}</span> jumped{' '}
                        {recap.mostImproved.swing.toFixed(1)} points from last week.
                    </>
                ) : <span className="text-chalk-dim">{week === 1 ? 'Nothing to compare yet - it\u2019s week 1.' : 'Not enough data yet.'}</span>}
            </RecapCard>

            <RecapCard title="Most Disappointing">
                {recap.mostDisappointing ? (
                    <>
                        <span className="font-semibold">{recap.mostDisappointing.teamName}</span> fell{' '}
                        {Math.abs(recap.mostDisappointing.swing).toFixed(1)} points from last week.
                    </>
                ) : <span className="text-chalk-dim">{week === 1 ? 'Nothing to compare yet - it\u2019s week 1.' : 'Not enough data yet.'}</span>}
            </RecapCard>

            {recap.byeWeekCasualties.length > 0 && (
                <div className="sm:col-span-2">
                    <RecapCard title="Bye Week Casualties">
                        <ul className="space-y-1">
                            {recap.byeWeekCasualties.map(c => (
                                <li key={c.teamId}>
                                    <span className="font-semibold">{c.teamName}</span> lost while{' '}
                                    <span className="font-semibold">{c.byedPlayerName}</span> was on bye.
                                </li>
                            ))}
                        </ul>
                    </RecapCard>
                </div>
            )}
        </div>
    );
}

export function ShowdownTab({ teams, myTeamId, deviceToken, onLearnMore, duoNames, getGameInfo, initialView, initialWeek }: ShowdownTabProps) {
    const { matchupsByWeek, weeksAvailable, seasonRankings, loading, error, getHeadToHead, getUpcomingMatchup, currentWeek } = useBonusResults(teams);
    const [reviewedThroughWeek, setReviewedThroughWeek] = useState(() => readReviewedThroughWeek(myTeamId));
    const [stayedOnWeek, setStayedOnWeek] = useState<number | null>(null);
    useEffect(() => {
        setReviewedThroughWeek(readReviewedThroughWeek(myTeamId));
        setStayedOnWeek(null);
    }, [myTeamId]);
    const predictions = usePredictions(teams.map(t => t.team), matchupsByWeek);
    const taunts = useTaunts();
    const [view, setView] = useState<'matchups' | 'season' | 'recap' | 'predictions'>(() => initialView ?? 'matchups');
    const [selectedWeek, setSelectedWeek] = useState<number | null>(() => initialWeek ?? null);
    // Tracks whether the CURRENT selectedWeek came from an explicit choice
    // (the dropdown, or a deep link like the recap's "Vote for next week"
    // CTA) rather than the auto-pick effect below. A real reported bug:
    // once auto-pick ever set a week, it never looked again, so Showdown
    // kept showing a stale week forever even as the season moved on and
    // the Teams tab/header correctly advanced. Guarding on this instead
    // of on selectedWeek !== null lets auto-pick keep following the
    // actual current/upcoming week over time, while still respecting a
    // week the person (or a link) chose on purpose.
    const weekWasExplicitlyChosen = useRef(initialWeek !== undefined);
    const [predictionError, setPredictionError] = useState<string | null>(null);
    const [tauntError, setTauntError] = useState<string | null>(null);
    const canVote = !!myTeamId && !!deviceToken;
    const teamsById = new Map(teams.map(t => [t.team.id, t.team]));

    async function handlePick(week: number, teamAId: string, teamBId: string, pickedTeamId: string) {
        if (!myTeamId || !deviceToken) return;
        setPredictionError(null);
        const result = await predictions.submitPrediction(myTeamId, deviceToken, week, teamAId, teamBId, pickedTeamId);
        if (!result.success) setPredictionError(result.error || 'Could not save your prediction.');
    }

    async function handleSendTaunt(week: number, opponentTeamId: string, emoji: string) {
        if (!myTeamId || !deviceToken) return;
        setTauntError(null);
        const result = await taunts.sendTaunt(myTeamId, deviceToken, week, opponentTeamId, emoji);
        if (!result.success) setTauntError(result.error || 'Could not send taunt.');
    }

    useEffect(() => {
        if (weekWasExplicitlyChosen.current || weeksAvailable.length === 0) return;
        if (myTeamId) {
            const upcoming = getUpcomingMatchup(myTeamId, reviewedThroughWeek);
            if (upcoming) {
                setSelectedWeek(upcoming.week);
                return;
            }
        }
        // No team, or nothing found: default to the current week, not Week 1.
        setSelectedWeek(Math.min(currentWeek, weeksAvailable[weeksAvailable.length - 1]));
    }, [weeksAvailable, myTeamId, getUpcomingMatchup, reviewedThroughWeek, currentWeek]);

    if (loading) {
        return <p className="font-body text-sm text-chalk-dim">Loading showdown&hellip;</p>;
    }

    if (error) {
        return (
            <div className="rounded border border-brick/50 bg-brick/10 px-4 py-3">
                <p className="font-body text-sm text-chalk">Couldn&rsquo;t load results: {error}</p>
            </div>
        );
    }

    const myUpcoming = myTeamId ? getUpcomingMatchup(myTeamId, reviewedThroughWeek) : null;

    // Showdown never leaves a week on its own before the season's
    // Wednesday rollover. Once the whole week is final (every matchup
    // done, bonus tiers settled) the owner is ASKED whether to move on -
    // previously it advanced automatically as soon as their own result
    // had been shown, which sent owners to next week while this one was
    // still being played, and without any say in it.
    const finishedWeek = myUpcoming?.isFinal ? myUpcoming.week : null;
    const nextWeek = finishedWeek !== null && weeksAvailable.includes(finishedWeek + 1) ? finishedWeek + 1 : null;
    const showMoveOnPrompt = !!myTeamId && finishedWeek !== null && nextWeek !== null
        && stayedOnWeek !== finishedWeek && !readStayChoice(myTeamId, finishedWeek);

    function handleMoveOn() {
        if (!myTeamId || finishedWeek === null) return;
        writeReviewedThroughWeek(myTeamId, finishedWeek);
        // Back to following the auto-pick, which now lands on next week.
        weekWasExplicitlyChosen.current = false;
        setReviewedThroughWeek(finishedWeek);
    }

    function handleStay() {
        if (!myTeamId || finishedWeek === null) return;
        writeStayChoice(myTeamId, finishedWeek);
        setStayedOnWeek(finishedWeek);
    }
    const myOpponentId = myUpcoming
        ? (myUpcoming.teamA.teamId === myTeamId ? myUpcoming.teamB.teamId : myUpcoming.teamA.teamId)
        : null;
    const myOpponentName = myUpcoming
        ? (myUpcoming.teamA.teamId === myTeamId ? myUpcoming.teamB.teamName : myUpcoming.teamA.teamName)
        : null;
    const myOpponentDuoName = myOpponentId ? duoNames?.get(duoNameKey(myOpponentId, 'main')) : undefined;
    const myHeadToHead = myTeamId && myOpponentId ? getHeadToHead(myTeamId, myOpponentId) : null;

    return (
        <div>
            <div className="mb-4 rounded-lg border border-panel-line bg-panel/60 px-4 py-3">
                <p className="font-body text-sm text-chalk-dim">
                    Every week your Brown Bell duo faces off against another team&rsquo;s. Win, and you&rsquo;re in
                    the running for a bonus &mdash; the closer your combined score is to the top among that
                    week&rsquo;s winners, the bigger the bonus.
                    {onLearnMore && (
                        <>
                            {' '}
                            <button onClick={onLearnMore} className="text-bell underline underline-offset-2">
                                Full rules &rarr;
                            </button>
                        </>
                    )}
                </p>
            </div>

            {currentWeek > REGULAR_SEASON_WEEKS && (
                <div className="mb-4 rounded-lg border border-bell/50 bg-bell/10 p-4">
                    <p className="font-body text-sm text-chalk">
                        Showdown ended after Week {REGULAR_SEASON_WEEKS}, the last week of the regular season.
                    </p>
                    <p className="mt-1 font-body text-xs text-chalk-dim">
                        There are no new matchups. Week {REGULAR_SEASON_WEEKS} below is the final one. Check Season
                        for the final bonus standings. Your Brown Bell, Next Up and Boom scores keep counting on
                        the Teams tab.
                    </p>
                </div>
            )}

            {showMoveOnPrompt && (
                <div className="mb-4 rounded-lg border border-bell/50 bg-bell/10 p-4">
                    <p className="font-body text-sm text-chalk">
                        Week {finishedWeek} is final. Ready to move on to Week {nextWeek}?
                    </p>
                    <p className="mt-1 font-body text-xs text-chalk-dim">
                        Showdown switches to Week {nextWeek} on its own on Wednesday either way.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                        <button onClick={handleMoveOn} className="rounded bg-bell px-3 py-1.5 font-mono text-xs font-semibold uppercase tracking-widest text-field">
                            Go to Week {nextWeek}
                        </button>
                        <button onClick={handleStay} className="rounded border border-panel-line px-3 py-1.5 font-mono text-xs font-semibold uppercase tracking-widest text-chalk-dim">
                            Stay on Week {finishedWeek}
                        </button>
                    </div>
                </div>
            )}

            {myUpcoming && myOpponentName && myHeadToHead && (
                <div className="mb-4 rounded-lg border border-bell/50 bg-bell/10 p-4">
                    <p className="font-mono text-xs uppercase tracking-widest text-bell">Your next matchup</p>
                    <p className="mt-1 font-body text-lg text-chalk">
                        Week {myUpcoming.week} vs <span className="font-semibold">{myOpponentName}</span>
                        {myOpponentDuoName && <span className="ml-1.5 text-sm italic text-chalk-dim">&ldquo;{myOpponentDuoName}&rdquo;</span>}
                    </p>
                    <p className="mt-1 font-mono text-xs text-chalk-dim">
                        All-time vs {myOpponentName}: {myHeadToHead.wins}-{myHeadToHead.losses}-{myHeadToHead.ties}
                    </p>
                </div>
            )}

            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                <PillToggle
                    options={[{ id: 'matchups', label: 'Matchups' }, { id: 'season', label: 'Season' }, { id: 'recap', label: 'Recap' }, { id: 'predictions', label: 'Predictions' }]}
                    value={view}
                    onChange={setView}
                />
                {(view === 'matchups' || view === 'recap') && weeksAvailable.length > 0 && (
                    <select
                        value={selectedWeek ?? ''}
                        onChange={(e) => { weekWasExplicitlyChosen.current = true; setSelectedWeek(Number(e.target.value)); }}
                        className="rounded border border-panel-line bg-field px-3 py-1.5 font-mono text-sm text-chalk"
                    >
                        {weeksAvailable.map(w => (
                            <option key={w} value={w}>Week {w}</option>
                        ))}
                    </select>
                )}
            </div>

            {view === 'matchups' && selectedWeek !== null && (
                <div className="space-y-2">
                    {(matchupsByWeek.get(selectedWeek) ?? []).map((m, i) => {
                        const aWins = m.winnerTeamIds.includes(m.teamA.teamId);
                        const bWins = m.winnerTeamIds.includes(m.teamB.teamId);
                        const involvesMe = m.teamA.teamId === myTeamId || m.teamB.teamId === myTeamId;
                        const aHighlight = !m.played || aWins;
                        const bHighlight = !m.played || bWins;
                        // Distinct from aHighlight/bHighlight above - those
                        // reflect whoever's currently leading live and can
                        // still flip. These are null (no badge shown) until
                        // outcomeFinal is genuinely true for this specific
                        // matchup, independent of the rest of the week.
                        const isTie = m.winnerTeamIds.length === 2;
                        const outcomeA = !m.outcomeFinal ? null : (isTie ? 'tie' as const : (aWins ? 'win' as const : 'loss' as const));
                        const outcomeB = !m.outcomeFinal ? null : (isTie ? 'tie' as const : (bWins ? 'win' as const : 'loss' as const));
                        const aName = duoNames?.get(duoNameKey(m.teamA.teamId, 'main'));
                        const bName = duoNames?.get(duoNameKey(m.teamB.teamId, 'main'));

                        const teamAWinPct = m.teamAWinProbability;
                        const teamBWinPct = teamAWinPct !== null ? 1 - teamAWinPct : null;
                        // The lower-probability side actually won - the "defied the
                        // odds" moment this whole feature exists to surface. Ties
                        // don't count as an upset either way.
                        const isUpset = m.played && m.isFinal && teamAWinPct !== null && m.winnerTeamIds.length === 1 && (
                            (aWins && teamAWinPct < 0.5) || (bWins && (teamBWinPct as number) < 0.5)
                        );

                        return (
                            <div
                                key={i}
                                className={`relative overflow-hidden rounded-lg border p-3 ${
                                    m.isMatchupOfTheWeek
                                        ? 'border-bell bg-bell/10 shadow-[0_0_0_1px_theme(colors.bell)]'
                                        : `border-panel-line ${involvesMe ? 'bg-bell/10' : 'bg-panel'}`
                                }`}
                            >
                                {/* Each side's background spans the FULL card
                                    height, not just the player-list area above -
                                    it needs to sit behind the shared status line
                                    and prediction widget too, split down the
                                    middle where the two teams' halves meet. */}
                                {teamsById.get(m.teamA.teamId)?.background_image_url && (
                                    <div
                                        className="absolute inset-y-0 left-0 w-1/2"
                                        style={{
                                            backgroundImage: `url(${teamsById.get(m.teamA.teamId)!.background_image_url})`,
                                            backgroundSize: 'cover',
                                            backgroundPosition: 'center',
                                            opacity: teamsById.get(m.teamA.teamId)!.background_opacity
                                        }}
                                        aria-hidden="true"
                                    />
                                )}
                                {teamsById.get(m.teamB.teamId)?.background_image_url && (
                                    <div
                                        className="absolute inset-y-0 right-0 w-1/2"
                                        style={{
                                            backgroundImage: `url(${teamsById.get(m.teamB.teamId)!.background_image_url})`,
                                            backgroundSize: 'cover',
                                            backgroundPosition: 'center',
                                            opacity: teamsById.get(m.teamB.teamId)!.background_opacity
                                        }}
                                        aria-hidden="true"
                                    />
                                )}
                                {/* Same fixed readability scrim as TeamCard, covering
                                    the whole card regardless of either side's chosen
                                    opacity - independent scrims per half would leave
                                    a visible seam right where the two meet. Strengthened
                                    from 70% to 85% after a real report that light/busy
                                    background images (e.g. a light-colored graphic)
                                    left team names and player text hard to read even
                                    with the scrim active. */}
                                {(teamsById.get(m.teamA.teamId)?.background_image_url || teamsById.get(m.teamB.teamId)?.background_image_url) && (
                                    <div className="absolute inset-0 bg-panel/85" aria-hidden="true" />
                                )}
                                <div className={`relative z-10 ${(teamsById.get(m.teamA.teamId)?.background_image_url || teamsById.get(m.teamB.teamId)?.background_image_url) ? 'drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]' : ''}`}>
                                {m.isMatchupOfTheWeek && (
                                    <p className="mb-2 font-mono text-[10px] font-semibold uppercase tracking-widest text-bell">
                                        &#9733; Matchup of the Week
                                    </p>
                                )}
                                {isUpset && (
                                    <p className="mb-2 font-mono text-[10px] font-semibold uppercase tracking-widest text-brick">
                                        &#9889; Upset
                                    </p>
                                )}
                                <div className="grid grid-cols-[1fr_auto_1fr] items-start gap-2">
                                    <MatchupSide
                                        team={m.teamA}
                                        isMe={m.teamA.teamId === myTeamId}
                                        isWinner={aHighlight}
                                        outcome={outcomeA}
                                        align="left"
                                        name={aName}
                                        getGameInfo={getGameInfo}
                                    />
                                    <div className="flex flex-col items-center pt-1">
                                        <span className="rounded-full border border-panel-line bg-field px-2 py-1 font-mono text-[10px] font-bold text-chalk-dim">
                                            VS
                                        </span>
                                        {teamAWinPct !== null && teamBWinPct !== null && (
                                            <span className="mt-1 whitespace-nowrap font-mono text-[10px] text-chalk-dim">
                                                {Math.round(teamAWinPct * 100)}%-{Math.round(teamBWinPct * 100)}%
                                            </span>
                                        )}
                                    </div>
                                    <MatchupSide
                                        team={m.teamB}
                                        isMe={m.teamB.teamId === myTeamId}
                                        isWinner={bHighlight}
                                        outcome={outcomeB}
                                        align="right"
                                        name={bName}
                                        getGameInfo={getGameInfo}
                                    />
                                </div>
                                <p className="mt-2 font-mono text-xs uppercase tracking-widest text-bell">
                                    {!m.played
                                        ? 'Upcoming - not played yet'
                                        : m.winnerTeamIds.length === 2
                                            ? (m.isFinal
                                                ? `Final - Tier ${m.tier} split, +${m.bonusPointsEach.toFixed(2)} each`
                                                : `Live - Tier ${m.tier} split so far, +${m.bonusPointsEach.toFixed(2)} each (not final)`)
                                            : (m.isFinal
                                                ? `Final - Tier ${m.tier} win, +${m.bonusPointsEach.toFixed(2)} bonus`
                                                : `Live - Tier ${m.tier} so far, +${m.bonusPointsEach.toFixed(2)} bonus (not final)`)}
                                </p>
                                <PredictionWidget
                                    teamAId={m.teamA.teamId}
                                    teamAName={aName || m.teamA.teamName}
                                    teamBId={m.teamB.teamId}
                                    teamBName={bName || m.teamB.teamName}
                                    currentPick={myTeamId ? predictions.getMyPrediction(myTeamId, m.week, m.teamA.teamId, m.teamB.teamId) : null}
                                    voteSplit={predictions.getVoteSplit(m.week, m.teamA.teamId, m.teamB.teamId)}
                                    locked={m.played}
                                    canVote={canVote}
                                    saving={predictions.saving}
                                    onPick={pickedTeamId => handlePick(m.week, m.teamA.teamId, m.teamB.teamId, pickedTeamId)}
                                />
                                {involvesMe && canVote && myTeamId && (
                                    <TauntBox
                                        taunts={taunts.getTauntsFor(m.week, m.teamA.teamId, m.teamB.teamId)}
                                        myTeamId={myTeamId}
                                        sending={taunts.sending}
                                        onSend={emoji => handleSendTaunt(m.week, m.teamA.teamId === myTeamId ? m.teamB.teamId : m.teamA.teamId, emoji)}
                                    />
                                )}
                                </div>
                            </div>
                        );
                    })}
                    {predictionError && (
                        <p className="rounded border border-brick/50 bg-brick/10 px-3 py-2 font-body text-sm text-chalk">
                            {predictionError}
                        </p>
                    )}
                    {tauntError && (
                        <p className="rounded border border-brick/50 bg-brick/10 px-3 py-2 font-body text-sm text-chalk">
                            {tauntError}
                        </p>
                    )}
                </div>
            )}

            {view === 'season' && (
                <div className="overflow-hidden rounded-lg border border-panel-line">
                    <table className="w-full">
                        <thead>
                            <tr className="border-b border-panel-line bg-panel">
                                <th className="px-3 py-2 text-left font-mono text-xs uppercase tracking-widest text-chalk-dim">#</th>
                                <th className="px-3 py-2 text-left font-mono text-xs uppercase tracking-widest text-chalk-dim">Team</th>
                                <th className="px-3 py-2 text-center font-mono text-xs uppercase tracking-widest text-chalk-dim">W-L-T</th>
                                <th className="px-3 py-2 text-right font-mono text-xs uppercase tracking-widest text-chalk-dim">Bonus</th>
                            </tr>
                        </thead>
                        <tbody>
                            {seasonRankings.map(row => {
                                const name = duoNames?.get(duoNameKey(row.teamId, 'main'));
                                return (
                                    <tr
                                        key={row.teamId}
                                        className={`border-b border-panel-line last:border-0 ${row.teamId === myTeamId ? 'bg-bell/10' : ''}`}
                                    >
                                        <td className="px-3 py-2 font-mono text-sm text-chalk-dim">{row.rank}</td>
                                        <td className="px-3 py-2 font-body text-sm text-chalk">
                                            {row.teamName}
                                            {name && <span className="ml-1.5 text-xs italic text-chalk-dim">&ldquo;{name}&rdquo;</span>}
                                            {row.teamId === myTeamId && <span className="ml-1.5 text-xs text-bell">(You)</span>}
                                        </td>
                                        <td className="px-3 py-2 text-center font-mono text-xs text-chalk-dim">
                                            {row.wins}-{row.losses}-{row.ties}
                                        </td>
                                        <td className="px-3 py-2 text-right font-mono text-sm font-semibold text-chalk">
                                            {row.totalBonus.toFixed(2)}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}

            {view === 'recap' && selectedWeek !== null && (
                <WeeklyRecapSection teams={teams} week={selectedWeek} />
            )}

            {view === 'predictions' && (
                <PredictionStandings blocks={predictions.blocks} />
            )}
        </div>
    );
}
