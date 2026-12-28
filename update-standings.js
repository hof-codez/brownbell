// update-standings.js - GitHub Actions automation script
const https = require('https');
const SupabaseDataLayer = require('./supabase-data-layer');
const { isRealSubstitutionReason } = require('./substitution-reasons');
const { computeTeamStats, computeWinProbability } = require('./win-probability');

class BrownBellAutomator {
    constructor(leagueId) {
        this.leagueId = leagueId;
        this.playersData = null;
        this.leagueData = null;
        this.cachedSchedule = {};
        this.dataLayer = new SupabaseDataLayer();

        // Populated from Supabase via loadKnownDuos() before any run - no hardcoded
        // team/player data lives in this file. See supabase-data-layer.js.
        this.knownDuos = { main: {}, nextup: {}, boom: {} };
        this.inactiveTeams = {};
        this.managerChanges = {};

        // Exclusion list: prevent auto-substitutions for specific scenarios
        this.substitutionExclusions = [];
    }

    async fetchJson(url) {
        return new Promise((resolve, reject) => {
            const options = {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (compatible; BrownBellAutomation/2.0; +https://github.com/hof-codez/brownbell)',
                    'Accept': 'application/json'
                }
            };
            https.get(url, options, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    try {
                        resolve(JSON.parse(data));
                    } catch (e) {
                        reject(e);
                    }
                });
            }).on('error', reject);
        });
    }

    // Same shape as fetchJson but returns the raw response body unparsed -
    // used for RotoWire's RSS feed (XML, not JSON).
    async fetchText(url) {
        return new Promise((resolve, reject) => {
            const options = {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (compatible; BrownBellAutomation/2.0; +https://github.com/hof-codez/brownbell)',
                    'Accept': 'application/xml'
                }
            };
            https.get(url, options, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => resolve(data));
            }).on('error', reject);
        });
    }

    // ESPN uses a couple of team abbreviations that differ from the ones used elsewhere in
    // this file (knownDuos, roster/player data, etc). Normalize here.
    static ESPN_ABBR_FIX = { WSH: 'WAS' };

    // Full 32-team list, in the same abbreviation convention used elsewhere in this file.
    // Used to detect byes explicitly, since ESPN's scoreboard simply omits a bye team
    // rather than listing them - a team missing from `events` is otherwise
    // indistinguishable from "the fetch failed."
    static ALL_NFL_TEAMS = [
        'ARI', 'ATL', 'BAL', 'BUF', 'CAR', 'CHI', 'CIN', 'CLE', 'DAL', 'DEN', 'DET', 'GB',
        'HOU', 'IND', 'JAX', 'KC', 'LV', 'LAC', 'LAR', 'MIA', 'MIN', 'NE', 'NO', 'NYG',
        'NYJ', 'PHI', 'PIT', 'SF', 'SEA', 'TB', 'TEN', 'WAS'
    ];

    async fetchNFLSchedule(week) {
        console.log(`Fetching NFL schedule for Week ${week}...`);

        try {
            const season = process.env.NFL_SEASON_YEAR || '2026';
            // ESPN's public scoreboard endpoint - structured JSON, kept live in sync with
            // actual broadcast schedule (flex moves, weather reschedules, etc), unlike the
            // old approach of regex-scraping the NFL.com operations page HTML, which was
            // fragile and hardcoded to a single season's page.
            const url = `https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?week=${week}&seasontype=2&year=${season}`;
            const data = await this.fetchJson(url);

            const weekSchedule = this.parseEspnSchedule(data);

            // Cache it for this run only (a fresh process runs on every checkpoint, so this
            // never goes stale across checkpoints - each run re-fetches live).
            this.cachedSchedule = this.cachedSchedule || {};
            this.cachedSchedule[week] = weekSchedule;

            console.log(`Successfully fetched schedule for Week ${week} - ${Object.keys(weekSchedule).length} teams`);

            // Persist to Supabase so the frontend can show "next game" info
            // for each player without ever calling ESPN directly - best
            // effort, logs its own errors internally rather than throwing,
            // so a save hiccup here never blocks the actual scoring run.
            await this.dataLayer.saveNFLSchedule(week, weekSchedule);

            return weekSchedule;

        } catch (error) {
            console.warn(`Failed to fetch NFL schedule: ${error.message}`);
            console.log('Falling back to manual schedule data');
            return null;
        }
    }

    parseEspnSchedule(espnData) {
        const schedule = {};
        const events = (espnData && espnData.events) || [];
        const teamsWithGames = new Set();

        for (const event of events) {
            const competition = event.competitions && event.competitions[0];
            if (!competition) continue;

            const gameDate = new Date(event.date); // ESPN returns ISO 8601 UTC already
            if (isNaN(gameDate.getTime())) continue;

            const competitors = competition.competitors || [];
            const teams = competitors
                .map(c => {
                    let abbr = c.team && c.team.abbreviation;
                    if (abbr && BrownBellAutomator.ESPN_ABBR_FIX[abbr]) {
                        abbr = BrownBellAutomator.ESPN_ABBR_FIX[abbr];
                    }
                    return abbr;
                })
                .filter(Boolean);

            if (teams.length !== 2) continue;

            const [team1, team2] = teams;
            const statusState = competition.status?.type?.state; // 'pre' | 'in' | 'post'
            const statusDetail = competition.status?.type?.shortDetail;

            // Venue country tells us if this is an international game (London, Berlin,
            // Sao Paulo, Madrid, etc) - live-derived instead of a hand-maintained list.
            const venue = competition.venue;
            const venueCountry = venue?.address?.country;
            const isInternational = !!venueCountry && !['USA', 'US', 'United States'].includes(venueCountry);
            const venueInfo = venue ? {
                name: venue.fullName,
                city: venue.address?.city,
                country: venueCountry || 'USA'
            } : null;

            const gameInfo = { date: gameDate, opponent: null, status: statusState, statusDetail, international: isInternational, venue: venueInfo };

            schedule[team1] = { ...gameInfo, opponent: team2 };
            schedule[team2] = { ...gameInfo, opponent: team1 };
            teamsWithGames.add(team1);
            teamsWithGames.add(team2);
        }

        // Any team not found in this week's events is on bye - mark it explicitly rather
        // than leaving it absent, which hasPlayerGameStarted() would otherwise mistake for
        // a failed fetch and fall back to a much cruder heuristic.
        for (const team of BrownBellAutomator.ALL_NFL_TEAMS) {
            if (!teamsWithGames.has(team)) {
                schedule[team] = { date: null, opponent: null, status: 'bye', statusDetail: 'BYE', international: false, venue: null };
            }
        }

        return schedule;
    }

    // RotoWire's free public RSS feed - the same underlying source Sleeper,
    // ESPN, and NFL.com themselves use for their own player-news features
    // (confirmed via RotoWire's own syndication page and their news team's
    // public statement that their feed is "synced on Sleeper, ESPN, Yahoo
    // and more"). Their own terms permit third-party display of this feed
    // provided a link back to RotoWire.com is included - see
    // ROTOWIRE_ATTRIBUTION_FOOTER below, always stored and shown alongside
    // the snippet, never stripped.
    static ROTOWIRE_NFL_NEWS_URL = 'https://www.rotowire.com/rss/news.php?sport=NFL';

    // Verified directly against a real fetch of RotoWire's depth chart
    // team selector - every slug below was seen in the actual page, not
    // guessed. Maps this app's Sleeper-style team abbreviations to
    // RotoWire's own slug for their per-team depth chart URL.
    static ROTOWIRE_TEAM_SLUGS = {
        ARI: 'arizona-cardinals-depth-chart-ari', ATL: 'atlanta-falcons-depth-chart-atl',
        BAL: 'baltimore-ravens-depth-chart-bal', BUF: 'buffalo-bills-depth-chart-buf',
        CAR: 'carolina-panthers-depth-chart-car', CHI: 'chicago-bears-depth-chart-chi',
        CIN: 'cincinnati-bengals-depth-chart-cin', CLE: 'cleveland-browns-depth-chart-cle',
        DAL: 'dallas-cowboys-depth-chart-dal', DEN: 'denver-broncos-depth-chart-den',
        DET: 'detroit-lions-depth-chart-det', GB: 'green-bay-packers-depth-chart-gb',
        HOU: 'houston-texans-depth-chart-hou', IND: 'indianapolis-colts-depth-chart-ind',
        JAX: 'jacksonville-jaguars-depth-chart-jax', KC: 'kansas-city-chiefs-depth-chart-kc',
        LAC: 'los-angeles-chargers-depth-chart-lac', LAR: 'los-angeles-rams-depth-chart-lar',
        LV: 'las-vegas-raiders-depth-chart-lv', MIA: 'miami-dolphins-depth-chart-mia',
        MIN: 'minnesota-vikings-depth-chart-min', NE: 'new-england-patriots-depth-chart-ne',
        NO: 'new-orleans-saints-depth-chart-no', NYG: 'new-york-giants-depth-chart-nyg',
        NYJ: 'new-york-jets-depth-chart-nyj', PHI: 'philadelphia-eagles-depth-chart-phi',
        PIT: 'pittsburgh-steelers-depth-chart-pit', SEA: 'seattle-seahawks-depth-chart-sea',
        SF: 'san-francisco-49ers-depth-chart-sf', TB: 'tampa-bay-buccaneers-depth-chart-tb',
        TEN: 'tennessee-titans-depth-chart-ten', WAS: 'washington-commanders-depth-chart-was'
    };

    // Discovers RotoWire URLs directly from each relevant NFL team's own
    // depth chart page, rather than waiting for a player to randomly
    // appear in the shared feed's tiny 5-item window - confirmed directly
    // that most players could otherwise go weeks without ever being
    // discovered that way. Only covers offensive skill positions
    // (QB/RB/WR/TE) - confirmed directly that RotoWire paywalls every
    // defensive position, even on this per-team page, so this does
    // nothing for Season of Boom's IDP players. Those still rely on the
    // shared-feed discovery path in fetchAndSavePlayerNews alone.
    async fetchAndSaveDepthChartLinks() {
        const relevantTeams = new Set();
        for (const awardType of ['main', 'nextup']) {
            for (const duo of Object.values(this.knownDuos[awardType] || {})) {
                for (const player of duo) {
                    const team = player?.sleeperId ? this.playersData[player.sleeperId]?.team : null;
                    if (team && BrownBellAutomator.ROTOWIRE_TEAM_SLUGS[team]) relevantTeams.add(team);
                }
            }
        }

        if (relevantTeams.size === 0) return;
        console.log(`Discovering RotoWire player links from ${relevantTeams.size} team depth chart(s)...`);

        const nameToSleeperPlayerId = this.buildNormalizedNameIndex();
        let totalDiscovered = 0;

        for (const team of relevantTeams) {
            const slug = BrownBellAutomator.ROTOWIRE_TEAM_SLUGS[team];
            try {
                const html = await this.fetchText(`https://www.rotowire.com/football/nfl-depth-charts/${slug}`);
                const links = this.parseRotowireDepthChartLinks(html, nameToSleeperPlayerId);
                if (links.length > 0) {
                    await this.dataLayer.saveRotowirePlayerLinks(links);
                    totalDiscovered += links.length;
                }
            } catch (error) {
                console.warn(`Failed to fetch/parse depth chart for ${team}: ${error.message}`);
            }
        }
        console.log(`Discovered ${totalDiscovered} RotoWire player link(s) from depth charts this run`);
    }

    // Extracts every [Player Name](rotowire-url) link from a team's depth
    // chart page and matches each to a Sleeper player by name. Anchored on
    // the "/football/player/" URL segment specifically, since that's the
    // one part of the link structure guaranteed to only ever point at an
    // actual player profile (as opposed to nav links, team links, etc.
    // elsewhere on the same page).
    parseRotowireDepthChartLinks(html, nameToSleeperPlayerId) {
        const linkPattern = /<a[^>]+href="(https:\/\/www\.rotowire\.com\/football\/player\/[^"]+)"[^>]*>([^<]+)<\/a>/g;
        const results = [];
        const seenIds = new Set();

        for (const match of html.matchAll(linkPattern)) {
            const url = match[1];
            const name = this.decodeXmlEntities(match[2]).trim();
            const sleeperPlayerId = nameToSleeperPlayerId.get(this.normalizePlayerName(name));
            if (!sleeperPlayerId || seenIds.has(sleeperPlayerId)) continue;
            seenIds.add(sleeperPlayerId);
            results.push({ sleeperPlayerId, rotowireUrl: url });
        }

        return results;
    }

    async fetchAndSavePlayerNews() {
        console.log('Fetching player news from RotoWire...');
        try {
            const xml = await this.fetchText(BrownBellAutomator.ROTOWIRE_NFL_NEWS_URL);
            const items = this.parseRotowireFeed(xml);
            console.log(`Fetched ${items.length} player news item(s) from RotoWire`);

            const nameToSleeperPlayerId = this.buildNormalizedNameIndex();
            let matched = 0;
            for (const item of items) {
                const sleeperPlayerId = nameToSleeperPlayerId.get(this.normalizePlayerName(item.playerName)) || null;
                if (sleeperPlayerId) matched++;
                item.sleeperPlayerId = sleeperPlayerId;
            }
            console.log(`Matched ${matched}/${items.length} news item(s) to a roster-able Sleeper player`);

            await this.dataLayer.savePlayerNews(items);

            // Every matched item's sourceUrl IS that player's RotoWire
            // profile page - opportunistically learn it here so
            // fetchAndSaveProfileNews can later fetch that page directly
            // for a much deeper history than this shared feed's small
            // rolling window ever shows. Never un-learned once discovered.
            await this.dataLayer.saveRotowirePlayerLinks(
                items.filter(i => i.sleeperPlayerId).map(i => ({ sleeperPlayerId: i.sleeperPlayerId, rotowireUrl: i.sourceUrl }))
            );
        } catch (error) {
            console.warn(`Failed to fetch/save player news: ${error.message}`);
        }
    }

    // Lowercase, trim, collapse whitespace, drop periods (e.g. "D.J." ->
    // "dj") and a trailing generational suffix - enough to reconcile
    // RotoWire's name formatting against Sleeper's without being so
    // aggressive (e.g. stripping hyphens or apostrophes) that it risks
    // merging two actually-different names together.
    normalizePlayerName(name) {
        return name
            .toLowerCase()
            .replace(/\./g, '')
            .replace(/\s+(jr|sr|ii|iii|iv|v)$/i, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    // Built fresh each fetch rather than cached across runs - playersData
    // itself is already reloaded every run, and this index is only ever
    // used once per fetch (a handful of news items), so there's no
    // meaningful cost to rebuilding it rather than tracking invalidation.
    buildNormalizedNameIndex() {
        const index = new Map();
        for (const [sleeperPlayerId, player] of Object.entries(this.playersData || {})) {
            if (!player.first_name && !player.last_name) continue;
            const fullName = `${player.first_name || ''} ${player.last_name || ''}`.trim();
            index.set(this.normalizePlayerName(fullName), sleeperPlayerId);
        }
        return index;
    }

    // Keyword list scoped to distinctive betting-industry terms rather
    // than generic words like "picks" or "line" that legitimate fantasy
    // content also uses ("waiver wire pickups", "starting lineup") -
    // false positives there would silently drop real player news. Checked
    // against headline (and source name, since some outlets are
    // betting-specific by nature) before saving any item, across all
    // three news paths - RotoWire's own factual blurbs would essentially
    // never match this, but applying it uniformly is cheap and keeps
    // behavior consistent rather than only filtering the one source most
    // likely to need it.
    static BETTING_KEYWORDS = [
        'sportsbook', 'draftkings', 'fanduel', 'betmgm', 'caesars sportsbook',
        'prizepicks', 'prop bet', 'props bet', 'best bets', ' odds ', ' odds.',
        'moneyline', 'point spread', 'parlay', 'underdog fantasy', 'bovada',
        'over/under', 'against the spread', ' ats ', 'betting', ' wager',
        'kalshi', 'polymarket', 'promo code'
    ];

    isSportsBettingContent(headline, sourceName) {
        const text = `${headline} ${sourceName || ''}`.toLowerCase();
        return BrownBellAutomator.BETTING_KEYWORDS.some(keyword => text.includes(keyword));
    }

    // Fetches a specific player's own RotoWire profile page for a much
    // deeper news history than the shared feed's small rolling window
    // ever shows (confirmed directly: a profile page had 6+ dated entries
    // spanning months, while the shared feed only ever holds ~5 items for
    // the entire NFL at once). Only covers players we've already learned
    // a RotoWire URL for via fetchAndSavePlayerNews - a player who's never
    // appeared in the shared feed yet has no known URL to fetch.
    //
    // This scrapes an HTML page rather than a clean feed, anchored on the
    // most distinctive, stable-looking text pattern available (a
    // "Month D, YYYY" date immediately preceding each news paragraph) -
    // inherently more fragile than RSS parsing, since RotoWire could
    // change their page layout without notice. Logs exactly what it
    // finds per player so a layout change or a parsing miss is visible in
    // the run log immediately, not silent.
    // Per-player Google News search, covering ALL positions (including
    // defense/IDP - the one gap neither RotoWire path can close, since
    // their depth charts paywall every defensive position and the shared
    // feed only ever surfaces ~5 players league-wide). Every result is
    // guaranteed relevant by construction (it's a search FOR this exact
    // player), so unlike a shared feed this needs no name-matching at
    // all - the tradeoff is headline + source only, no factual snippet,
    // since these results span many independent outlets this app has no
    // individual permission to quote from (unlike RotoWire's own
    // page, licensed for exactly this kind of display).
    //
    // This is an unofficial, undocumented Google endpoint - unlike
    // RotoWire's real documented feed, Google could change or restrict it
    // without notice. Logs a per-player count either way so a change in
    // behavior is immediately visible in the run log, not silent.
    // Re-validates every already-saved player_news row against the
    // CURRENT filter rules (isSportsBettingContent, and - for Google
    // News-sourced items specifically - the last-name-in-headline check).
    // Filter rules can be added or tightened after items were already
    // saved under looser rules (exactly what happened here: 6223+ items
    // were saved in one run before the betting/title filters existed),
    // and without this, that old output sits in the table forever - new
    // filters only ever affect saves from that point forward, never
    // retroactively clean up what came before them. Deletes only rows
    // that fail a check whose inputs are still verifiable (a Google item
    // with no resolvable player/last name is left alone rather than
    // guessed at).
    async pruneDisqualifiedNews() {
        // Recent window by default. Items are filtered before they are
        // saved, so older rows already passed the current rules. The
        // full table is re-checked once a week (Tuesday checkpoint) to
        // catch a filter change made after items were saved.
        const fullPass = process.env.CRON_SCHEDULE === '0 14 * * 2';
        const sinceIso = fullPass ? null : new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
        const rows = await this.dataLayer.loadAllPlayerNewsForPruning(sinceIso);
        if (rows.length === 0) return;

        const disqualifiedIds = [];
        for (const row of rows) {
            if (this.isSportsBettingContent(row.headline, row.source_name)) {
                disqualifiedIds.push(row.id);
                continue;
            }

            // The last-name-in-headline requirement only ever applied to
            // Google-sourced items ("google-" prefix) - RotoWire items
            // guarantee the name is in the title/snippet by construction.
            if (row.rotowire_guid && row.rotowire_guid.startsWith('google-')) {
                const lastName = row.sleeper_player_id ? this.playersData[row.sleeper_player_id]?.last_name : null;
                if (lastName && !row.headline.toLowerCase().includes(lastName.toLowerCase())) {
                    disqualifiedIds.push(row.id);
                }
            }
        }

        let actuallyDeleted = 0;
        if (disqualifiedIds.length > 0) {
            actuallyDeleted = (await this.dataLayer.deletePlayerNewsByIds(disqualifiedIds)) || 0;
        }
        console.log(`Pruned ${actuallyDeleted}/${rows.length} previously-saved news item(s) that no longer pass current filters` +
            (actuallyDeleted !== disqualifiedIds.length ? ` (identified ${disqualifiedIds.length}, but ${disqualifiedIds.length - actuallyDeleted} failed to delete - see errors above)` : ''));
    }

    async fetchAndSaveGoogleNews() {
        const sleeperPlayerIds = new Set();
        for (const awardType of ['main', 'nextup', 'boom']) {
            for (const duo of Object.values(this.knownDuos[awardType] || {})) {
                for (const player of duo) {
                    if (player?.sleeperId) sleeperPlayerIds.add(player.sleeperId);
                }
            }
        }

        if (sleeperPlayerIds.size === 0) return;
        console.log(`Fetching Google News for ${sleeperPlayerIds.size} current duo player(s)...`);

        let totalSaved = 0;
        for (const sleeperPlayerId of sleeperPlayerIds) {
            const player = this.playersData[sleeperPlayerId];
            if (!player?.first_name || !player?.last_name) continue;

            const fullName = `${player.first_name} ${player.last_name}`;
            const query = encodeURIComponent(`"${fullName}" NFL`);
            const url = `https://news.google.com/rss/search?q=${query}&hl=en-US&gl=US&ceid=US:en`;

            try {
                const xml = await this.fetchText(url);
                const items = this.parseGoogleNewsFeed(xml, sleeperPlayerId, fullName, player.last_name);
                // Cap at the most recent 20 - the UI only ever displays
                // the 15 most recent per player (see PlayerNewsModal), so
                // saving Google's full result set (which can run into the
                // hundreds per popular player) was pure waste. This is
                // also what made a single run blow past 6000 saved items
                // and, combined with pruneDisqualifiedNews' now-fixed
                // 1000-row pagination bug, left most of the table
                // permanently unreachable by the retroactive filter check.
                const cappedItems = items
                    .slice()
                    .sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime())
                    .slice(0, 20);
                if (cappedItems.length > 0) {
                    await this.dataLayer.savePlayerNews(cappedItems);
                    totalSaved += cappedItems.length;
                }
            } catch (error) {
                console.warn(`Failed to fetch/parse Google News for ${fullName}: ${error.message}`);
            }

            // A short, polite delay between requests - this is ~24-40
            // separate requests per run (one per player) rather than one
            // shared feed fetch, so this isn't optional the way it might
            // be for a single request.
            await new Promise(resolve => setTimeout(resolve, 400));
        }
        console.log(`Saved ${totalSaved} Google News item(s) across all queried players`);
    }

    // Parses Google News' standard RSS 2.0 search results. Each item's
    // <title> has " - Source Name" appended by Google - stripped using
    // the <source> tag's own text (rather than a guessed separator
    // position) so the stored headline never accidentally includes a
    // trailing source name that happened to itself contain a dash.
    parseGoogleNewsFeed(xml, sleeperPlayerId, playerName, lastName) {
        const items = [];
        const itemBlocks = xml.match(/<item>([\s\S]*?)<\/item>/g) || [];

        for (const block of itemBlocks) {
            const rawTitle = this.decodeXmlEntities(this.extractXmlTag(block, 'title') || '');
            const link = this.extractXmlTag(block, 'link');
            const pubDateStr = this.extractXmlTag(block, 'pubDate');
            const guidMatch = block.match(/<guid[^>]*>([\s\S]*?)<\/guid>/);
            const guid = guidMatch ? guidMatch[1].trim() : null;
            const sourceMatch = block.match(/<source[^>]*>([\s\S]*?)<\/source>/);
            const sourceName = sourceMatch ? this.decodeXmlEntities(sourceMatch[1].trim()) : null;

            if (!rawTitle || !link || !guid) continue;

            const headline = sourceName && rawTitle.endsWith(` - ${sourceName}`)
                ? rawTitle.slice(0, -(sourceName.length + 3))
                : rawTitle;

            const publishedAt = pubDateStr ? new Date(pubDateStr) : new Date();
            if (isNaN(publishedAt.getTime())) continue;

            if (this.isSportsBettingContent(headline, sourceName)) continue;

            // Requires the player's own last name in the actual headline,
            // not just somewhere the search query matched - a search for
            // "Christian McCaffrey NFL" can surface roundup articles like
            // "49ers Injury Report: McCaffrey, Kittle, Purdy Update
            // Statuses" that mention him but aren't specifically about
            // him. Last name only (not full name) since headlines
            // overwhelmingly use just the surname ("McCaffrey Traded",
            // not "Christian McCaffrey Traded").
            if (lastName && !headline.toLowerCase().includes(lastName.toLowerCase())) continue;

            items.push({
                rotowireGuid: `google-${sleeperPlayerId}-${guid}`,
                sleeperPlayerId,
                playerName,
                headline,
                snippet: '', // Deliberately no factual blurb - see fetchAndSaveGoogleNews
                sourceName,
                sourceUrl: link,
                publishedAt
            });
        }

        return items;
    }

    async fetchAndSaveProfileNews() {
        const sleeperPlayerIds = new Set();
        for (const awardType of ['main', 'nextup', 'boom']) {
            for (const duo of Object.values(this.knownDuos[awardType] || {})) {
                for (const player of duo) {
                    if (player?.sleeperId) sleeperPlayerIds.add(player.sleeperId);
                }
            }
        }

        if (sleeperPlayerIds.size === 0) return;

        const links = await this.dataLayer.getRotowirePlayerLinks([...sleeperPlayerIds]);
        console.log(`Profile news: ${links.length}/${sleeperPlayerIds.size} current duo player(s) have a known RotoWire URL`);

        for (const { sleeperPlayerId, rotowireUrl } of links) {
            const player = this.playersData[sleeperPlayerId];
            const lastName = player?.last_name;
            if (!lastName) continue;

            try {
                const html = await this.fetchText(rotowireUrl);
                const items = this.parseRotowireProfilePage(html, sleeperPlayerId, lastName, rotowireUrl);
                console.log(`Profile news for ${player.first_name} ${lastName}: found ${items.length} entr${items.length === 1 ? 'y' : 'ies'}`);
                await this.dataLayer.savePlayerNews(items);
            } catch (error) {
                console.warn(`Failed to fetch/parse profile page for ${player.first_name} ${lastName}: ${error.message}`);
            }
        }
    }

    // Best-effort parser for one player's RotoWire profile page HTML.
    // Anchors on a "Month D, YYYY" date immediately preceding each news
    // entry's paragraph - the most distinctive, least layout-dependent
    // pattern available without visibility into RotoWire's actual page
    // markup. Filters out anything that doesn't actually mention the
    // player's own last name, since the page also contains unrelated
    // dated content (other articles, rankings) that could otherwise
    // produce false matches.
    parseRotowireProfilePage(html, sleeperPlayerId, lastName, rotowireUrl) {
        // Collapse tags to spaces (preserving word boundaries) rather than
        // deleting them outright, then decode entities - a lightweight
        // stand-in for real HTML parsing, adequate for locating text
        // patterns even though it discards all structural information.
        const text = this.decodeXmlEntities(html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '));

        const datePattern = /([A-Z][a-z]+ \d{1,2}, \d{4})/g;
        const matches = [...text.matchAll(datePattern)];
        const items = [];
        const seen = new Set();

        for (let i = 0; i < matches.length; i++) {
            const dateStr = matches[i][1];
            const startIdx = matches[i].index + dateStr.length;
            const endIdx = i + 1 < matches.length ? matches[i + 1].index : Math.min(text.length, startIdx + 600);
            const segment = text.slice(startIdx, endIdx).trim();

            // Only the portion up to the first "ANALYSIS" marker (or a
            // reasonable cap) is the actual factual snippet - everything
            // after is RotoWire's separate (often paywalled) commentary.
            const analysisIdx = segment.search(/ANALYSIS/);
            const snippet = (analysisIdx === -1 ? segment.slice(0, 400) : segment.slice(0, analysisIdx)).trim();

            if (snippet.length < 15 || snippet.length > 500) continue;
            if (!snippet.toLowerCase().includes(lastName.toLowerCase())) continue; // not actually about this player - reject

            const publishedAt = new Date(dateStr);
            if (isNaN(publishedAt.getTime())) continue;

            // Synthesized dedup key - the profile page doesn't expose
            // RotoWire's own numeric item guid the way the shared feed
            // does, so identity here is (player + date + a slice of the
            // snippet) instead. Stable across repeated fetches of the
            // same unchanged entry; a genuinely new entry on the same day
            // would need different snippet text to be a real second event.
            const dedupKey = `${sleeperPlayerId}|${dateStr}|${snippet.slice(0, 40)}`;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);

            if (this.isSportsBettingContent(snippet, null)) continue;

            items.push({
                rotowireGuid: `profile-${sleeperPlayerId}-${Buffer.from(dedupKey).toString('base64').slice(0, 24)}`,
                sleeperPlayerId,
                playerName: `${this.playersData[sleeperPlayerId]?.first_name || ''} ${lastName}`.trim(),
                headline: snippet.slice(0, 80),
                snippet,
                sourceUrl: rotowireUrl,
                publishedAt
            });
        }

        return items;
    }


    // Decodes the small set of XML/HTML entities actually needed here - not a
    // general HTML entity decoder, just enough for names/text that can
    // appear in this specific feed (e.g. an apostrophe in a player's name,
    // an ampersand in a team name).
    decodeXmlEntities(text) {
        return text
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&apos;/g, "'")
            .replace(/&#0*39;/g, "'");
    }

    extractXmlTag(block, tag) {
        const match = block.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`));
        if (!match) return null;
        // Strip a CDATA wrapper if present - this specific feed doesn't use
        // one (confirmed against a real fetch), but handling it costs
        // nothing and protects against RotoWire adding one later.
        const inner = match[1].replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1');
        return this.decodeXmlEntities(inner.trim());
    }

    // Parses RotoWire's specific, simple RSS structure into structured
    // rows. A custom parser rather than a general XML library dependency -
    // matches this project's existing pattern (see parseEspnSchedule) of
    // writing a small parser for one specific, verified external shape
    // rather than depending on something built to handle arbitrary XML.
    parseRotowireFeed(xml) {
        const items = [];
        const itemBlocks = xml.match(/<item>[\s\S]*?<\/item>/g) || [];

        for (const block of itemBlocks) {
            const guid = this.extractXmlTag(block, 'guid');
            const rawTitle = this.extractXmlTag(block, 'title');
            const link = this.extractXmlTag(block, 'link');
            const rawDescription = this.extractXmlTag(block, 'description');
            const pubDate = this.extractXmlTag(block, 'pubDate');

            if (!guid || !rawTitle || !link || !rawDescription || !pubDate) continue;

            // Title format is always "Player Name: Headline" - confirmed
            // against a real fetch. Only the first colon is the separator;
            // a headline that itself contains a colon must not be split
            // again.
            const colonIndex = rawTitle.indexOf(':');
            if (colonIndex === -1) continue; // not a player-news item in the expected shape - skip rather than guess
            const playerName = rawTitle.slice(0, colonIndex).trim();
            const headline = rawTitle.slice(colonIndex + 1).trim();

            // Strip RotoWire's own "Visit RotoWire.com..." footer, keeping
            // just the factual snippet - the footer is re-added as a
            // required attribution link in the UI itself, not duplicated
            // into the stored text.
            const snippet = rawDescription
                .replace(/\s*Visit RotoWire\.com for more analysis on this update\.\s*$/i, '')
                .trim();

            const publishedAt = new Date(pubDate);
            if (isNaN(publishedAt.getTime())) continue;

            if (this.isSportsBettingContent(headline, null)) continue;

            items.push({
                rotowireGuid: guid,
                playerName,
                headline,
                snippet,
                sourceUrl: link,
                publishedAt
            });
        }

        return items;
    }

    async isPlayerOnBye(playerId, week) {
        const player = this.playersData[playerId];
        if (!player || !player.team) return false;

        // Live schedule data (same source hasPlayerGameStarted uses) instead of a
        // hand-maintained per-season bye table - see parseEspnSchedule's explicit
        // bye-marking for any team missing from that week's events.
        if (!this.cachedSchedule || !this.cachedSchedule[week]) {
            await this.fetchNFLSchedule(week);
        }

        const teamGame = this.cachedSchedule?.[week]?.[player.team];
        const onBye = !!teamGame && teamGame.date === null;

        if (onBye) {
            console.log(`${player.first_name} ${player.last_name} (${player.team}) is on bye week ${week}`);
        }

        return onBye;
    }

    async hasPlayerGameStarted(playerId, week) {
        const player = this.playersData[playerId];
        if (!player || !player.team) return false;

        const now = new Date();
        const nflTeam = player.team;

        // Try to get cached schedule first
        if (!this.cachedSchedule || !this.cachedSchedule[week]) {
            await this.fetchNFLSchedule(week);
        }

        // Use fetched schedule if available
        const weekSchedule = this.cachedSchedule?.[week];

        if (weekSchedule && weekSchedule[nflTeam]) {
            const teamGame = weekSchedule[nflTeam];

            // If team is on bye
            if (teamGame.date === null) {
                return false;
            }

            // Check if game has started
            const gameHasStarted = now >= teamGame.date;

            if (gameHasStarted) {
                console.log(`${nflTeam} game started: ${teamGame.date.toISOString()}`);
            }

            return gameHasStarted;
        }

        // Fallback: Conservative approach if schedule fetch failed
        console.log(`No schedule data for ${nflTeam} Week ${week}, using fallback`);
        const dayOfWeek = now.getDay();
        return (dayOfWeek === 1 || dayOfWeek === 2); // Mon/Tue = week over
    }

    // Returns minutes until this player's NFL team's game kicks off
    // (negative if already started), the string 'bye' if their team is
    // confirmed on bye this week, or null if schedule data genuinely
    // couldn't be determined (fetch failed, player unresolvable). These
    // three cases are kept distinct on purpose - a confirmed bye should
    // NOT be treated as "ineligible" by the kickoff-timing rule below (a
    // bye player hasn't played, there's nothing to protect against), but
    // genuinely unknown schedule data should be conservative and block a
    // pick rather than assume it's safe.
    // Raw, fixed kickoff timestamp for this player's team this week - null
    // if unknown, 'bye' if confirmed no game. Unlike getMinutesUntilKickoff
    // (which recomputes relative to "now" at the exact moment of each
    // call), this returns the actual Date object, so comparing two
    // players' kickoffs directly is stable regardless of when each call
    // happens - critical for the same-time-or-later replacement rule,
    // where two players on the same NFL team share the literal same
    // kickoff and must never be treated as different due to a few
    // milliseconds of timing noise between two separate "minutes from
    // now" calls.
    async getKickoffDate(playerId, week) {
        const player = this.playersData[playerId];
        if (!player || !player.team) return null;

        if (!this.cachedSchedule || !this.cachedSchedule[week]) {
            await this.fetchNFLSchedule(week);
        }

        const teamGame = this.cachedSchedule?.[week]?.[player.team];
        if (!teamGame) return null;
        if (teamGame.date === null) return 'bye';

        return teamGame.date;
    }

    async getMinutesUntilKickoff(playerId, week) {
        const kickoffDate = await this.getKickoffDate(playerId, week);
        if (kickoffDate === null || kickoffDate === 'bye') return kickoffDate;

        const now = new Date();
        return (kickoffDate.getTime() - now.getTime()) / 60000;
    }

    // Universal kickoff-timing eligibility rule: a candidate can only be
    // subbed in - by an owner OR by auto-sub - if their own game hasn't
    // started (with `bufferMinutes` as a safety margin before the exact
    // kickoff moment). This prevents anyone from picking a replacement
    // based on stats that have already happened or are already live.
    // Currently scoped to Season of Boom only - Main Award and Next Up
    // retrofit is separate, deliberately deferred work.
    async isEligibleForSub(playerId, week, bufferMinutes) {
        const minutesUntilKickoff = await this.getMinutesUntilKickoff(playerId, week);
        if (minutesUntilKickoff === 'bye') return true; // confirmed bye - not excluded by this rule specifically
        if (minutesUntilKickoff === null) return false; // genuinely unknown - be conservative
        return minutesUntilKickoff > bufferMinutes;
    }

    // Weekly check: compares this week's live schedule against the snapshot taken earlier
    // in the week and flags any game whose kickoff time moved - flex scheduling, weather
    // reschedule, etc. This is purely for visibility - hasPlayerGameStarted() already
    // fetches the live schedule fresh on every checkpoint, so locking behavior is correct
    // regardless. This just surfaces the change so it doesn't have to be noticed by
    // digging through Action logs.
    async checkForScheduleChanges(week, previousSnapshot) {
        const currentSchedule = await this.fetchNFLSchedule(week);
        if (!currentSchedule) {
            return { snapshot: previousSnapshot || null, changes: [] };
        }

        const changes = [];

        if (previousSnapshot) {
            for (const [team, currentGame] of Object.entries(currentSchedule)) {
                const previousGame = previousSnapshot[team];
                if (!previousGame) continue; // team wasn't in the prior snapshot (bye -> game, etc)

                const prevDate = previousGame.date ? new Date(previousGame.date) : null;
                const currDate = currentGame.date;

                // Bye -> scheduled, or scheduled -> bye
                if (!prevDate && currDate) {
                    changes.push({ team, opponent: currentGame.opponent, type: 'ADDED_FROM_BYE', newTime: currDate.toISOString() });
                    continue;
                }
                if (prevDate && !currDate) {
                    changes.push({ team, opponent: previousGame.opponent, type: 'MOVED_TO_BYE', previousTime: prevDate.toISOString() });
                    continue;
                }
                if (!prevDate || !currDate) continue;

                const diffMinutes = Math.abs(currDate.getTime() - prevDate.getTime()) / 60000;
                if (diffMinutes >= 15) { // ignore trivial rounding, catch real flex/reschedule moves
                    changes.push({
                        team,
                        opponent: currentGame.opponent,
                        type: 'TIME_CHANGED',
                        previousTime: prevDate.toISOString(),
                        newTime: currDate.toISOString(),
                        diffMinutes: Math.round(diffMinutes)
                    });
                }
            }

            if (changes.length > 0) {
                console.warn(`SCHEDULE CHANGE DETECTED for Week ${week}:`);
                changes.forEach(c => {
                    if (c.type === 'TIME_CHANGED') {
                        console.warn(`   ${c.team} vs ${c.opponent}: ${c.previousTime} -> ${c.newTime} (moved ${c.diffMinutes} min)`);
                    } else {
                        console.warn(`   ${c.team}: ${c.type}`);
                    }
                });
            } else {
                console.log(`No schedule changes detected for Week ${week} since last snapshot`);
            }
        }

        // Store as plain serializable objects (Date -> ISO string) for the JSON snapshot
        const serializedSnapshot = {};
        for (const [team, game] of Object.entries(currentSchedule)) {
            serializedSnapshot[team] = {
                date: game.date ? game.date.toISOString() : null,
                opponent: game.opponent,
                status: game.status
            };
        }

        return { snapshot: serializedSnapshot, changes };
    }

    async initializeLeagueData() {
        console.log('Fetching league data...');

        const [league, rosters, users, players] = await Promise.all([
            this.fetchJson(`https://api.sleeper.app/v1/league/${this.leagueId}`),
            this.fetchJson(`https://api.sleeper.app/v1/league/${this.leagueId}/rosters`),
            this.fetchJson(`https://api.sleeper.app/v1/league/${this.leagueId}/users`),
            this.fetchJson('https://api.sleeper.app/v1/players/nfl')
        ]);

        // Create user lookup map
        const userMap = {};
        users.forEach(user => {
            userMap[user.user_id] = user.display_name || user.username || `User ${user.user_id}`;
        });

        this.leagueData = { league, rosters, users, userMap };
        this.playersData = players;
        // Shared reference so upsertDuoSlot (in the data layer) can resolve
        // each player's current NFL team on its own, rather than every one
        // of its several call sites needing to compute and pass it
        // separately - one less thing to get inconsistent across them.
        this.dataLayer.playersData = players;

        // Catches up any duos rows written before player_team existed -
        // see backfillPlayerTeams for why this can't rely on normal
        // upsertDuoSlot calls alone. Best-effort; logs its own errors
        // rather than throwing, so a hiccup here never blocks the actual
        // scoring run.
        await this.dataLayer.backfillPlayerTeams();

        console.log(`Connected to league: ${league.name}`);
    }

    async getCurrentWeek() {
        // The league's one week boundary: Wednesday at 12:00 PM Eastern
        // (daylight saving handled). Same calculation as the frontend's
        // lib/displayWeek.ts and supabase/functions/_shared/currentWeek.ts -
        // keep all three in sync.
        // NOTE: update this date every season - the Wednesday the season opens.
        const SEASON_START_ET = { year: 2026, month: 9, day: 9 };
        const DAY_MS = 24 * 60 * 60 * 1000;
        const parts = {};
        for (const p of new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/New_York',
            year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'
        }).formatToParts(new Date())) {
            parts[p.type] = p.value;
        }
        const etDate = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
        const startDate = Date.UTC(SEASON_START_ET.year, SEASON_START_ET.month - 1, SEASON_START_ET.day);
        // Days since the season opened, counted noon-to-noon Eastern.
        let daysSinceStart = Math.round((etDate - startDate) / DAY_MS);
        if (Number(parts.hour) < 12) daysSinceStart -= 1;
        const calculatedWeek = Math.max(1, Math.min(18, Math.floor(daysSinceStart / 7) + 1));

        // Sleeper's own live league.leg is usually the more precise source
        // of truth, but it only advances whenever Sleeper's own internal
        // process bumps it - commonly sometime Tuesday, but confirmed as a
        // real reported case where it still hadn't moved by Wednesday even
        // though every one of that week's games had already finished.
        // Blindly preferring it whenever it's in-range let a lag like that
        // freeze the ENTIRE app on the prior week - every player's lock
        // check treated the just-finished week as still current, blocking
        // owners from setting next week's lineup, even though the
        // calendar-driven calculatedWeek had already correctly moved on.
        // Taking whichever of the two is FURTHER ALONG fixes this without
        // giving up Sleeper's value for cases it genuinely helps with (bye
        // weeks, schedule quirks the calendar formula alone can't know
        // about) - neither signal should ever be allowed to pull the week
        // backward or get stuck behind the other.
        //
        // Sleeper's week is now logged only, not used. Its own bump lands
        // whenever Sleeper gets to it (often Tuesday), which moved the
        // header to the new week a day early while everything else waited
        // for Wednesday - the league's week changes at Wednesday noon ET,
        // full stop, so the calendar is the single source of truth.
        const sleeperWeek = this.leagueData?.league?.leg;
        const sleeperWeekValid = sleeperWeek && sleeperWeek >= 1 && sleeperWeek <= 18;
        const resolvedWeek = calculatedWeek;

        console.log(`Using week: ${resolvedWeek} (Sleeper week: ${sleeperWeekValid ? sleeperWeek : 'n/a'}, calculated week: ${calculatedWeek}, days since start: ${daysSinceStart})`);
        return resolvedWeek;
    }

    async getWeeklyScores(week) {
        // Cached for this run only, same pattern as this.cachedSchedule -
        // a fresh process runs on every checkpoint, so this never goes
        // stale across checkpoints, but within one run this exact data
        // gets asked for repeatedly (once per team per award type in
        // updateAllScores' loop alone, plus again per candidate player
        // whenever selectAutoReplacement/findSubstitute need it) and was
        // being re-fetched from Sleeper every single time - confirmed as
        // a real reported case where a run took 39+ minutes and appeared
        // stuck, almost certainly from dozens of fully redundant fetches
        // of the identical week's data compounding as more weeks of
        // season history accumulate.
        this.cachedWeeklyScores = this.cachedWeeklyScores || {};
        if (this.cachedWeeklyScores[week]) {
            return this.cachedWeeklyScores[week];
        }

        console.log(`Fetching scores for week ${week}...`);

        try {
            const matchups = await this.fetchJson(
                `https://api.sleeper.app/v1/league/${this.leagueId}/matchups/${week}`
            );

            const allPlayerScores = {};
            matchups.forEach(matchup => {
                if (matchup.players_points) {
                    Object.entries(matchup.players_points).forEach(([playerId, points]) => {
                        allPlayerScores[playerId] = parseFloat(points) || 0;
                    });
                }
            });

            this.cachedWeeklyScores[week] = allPlayerScores;
            return allPlayerScores;
        } catch (error) {
            console.warn(`Could not fetch scores for week ${week}:`, error.message);
            return {};
        }
    }

    findPlayerInRoster(originalPlayer, roster, allowTradedPlayers = false) {
        // A vacant duo slot (player dropped, replacement not picked yet) has no name or id.
        // Nothing to look up, and the fuzzy matching below would throw on the missing name.
        if (!originalPlayer || (!originalPlayer.sleeperId && !originalPlayer.name)) return null;
        // Prefer the reliable Sleeper ID directly over fuzzy name matching,
        // whenever the duo entry actually has one - true for any pick made
        // through the picker. The fuzzy matching below (including the
        // global, entire-player-pool search when allowTradedPlayers is set)
        // exists only for the rare legacy case where a row somehow lacks an
        // ID - it should never be the first resort when a reliable one is
        // already sitting right there, since name matching can genuinely
        // pick the wrong person (shared last names, suffixes, etc).
        if (originalPlayer.sleeperId && this.playersData[originalPlayer.sleeperId]) {
            return originalPlayer.sleeperId;
        }

        if (!roster || !roster.players) return null;

        // FIRST: Try to find player on current roster (normal case)
        const playerId = roster.players.find(playerId => {
            const player = this.playersData[playerId];
            if (!player) return false;

            const playerFullName = `${player.first_name || ''} ${player.last_name || ''}`.trim().toLowerCase();
            const originalName = originalPlayer.name.toLowerCase();

            // Exact match first
            if (playerFullName === originalName) return true;

            // Handle common name variations
            const nameVariations = [
                originalName,
                originalName.replace('devaughn', 'devaughn'),
                originalName.replace('vele', 'vele')
            ];

            if (nameVariations.some(variation => playerFullName === variation)) return true;

            // Name similarity check
            const playerParts = playerFullName.split(' ');
            const originalParts = originalName.split(' ');

            if (playerParts.length >= 2 && originalParts.length >= 2) {
                const playerLastName = playerParts[playerParts.length - 1];
                const originalLastName = originalParts[originalParts.length - 1];
                const playerFirstName = playerParts[0];
                const originalFirstName = originalParts[0];

                return playerLastName === originalLastName &&
                    (playerFirstName.startsWith(originalFirstName.charAt(0)) ||
                        originalFirstName.startsWith(playerFirstName.charAt(0)));
            }

            return false;
        });

        // If found on current roster, return it
        if (playerId) {
            return playerId;
        }

        // SECOND: If allowTradedPlayers is true and not found on roster,
        // search ALL players globally (for historical/traded players)
        if (allowTradedPlayers) {
            const tradedPlayerId = Object.keys(this.playersData).find(id => {
                const player = this.playersData[id];
                if (!player) return false;

                const playerFullName = `${player.first_name || ''} ${player.last_name || ''}`.trim().toLowerCase();
                const originalName = originalPlayer.name.toLowerCase();

                // Use same matching logic
                if (playerFullName === originalName) return true;

                const nameVariations = [
                    originalName,
                    originalName.replace('devaughn', 'devaughn'),
                    originalName.replace('vele', 'vele')
                ];

                if (nameVariations.some(variation => playerFullName === variation)) return true;

                const playerParts = playerFullName.split(' ');
                const originalParts = originalName.split(' ');

                if (playerParts.length >= 2 && originalParts.length >= 2) {
                    const playerLastName = playerParts[playerParts.length - 1];
                    const originalLastName = originalParts[originalParts.length - 1];
                    const playerFirstName = playerParts[0];
                    const originalFirstName = originalParts[0];

                    return playerLastName === originalLastName &&
                        (playerFirstName.startsWith(originalFirstName.charAt(0)) ||
                            originalFirstName.startsWith(playerFirstName.charAt(0)));
                }

                return false;
            });

            return tradedPlayerId || null;
        }

        // Not found and not allowing traded players
        return null;
    }

    async detectInjuries(week) {
        console.log('🔍 Detecting player injuries...');

        const weekScores = await this.getWeeklyScores(week);
        const injuries = { main: {}, nextup: {} };

        for (const awardType of ['main', 'nextup']) {
            const duos = this.knownDuos[awardType];

            for (const [teamName, originalDuo] of Object.entries(duos)) {
                const roster = this.leagueData.rosters.find(r =>
                    this.leagueData.userMap[r.owner_id] === teamName
                );

                if (!roster) continue;

                const teamInjuries = [];

                // CHANGED: forEach → for loop to allow await
                for (let index = 0; index < originalDuo.length; index++) {
                    const originalPlayer = originalDuo[index];
                    const playerId = this.findPlayerInRoster(originalPlayer, roster);

                    if (playerId) {
                        const player = this.playersData[playerId];

                        const playerScore = weekScores[playerId] || 0;
                        const gameStarted = await this.hasPlayerGameStarted(playerId, week);

                        console.log(`📊 ${originalPlayer.name} (${teamName}): Score=${playerScore}, Status=${player.injury_status || 'none'}, Game Started=${gameStarted}`);

                        // CRITICAL RULE: Only lock if player scored points OR their game has started
                        if (playerScore > 0 || gameStarted) {
                            console.log(`✅ ${originalPlayer.name} ${gameStarted ? 'game started' : 'scored points'} (${playerScore} pts) - CANNOT substitute`);
                            continue; // CHANGED: return → continue (to skip to next player)
                        }

                        // ... rest of existing injury detection logic

                        let injuryStatus = 'healthy';

                        if (player.injury_status) {
                            const status = player.injury_status.toLowerCase();
                            // Only substitute for OUT or DOUBTFUL - not questionable
                            if (['out', 'doubtful'].includes(status)) {
                                injuryStatus = status;
                            }
                            // IR and PUP are season-ending
                            else if (['ir', 'pup'].includes(status)) {
                                injuryStatus = 'season_ending';
                            }
                        }

                        if (injuryStatus !== 'healthy') {
                            teamInjuries.push({
                                originalPlayer,
                                playerId,
                                index,
                                status: injuryStatus
                            });
                        }
                    }
                }

                if (teamInjuries.length > 0) {
                    injuries[awardType][teamName] = teamInjuries;
                }
            }
        }

        return injuries;
    }

    async detectSubstituteInjuries(week, existingSubstitutions) {
        console.log('🔍 Checking if active substitutes are injured or dropped from roster...');
        console.log('🔍 Detecting substitute injuries for Week', week);
        console.log('📊 Checking', existingSubstitutions.length, 'existing substitutions');

        const weekScores = await this.getWeeklyScores(week);
        const injuredSubs = [];

        for (const sub of existingSubstitutions) {
            // Only check substitutions active for this week
            if (sub.startWeek > week || (sub.endWeek && sub.endWeek < week)) {
                continue;
            }

            // IMPORTANT: Include manual trade subs in bye week detection
            console.log(`Checking sub: ${sub.substituteName} for ${sub.teamName} (${sub.awardType}) - Week ${sub.startWeek}-${sub.endWeek || 'Indefinite'}, Manual Trade: ${sub.isManualSubForTrade === true}`);

            // Skip "no replacement available" markers (they have null substitutes)
            if (!sub.substituteName || !sub.substitutePlayerId) {
                continue;
            }

            // Skip duplicates - only process each unique team/player/award combo once
            const alreadyProcessed = injuredSubs.some(existing =>
                existing.teamName === sub.teamName &&
                existing.playerIndex === sub.playerIndex &&
                existing.awardType === sub.awardType
            );

            if (alreadyProcessed) {
                continue;
            }

            const awardLabel = sub.awardType === 'main' ? 'Main Award' : 'Next Up Award';
            const playerId = sub.substitutePlayerId;
            const player = this.playersData[playerId];

            if (!player) {
                console.log(`⚠️ Player data not found for ${sub.substituteName} (${sub.teamName} - ${awardLabel})`);
                continue;
            }

            // CHECK 1: Verify substitute is still on roster
            const roster = this.leagueData.rosters.find(r =>
                this.leagueData.userMap[r.owner_id] === sub.teamName
            );

            if (roster && !roster.players.includes(playerId)) {
                console.log(`🚨 SUBSTITUTE DROPPED FROM ROSTER: ${sub.substituteName} for ${sub.teamName} (${awardLabel})`);
                injuredSubs.push(sub);
                continue;
            }

            // CHECK 2: If substitute's game has started, they are locked in
            const gameStarted = await this.hasPlayerGameStarted(playerId, week);
            const playerScore = weekScores[playerId] || 0;

            if (playerScore > 0 || gameStarted) {
                console.log(`✅ Substitute ${sub.substituteName} ${gameStarted ? 'game started' : 'scored points'} (${playerScore} pts) - locked in (${sub.teamName} - ${awardLabel})`);
                continue;
            }

            // CHECK 3: Check injury status
            let isInjured = false;
            if (player.injury_status) {
                const status = player.injury_status.toLowerCase();
                if (['out', 'doubtful', 'ir', 'pup'].includes(status)) {
                    isInjured = true;
                    console.log(`🚨 SUBSTITUTE INJURED: ${sub.substituteName} (${status}) for ${sub.teamName} (${awardLabel})`);
                }
            }

            // CHECK 4: Check if on bye
            if (await this.isPlayerOnBye(playerId, week)) {
                isInjured = true;
                console.log(`🚨 SUBSTITUTE ON BYE: ${sub.substituteName} for ${sub.teamName} (${awardLabel})`);
            }

            if (isInjured) {
                injuredSubs.push(sub);
            }
        }

        // Summary log 1
        if (injuredSubs.length > 0) {
            const mainCount = injuredSubs.filter(s => s.awardType === 'main').length;
            const nextUpCount = injuredSubs.filter(s => s.awardType === 'nextup').length;
            console.log(`📋 SUBSTITUTE REPLACEMENT SUMMARY: ${mainCount} Main Award, ${nextUpCount} Next Up Award subs need replacement`);
        } else {
            console.log(`✅ All active substitutes are healthy and on roster`);
        }

        return injuredSubs;
    }

    // Main Award only - Next Up validation lives entirely in isValidNextUpCombo()
    // now (years of experience + position, checked in findSubstitute and the
    // weekly scoring loop). This function is never called for Next Up.
    validateDuoCombination(healthyPlayerPosition, substitutePosition) {
        const validCombos = ['QB+RB', 'QB+TE', 'QB+WR', 'RB+TE', 'RB+WR', 'TE+WR'];
        const newCombo = [healthyPlayerPosition, substitutePosition].sort().join('+');
        const isValid = validCombos.includes(newCombo);

        if (!isValid) {
            console.warn(`Invalid Main Award duo combination: ${healthyPlayerPosition} + ${substitutePosition}`);
        }

        return isValid;
    }

    // NEW: Enhanced validation with detailed logging
    validateSubstitution(teamName, originalDuo, injuredPlayerIndex, substitute, awardType) {
        const healthyPlayer = originalDuo.find((_, i) => i !== injuredPlayerIndex);
        const injuredPlayer = originalDuo[injuredPlayerIndex];

        // Check if substitute creates valid duo combination
        const isValidCombo = this.validateDuoCombination(healthyPlayer.position, substitute.position);

        if (!isValidCombo) {
            console.warn(`❌ INVALID SUBSTITUTION BLOCKED:
            Team: ${teamName} (${awardType})
            Trying to substitute: ${substitute.name} (${substitute.position})
            For injured: ${injuredPlayer.name} (${injuredPlayer.position})
            Healthy partner: ${healthyPlayer.name} (${healthyPlayer.position})
            Would create: ${healthyPlayer.position}+${substitute.position} (INVALID)
            Valid combos: QB+RB, QB+TE, QB+WR, RB+TE, RB+WR, TE+WR`);
            return false;
        }

        // Additional validation for Next Up Award
        if (awardType === 'nextup') {
            const yearsExp = substitute.yearsExp || 0;
            if (yearsExp > 1) {
                console.warn(`❌ NEXT UP ELIGIBILITY VIOLATION:
                Player: ${substitute.name} (${yearsExp} years experience)
                Only rookies (0 years) and 2nd year (1 year) players eligible`);
                return false;
            }
        }

        console.log(`✅ VALID SUBSTITUTION:
        Team: ${teamName} (${awardType})
        ${substitute.name} (${substitute.position}) → ${injuredPlayer.name} (${injuredPlayer.position})
        New duo: ${healthyPlayer.position}+${substitute.position}`);

        return true;
    }

    async findSubstitute(teamName, injuredPlayer, week, awardType) {
        console.log(`\n🔍 FIND SUBSTITUTE CALLED:`);
        console.log(`   Team: ${teamName}`);
        console.log(`   Injured: ${injuredPlayer.originalPlayer.name}`);
        console.log(`   Week: ${week}`);
        console.log(`   Award: ${awardType}`);

        const roster = this.leagueData.rosters.find(r =>
            this.leagueData.userMap[r.owner_id] === teamName
        );

        if (!roster) {
            console.log(`❌ No roster found for ${teamName}`);
            return null;
        }

        console.log(`✅ Roster found, ${roster.players.length} players to evaluate`);

        const originalDuo = this.knownDuos[awardType][teamName];
        if (!originalDuo || !roster.players) {
            console.log(`❌ No original duo or roster players`);
            return null;
        }

        const eligibleSubs = [];

        // For Next Up Award, determine what a substitute must NOT match
        let excludeYears = null;
        let excludePosition = null;
        if (awardType === 'nextup') {
            const healthyPlayerIndex = injuredPlayer.index === 0 ? 1 : 0;
            const healthyPlayer = originalDuo[healthyPlayerIndex];
            const healthyExperience = this.resolveNextUpExperience(healthyPlayer, roster);

            // Rule (2026): both players must be 0-3 yrs experience, and differ in
            // BOTH years of experience and position from each other.
            if (healthyExperience) {
                excludeYears = healthyExperience.years;
                excludePosition = healthyExperience.position;
            }

            console.log(`Next Up substitution: Healthy player is ${excludeYears ?? '?'} yrs / ${excludePosition ?? '?'} - substitute must differ in both`);
        }

        for (const playerId of roster.players) {
            const player = this.playersData[playerId];

            // Position eligibility depends on award type
            const validPositions = awardType === 'nextup'
                ? ['QB', 'RB', 'WR', 'TE', 'K']  // Next Up: All positions
                : ['QB', 'RB', 'WR', 'TE'];       // Main Award: no kickers, any other position pairs (except same-position)

            // DEBUG: Log every player being considered
            if (player && validPositions.includes(player.position)) {
                console.log(`Evaluating: ${player.first_name} ${player.last_name} (${playerId})`);
            }

            if (!player || !validPositions.includes(player.position)) continue;

            // Skip if this is the injured player
            if (playerId === injuredPlayer.playerId) continue;

            // Skip if injured (including PUP)
            if (player.injury_status) {
                const status = player.injury_status.toLowerCase();
                if (['out', 'doubtful', 'ir', 'pup'].includes(status)) {
                    console.log(`Skipping ${player.first_name} ${player.last_name} - injured (${status})`);
                    continue;
                }
            }

            // Skip if this player is in the Next Up duo (for Main Award)
            if (awardType === 'main' && this.isPlayerInNextUpDuo(playerId, teamName)) {
                console.log(`Skipping ${player.first_name} ${player.last_name} - reserved for Next Up Award`);
                continue;
            }

            // Skip if substitute is on bye this week
            if (await this.isPlayerOnBye(playerId, week)) {
                console.log(`Skipping ${player.first_name} ${player.last_name} - on bye week ${week}`);
                continue;
            }

            // CORRECTED: Check if THIS CANDIDATE (not the injured player) already played
            const currentWeekScores = await this.getWeeklyScores(week);

            // Check if player has played (scored points OR game has started)
            const candidateScore = currentWeekScores[playerId] || 0;
            const gameStarted = await this.hasPlayerGameStarted(playerId, week);

            if (candidateScore > 0 || gameStarted) {
                console.log(`Skipping ${player.first_name} ${player.last_name} - ${gameStarted ? 'game started' : 'scored points'} (${candidateScore} pts)`);
                continue;
            }

            const substitute = {
                id: playerId,
                name: `${player.first_name || ''} ${player.last_name || ''}`.trim(),
                position: player.position,
                yearsExp: player.years_exp || 0
            };

            // Next Up Award smart eligibility - CHECK THIS FIRST
            if (awardType === 'nextup') {
                const yearsExp = substitute.yearsExp || 0;

                // Hard filter: 4+ years experience is never Next Up eligible
                if (!this.isNextUpEligibleExperience(yearsExp)) {
                    continue;
                }

                // Must differ from the healthy player in BOTH years of experience
                // and position (2026 rule) - this also covers what used to be a
                // separate "no QB+QB" carve-out, since same-position is excluded
                // generally now, not just for quarterbacks.
                if (excludeYears !== null && yearsExp === excludeYears) {
                    console.log(`Skipping ${substitute.name} (${yearsExp} years) - same experience year as ${originalDuo[injuredPlayer.index === 0 ? 1 : 0].name}`);
                    continue;
                }
                if (excludePosition !== null && substitute.position === excludePosition) {
                    console.log(`Skipping ${substitute.name} (${substitute.position}) - same position as ${originalDuo[injuredPlayer.index === 0 ? 1 : 0].name}`);
                    continue;
                }

                console.log(`${substitute.name} is eligible: ${yearsExp} years, ${substitute.position}`);
            }

            // Validate substitution for Main Award only
            if (awardType === 'main' && !this.validateSubstitution(teamName, originalDuo, injuredPlayer.index, substitute, awardType)) {
                continue;
            }

            // Calculate average score over the last 3 weeks (or fewer, early season) -
            // an average, not a total, so a player with only 1-2 weeks of data isn't
            // penalized relative to one with a full 3-week window.
            let totalScore = 0;
            let weeksCounted = 0;
            for (let w = Math.max(1, week - 2); w <= week; w++) {
                const weekScores = await this.getWeeklyScores(w);
                if (weekScores[playerId] !== undefined) {
                    totalScore += weekScores[playerId];
                    weeksCounted++;
                }
            }

            substitute.score = weeksCounted > 0 ? totalScore / weeksCounted : 0;
            eligibleSubs.push(substitute);
        }

        if (eligibleSubs.length === 0) {
            if (awardType === 'nextup') {
                const healthyPlayerIndex = injuredPlayer.index === 0 ? 1 : 0;
                const healthyPlayer = originalDuo[healthyPlayerIndex];
                const healthyExperience = this.resolveNextUpExperience(healthyPlayer, roster);
                const needed = healthyExperience
                    ? `0-3 yrs experience, not ${healthyExperience.years} yrs, not ${healthyExperience.position}`
                    : '0-3 yrs experience, differing years and position from the healthy player';
                console.log(`❌ NO ELIGIBLE SUBSTITUTES: Need ${needed} to pair with ${healthyPlayer.name}. No valid candidates available on roster.`);
            }
            return null;
        }

        // Sort by average score (descending - best first)
        eligibleSubs.sort((a, b) => b.score - a.score);

        // Auto-sub selection (both awards, same rule): take the top 4 by recent
        // scoring average, pick uniformly at random among them (25% each, not
        // weighted toward the best) - competitive without being predictable, and
        // never risks landing on a player who never puts up points at all.
        const topPerformers = eligibleSubs.slice(0, Math.min(4, eligibleSubs.length));
        const selectedIndex = Math.floor(Math.random() * topPerformers.length);
        const selectedSub = topPerformers[selectedIndex];
        const rankText = ['1st', '2nd', '3rd', '4th'][selectedIndex];
        const experienceNote = awardType === 'nextup' ? ` (${selectedSub.yearsExp} yrs, ${selectedSub.position})` : '';

        console.log(`Selected ${selectedSub.name}${experienceNote} (${rankText} best: ${selectedSub.score.toFixed(1)} avg pts/wk over last 3 weeks) from top ${topPerformers.length} available for ${teamName}`);

        return selectedSub;
    }

    // True if this specific Sleeper player is on this team's LIVE roster right now.
    isPlayerOnTeamRoster(teamName, sleeperPlayerId) {
        const roster = this.leagueData.rosters.find(r => this.leagueData.userMap[r.owner_id] === teamName);
        return !!roster && !!sleeperPlayerId && roster.players.includes(sleeperPlayerId);
    }

    // Flat-model replacement selection: same top-4, flat-random-by-3-week-average
    // logic already verified for the old model (see findSubstitute), adapted to
    // take direct team/award/exclusion inputs instead of the old injuredPlayer/
    // originalDuo shapes duos no longer needs.
    async selectAutoReplacement(teamName, awardType, week, excludeSleeperIds, otherSlotInfo, kickoffBufferMinutes = 0, originalPlayerSleeperId = null) {
        const roster = this.leagueData.rosters.find(r => this.leagueData.userMap[r.owner_id] === teamName);
        if (!roster) {
            console.warn(`No roster found for ${teamName} - cannot select a replacement`);
            return null;
        }

        const validPositions = awardType === 'nextup'
            ? ['QB', 'RB', 'WR', 'TE', 'K']
            : awardType === 'boom'
                // Includes both Sleeper's broad IDP categories AND granular
                // NFL position labels - confirmed inconsistent across
                // players via a real support report (Danielle Hunter still
                // tagged "DE" rather than the broad "DL"). See the matching
                // comment on BOOM_POSITIONS in the Edge Functions' shared
                // eligibility.ts - keep both lists in sync.
                ? ['DL', 'LB', 'DB', 'DE', 'DT', 'NT', 'ILB', 'OLB', 'MLB', 'CB', 'S', 'FS', 'SS']
                : ['QB', 'RB', 'WR', 'TE'];

        // League rule: a replacement's own game must kick off at the same
        // time or later than the starter they're replacing's game -
        // otherwise you could swap in someone from an earlier game slot
        // and effectively already know how they did by the time the
        // starter's own game gets underway. Only enforced when both
        // kickoff times are actually known - if either is unresolvable
        // (unknown schedule data, or the original is on a bye with no
        // game to compare against), this specific check is skipped rather
        // than blocking every candidate outright, so an incomplete
        // schedule fetch can't take down auto-sub entirely. Compares the
        // raw, fixed kickoff Date objects directly (not "minutes from
        // now") - two players on the same NFL team share the literal same
        // kickoff, and comparing time-of-call-dependent values could flip
        // the result between two calls microseconds apart for what is
        // actually an identical timestamp.
        let originalKickoffDate = null;
        // The "not earlier than the player being replaced" rule only makes sense
        // while that player is still on this roster and playing for this duo.
        // A player who has left the team (traded or released) can't be peeked at,
        // so the slot is just empty. Applying the rule there blocked every
        // candidate whenever the departed player's own game was late in the week,
        // and left the slot empty even with eligible players available.
        if (originalPlayerSleeperId && roster.players.includes(originalPlayerSleeperId)) {
            const value = await this.getKickoffDate(originalPlayerSleeperId, week);
            if (value instanceof Date) originalKickoffDate = value;
        }

        const eligibleCandidates = [];

        for (const playerId of roster.players) {
            if (excludeSleeperIds.includes(playerId)) continue;

            const player = this.playersData[playerId];
            if (!player || !validPositions.includes(player.position)) continue;

            if (player.injury_status) {
                const status = player.injury_status.toLowerCase();
                if (['out', 'doubtful', 'ir', 'pup'].includes(status)) continue;
            }

            if (await this.isPlayerOnBye(playerId, week)) continue;

            // Can't add someone whose own game for this week has already
            // started. Season of Boom uses the buffered version of this
            // check (see isEligibleForSub) so auto-sub can trigger BEFORE
            // the exact kickoff moment, with a configurable safety margin.
            // Main Award/Next Up still use the original exact-kickoff
            // check unchanged - that retrofit is separate, deliberately
            // deferred work, not part of this change.
            if (awardType === 'boom') {
                if (!(await this.isEligibleForSub(playerId, week, kickoffBufferMinutes))) continue;
            } else {
                if (await this.hasPlayerGameStarted(playerId, week)) continue;
            }

            if (originalKickoffDate !== null) {
                const candidateKickoffDate = await this.getKickoffDate(playerId, week);
                if (candidateKickoffDate instanceof Date && candidateKickoffDate.getTime() < originalKickoffDate.getTime()) {
                    // Candidate's game starts strictly EARLIER than the
                    // original's - not allowed. Equal timestamps (same
                    // game, or two different games at the exact same
                    // slot) correctly pass through here.
                    continue;
                }
            }

            if (awardType === 'nextup' && !this.isNextUpEligibleExperience(player.years_exp || 0)) continue;

            // Season of Boom has no combo constraint at all - any 2 IDPs
            // freely, regardless of position overlap.
            if (otherSlotInfo && awardType !== 'boom') {
                const candidateInfo = { position: player.position, years: player.years_exp || 0 };
                const valid = awardType === 'main'
                    ? this.validateDuoCombination(otherSlotInfo.position, candidateInfo.position)
                    : this.isValidNextUpCombo(otherSlotInfo, candidateInfo);
                if (!valid) continue;
            }

            let totalScore = 0;
            let weeksCounted = 0;
            for (let w = Math.max(1, week - 2); w <= week; w++) {
                const weekScores = await this.getWeeklyScores(w);
                if (weekScores[playerId] !== undefined) {
                    totalScore += weekScores[playerId];
                    weeksCounted++;
                }
            }

            eligibleCandidates.push({
                id: playerId,
                name: `${player.first_name || ''} ${player.last_name || ''}`.trim(),
                position: player.position,
                yearsExp: player.years_exp || 0,
                score: weeksCounted > 0 ? totalScore / weeksCounted : 0
            });
        }

        if (eligibleCandidates.length === 0) {
            console.warn(`No eligible replacement found for ${teamName}/${awardType}`);
            return null;
        }

        eligibleCandidates.sort((a, b) => b.score - a.score);
        const topPerformers = eligibleCandidates.slice(0, Math.min(4, eligibleCandidates.length));
        const selectedIndex = Math.floor(Math.random() * topPerformers.length);
        const selected = topPerformers[selectedIndex];

        console.log(`Auto-selected ${selected.name} (${selected.score.toFixed(1)} avg pts/wk) for ${teamName}/${awardType} from top ${topPerformers.length}`);
        return selected;
    }

    // Bonus values, tier 1 (best-scoring winner that week) through tier 6
    // (worst-scoring winner). Ranges 3-15, with a deliberate gap at the top
    // (6 points between 1st and 2nd) so a standout week is clearly rewarded,
    // then a smoother taper down to the floor.
    static BONUS_TIERS = [15, 9, 7, 5, 4, 3];

    // Bonus matchups are a regular-season-only mechanic - the league's regular
    // season runs 14 weeks before playoffs begin. No matchups are generated
    // for week 15+.
    static REGULAR_SEASON_WEEKS = 14;

    // Standard round-robin "circle method": fixes one team, rotates the rest
    // around it across N-1 rounds. Every team plays every other team exactly
    // once per full cycle. This schedule is entirely separate from the real
    // Sleeper league's own matchups - built specifically for this bonus game.
    generateRoundRobinSchedule(teamNames) {
        const teams = [...teamNames];
        if (teams.length % 2 !== 0) teams.push(null); // odd team count - one bye per round
        const n = teams.length;
        if (n < 2) return [];

        const rounds = [];
        const fixed = teams[0];
        let rotating = teams.slice(1);

        for (let r = 0; r < n - 1; r++) {
            const roundPairs = [];
            const current = [fixed, ...rotating];
            for (let i = 0; i < n / 2; i++) {
                const a = current[i];
                const b = current[n - 1 - i];
                if (a !== null && b !== null) roundPairs.push([a, b]);
            }
            rounds.push(roundPairs);
            rotating.unshift(rotating.pop());
        }
        return rounds;
    }

    // Which 6 matchups are live for a given week. Sorted by roster_id (a
    // stable numeric ID within the league), not display_name - so a mid-season
    // team rename can never reshuffle the schedule. Cycles back to round 1
    // after a full round-robin (11 weeks for 12 teams) if the regular season
    // runs longer than that - but never generates matchups past the regular
    // season's final week (see REGULAR_SEASON_WEEKS). This is a regular-season
    // mechanic; it doesn't carry into playoffs.
    getBrownBellMatchupsForWeek(week) {
        if (week > BrownBellAutomator.REGULAR_SEASON_WEEKS) return [];

        const sortedTeamNames = [...(this.leagueData?.rosters || [])]
            .sort((a, b) => a.roster_id - b.roster_id)
            .map(r => this.leagueData.userMap[r.owner_id])
            .filter(Boolean);

        const schedule = this.generateRoundRobinSchedule(sortedTeamNames);
        if (schedule.length === 0) return [];

        const roundIndex = (week - 1) % schedule.length;
        return schedule[roundIndex];
    }

    // Given this week's matchups and each team's Main Award total for the
    // week, ranks the 6 winning (or tied) scores into tiers 1-6 and assigns
    // bonus points. A tie means both teams "win" their matchup and split that
    // tier's bonus evenly - never a coin flip, never zero for either side.
    computeBrownBellBonuses(matchups, weekTotalsByTeam) {
        const outcomes = matchups.map(([teamA, teamB]) => {
            const scoreA = weekTotalsByTeam[teamA] ?? 0;
            const scoreB = weekTotalsByTeam[teamB] ?? 0;
            if (scoreA > scoreB) return { teamA, teamB, winners: [teamA], score: scoreA, tied: false };
            if (scoreB > scoreA) return { teamA, teamB, winners: [teamB], score: scoreB, tied: false };
            return { teamA, teamB, winners: [teamA, teamB], score: scoreA, tied: true };
        });

        const ranked = [...outcomes].sort((x, y) => y.score - x.score);
        const resultsByTeam = {};

        ranked.forEach((outcome, i) => {
            const tier = i + 1;
            const tierBonus = BrownBellAutomator.BONUS_TIERS[i];

            for (const team of [outcome.teamA, outcome.teamB]) {
                const opponent = team === outcome.teamA ? outcome.teamB : outcome.teamA;
                const teamScore = weekTotalsByTeam[team] ?? 0;
                const opponentScore = weekTotalsByTeam[opponent] ?? 0;
                const isWinner = outcome.winners.includes(team);

                resultsByTeam[team] = {
                    opponent,
                    teamScore,
                    opponentScore,
                    outcome: outcome.tied ? 'tie' : (isWinner ? 'win' : 'loss'),
                    tier: isWinner ? tier : null,
                    bonusPoints: !isWinner ? 0 : (outcome.tied ? tierBonus / 2 : tierBonus)
                };
            }
        });

        return resultsByTeam;
    }

    // Builds the full content payload for a week's shareable recap, once
    // that week's matchups have all gone final. A deliberate simplification
    // from the frontend's own "Matchup of the Week" logic (which restricts
    // candidates to the top half of teams by cumulative score before
    // picking the closest gap among them) - here it's simply the closest
    // score gap among all 6 matchups, full stop. That's a reasonable
    // narrative substitute for a one-off recap and avoids needing to port
    // the frontend's whole cumulative-ranking machinery just for this.
    async buildWeeklyRecap(week, brownBellMatchups, brownBellBonuses, allScores, allPlayerIds) {
        const mainSubInfo = await this.buildSubInfoMapForWeek(week, 'main');

        const matchupSummaries = brownBellMatchups.map(([teamA, teamB]) => {
            const resultA = brownBellBonuses[teamA] || {};
            const resultB = brownBellBonuses[teamB] || {};
            const scoreA = resultA.teamScore ?? 0;
            const scoreB = resultB.teamScore ?? 0;
            const winner = resultA.outcome === 'win' ? teamA : (resultB.outcome === 'win' ? teamB : null); // null = tie
            const tier = resultA.tier !== null && resultA.tier !== undefined ? resultA.tier : resultB.tier;
            const bonus = resultA.tier !== null && resultA.tier !== undefined ? resultA.bonusPoints : resultB.bonusPoints;
            return {
                teamA, teamB, scoreA, scoreB, winner, tier: tier ?? null, bonus: bonus ?? 0, margin: Math.abs(scoreA - scoreB),
                // Which two players each team's duo actually was this week -
                // added after a real reported case where the recap showed
                // nothing but owner names, with none of the actual duo
                // players that made the week interesting in the first place.
                // Each player line also carries isSub/subSource/
                // originalPlayerName (via mainSubInfo) - a separate real
                // request to see who subbed in and for whom directly in
                // the recap.
                playersA: this.getTeamPlayersForWeek(teamA, 'main', week, allScores, allPlayerIds, mainSubInfo),
                playersB: this.getTeamPlayersForWeek(teamB, 'main', week, allScores, allPlayerIds, mainSubInfo)
            };
        });

        const matchupOfTheWeek = matchupSummaries.length > 0
            ? matchupSummaries.reduce((closest, m) => (m.margin < closest.margin ? m : closest))
            : null;
        const biggestBlowout = matchupSummaries.length > 0
            ? matchupSummaries.reduce((biggest, m) => (m.margin > biggest.margin ? m : biggest))
            : null;

        const mainTopScorer = this.findTopScorerForWeek(week, 'main', allScores, allPlayerIds);
        const biggestUpset = await this.findBiggestUpsetForWeek(week, matchupSummaries, allScores);
        if (biggestUpset) {
            biggestUpset.winnerPlayers = this.getTeamPlayersForWeek(biggestUpset.winner, 'main', week, allScores, allPlayerIds, mainSubInfo);
            biggestUpset.loserPlayers = this.getTeamPlayersForWeek(biggestUpset.loser, 'main', week, allScores, allPlayerIds, mainSubInfo);
        }
        const leaguePredictions = await this.buildLeaguePredictionsForWeek(week, matchupSummaries);
        const mainStandingsTop3 = await this.buildStandingsTop3ThroughWeek(week, 'main', allScores, allPlayerIds, mainSubInfo);

        // Next Up and Season of Boom have no opponent, tier, bonus, or
        // prediction mechanic at all - each is simply a standalone
        // season-long point race per team. Rather than the single Top
        // Scorer stat these used to get (a real reported gap - they felt
        // thin compared to Main Award's richer recap), each now gets a
        // fuller set of 5 categories built from the same underlying data.
        const nextupRecap = await this.buildSimpleAwardRecap(week, 'nextup', allScores, allPlayerIds);
        const boomRecap = await this.buildSimpleAwardRecap(week, 'boom', allScores, allPlayerIds);

        return {
            week,
            main: {
                matchupOfTheWeek,
                matchups: matchupSummaries,
                biggestBlowout,
                topScorer: mainTopScorer,
                biggestUpset,
                leaguePredictions,
                standingsTop3: mainStandingsTop3
            },
            nextup: nextupRecap,
            boom: boomRecap
        };
    }

    // All 5 recap categories for an award with no matchup mechanic (Next
    // Up, Season of Boom): Top Scorer (existing), plus 4 new ones -
    // Critical Sub of the Week, Bounce Back, Cold Streak, and Positional
    // Powerhouse - each described in detail on its own helper method
    // below. Consolidated into one method (rather than 5 separate calls
    // at the buildWeeklyRecap call site) since Next Up and Boom are
    // computed identically, just with a different awardType.
    async buildSimpleAwardRecap(week, awardType, allScores, allPlayerIds) {
        const subInfo = await this.buildSubInfoMapForWeek(week, awardType);
        const topScorer = this.findTopScorerForWeek(week, awardType, allScores, allPlayerIds);
        const criticalSub = await this.findCriticalSubForWeek(week, awardType, allScores);
        const { bounceBack, coldStreak } = this.findBounceBackAndColdStreak(week, awardType, allScores, allPlayerIds);
        const positionalPowerhouse = this.findPositionalPowerhouseForWeek(week, awardType, allScores, allPlayerIds);
        const standingsTop3 = await this.buildStandingsTop3ThroughWeek(week, awardType, allScores, allPlayerIds, subInfo);

        return { topScorer, criticalSub, bounceBack, coldStreak, positionalPowerhouse, standingsTop3 };
    }

    // Best-performing substitute among any substitutions that took effect
    // THIS specific week, for a given award - a real requested category
    // ("Critical Sub of the Week") that didn't exist in any form before.
    // Returns null on a week with no substitutions at all, which is the
    // common case most weeks.
    async findCriticalSubForWeek(week, awardType, allScores) {
        const subs = await this.dataLayer.getSubstitutionsStartingWeek(week, awardType);
        if (subs.length === 0) return null;

        let best = null;
        for (const sub of subs) {
            const points = allScores[awardType]?.[sub.teamName]?.[week]?.[sub.player_index];
            if (points === undefined || points === null) continue;
            if (!best || points > best.points) {
                best = {
                    teamName: sub.teamName,
                    playerName: sub.substitute_name,
                    playerPosition: sub.substitute_position,
                    points,
                    originalName: sub.original_name,
                    source: sub.source
                };
            }
        }
        return best;
    }

    // Every player's own weekly point history for an award, through a
    // given week, keyed by sleeperId rather than team+slot - deliberately
    // NOT tied to whichever team/slot a player currently sits in, since a
    // player's own scoring history is theirs regardless of a substitution
    // moving them in or out of a specific duo along the way. Backs both
    // findBounceBackAndColdStreak below and could back future
    // player-history stats without re-scanning allScores again.
    buildPlayerWeeklyHistoryMap(awardType, week, allScores, allPlayerIds) {
        const history = new Map(); // sleeperId -> Map<week, { points, teamName }>
        for (const teamName of Object.keys(this.knownDuos[awardType] || {})) {
            for (let w = 1; w <= week; w++) {
                for (let index = 0; index < 2; index++) {
                    const sleeperId = allPlayerIds[awardType]?.[teamName]?.[w]?.[index];
                    const points = allScores[awardType]?.[teamName]?.[w]?.[index];
                    if (!sleeperId || points === undefined || points === null) continue;
                    if (!history.has(sleeperId)) history.set(sleeperId, new Map());
                    history.get(sleeperId).set(w, { points, teamName });
                }
            }
        }
        return history;
    }

    // Biggest positive (Bounce Back) and negative (Cold Streak) jump from
    // a player's own prior-weeks average, this week - two new, symmetric
    // requested categories. Both null on week 1 (or for a player's first
    // week on any current duo), same reasoning as biggestUpset - there's
    // no prior data yet to call a jump meaningful against. Also null if
    // the biggest swing found isn't actually in the relevant direction
    // (e.g. every player's week was unremarkable, so the "biggest
    // positive delta" is still negative) - reporting a technically-largest
    // but not-actually-a-bounce-back number would be misleading.
    findBounceBackAndColdStreak(week, awardType, allScores, allPlayerIds) {
        const history = this.buildPlayerWeeklyHistoryMap(awardType, week, allScores, allPlayerIds);

        let bounceBack = null, bounceBackDelta = -Infinity;
        let coldStreak = null, coldStreakDelta = Infinity;

        for (const [sleeperId, weekMap] of history) {
            const thisWeekEntry = weekMap.get(week);
            if (!thisWeekEntry) continue;
            const priorWeeks = [...weekMap.entries()].filter(([w]) => w < week);
            if (priorWeeks.length === 0) continue;

            const priorAverage = priorWeeks.reduce((sum, [, e]) => sum + e.points, 0) / priorWeeks.length;
            const delta = thisWeekEntry.points - priorAverage;
            const playerInfo = this.playersData[sleeperId];
            const entry = {
                teamName: thisWeekEntry.teamName,
                playerName: playerInfo ? `${playerInfo.first_name || ''} ${playerInfo.last_name || ''}`.trim() : 'Unknown',
                playerPosition: playerInfo?.position || '',
                points: thisWeekEntry.points,
                priorAverage
            };

            if (delta > bounceBackDelta) { bounceBackDelta = delta; bounceBack = entry; }
            if (delta < coldStreakDelta) { coldStreakDelta = delta; coldStreak = entry; }
        }

        return {
            bounceBack: bounceBackDelta > 0 ? bounceBack : null,
            coldStreak: coldStreakDelta < 0 ? coldStreak : null
        };
    }

    // Which position (QB/RB/WR/TE/etc.) combined for the most points
    // league-wide this week, among this award's current duos - a new,
    // lighthearted category that works even on week 1 (no prior-week
    // data needed at all, unlike Bounce Back/Cold Streak/Biggest Upset).
    findPositionalPowerhouseForWeek(week, awardType, allScores, allPlayerIds) {
        const totalsByPosition = {};
        for (const teamName of Object.keys(this.knownDuos[awardType] || {})) {
            for (let index = 0; index < 2; index++) {
                const points = allScores[awardType]?.[teamName]?.[week]?.[index];
                const sleeperId = allPlayerIds[awardType]?.[teamName]?.[week]?.[index];
                if (!sleeperId || points === undefined || points === null) continue;
                const position = this.playersData[sleeperId]?.position || 'Unknown';
                totalsByPosition[position] = (totalsByPosition[position] || 0) + points;
            }
        }
        const positions = Object.keys(totalsByPosition);
        if (positions.length === 0) return null;
        const bestPosition = positions.reduce((a, b) => (totalsByPosition[a] > totalsByPosition[b] ? a : b));
        return { position: bestPosition, totalPoints: totalsByPosition[bestPosition] };
    }

    // Both of a team's current duo players for a given award/week, with
    // name/position/points - the shared building block behind every
    // player-level enrichment in the recap (matchup cards, the upset,
    // and every award's standings snapshot), so all of them stay
    // consistent with each other rather than each formatting players
    // slightly differently.
    //
    // subInfoByTeamSlot (optional) marks a player line as a sub - keyed by
    // `${teamName}|${playerIndex}`, from getActiveSubstitutionsForWeek -
    // a real requested feature: owners wanted to see who subbed in and
    // for whom directly in the recap, not just via Critical Sub's single
    // best-performing sub.
    getTeamPlayersForWeek(teamName, awardType, week, allScores, allPlayerIds, subInfoByTeamSlot = null) {
        const players = [];
        for (let index = 0; index < 2; index++) {
            const points = allScores[awardType]?.[teamName]?.[week]?.[index];
            const sleeperId = allPlayerIds[awardType]?.[teamName]?.[week]?.[index];
            if (!sleeperId) continue;
            const playerInfo = this.playersData[sleeperId];
            const subInfo = subInfoByTeamSlot?.get(`${teamName}|${index}`);
            players.push({
                playerName: playerInfo ? `${playerInfo.first_name || ''} ${playerInfo.last_name || ''}`.trim() : 'Unknown',
                playerPosition: playerInfo?.position || '',
                points: points ?? 0,
                isSub: !!subInfo,
                subSource: subInfo?.source ?? null,
                originalPlayerName: subInfo?.original_name ?? null,
                // Same standby-detection prefix the Teams/History/Showdown
                // tabs all already use, so the recap agrees with all three
                // on what counts - a standby is neither an owner's manual
                // swap nor the normal auto-sub, so lumping it into "Sub"
                // misstates why the player was actually in the slot.
                isStandby: !!subInfo?.reason?.startsWith('Standby activated')
            });
        }
        return players;
    }

    // Builds the `${teamName}|${playerIndex}` -> sub info lookup map that
    // getTeamPlayersForWeek's subInfoByTeamSlot expects, from a single
    // getActiveSubstitutionsForWeek query - fetched once per (week,
    // awardType) rather than re-querying on every getTeamPlayersForWeek
    // call, since a single recap calls that many times across matchups,
    // the upset, and every standings row.
    async buildSubInfoMapForWeek(week, awardType) {
        const subs = await this.dataLayer.getActiveSubstitutionsForWeek(week, awardType);
        const map = new Map();
        for (const sub of subs) {
            map.set(`${sub.teamName}|${sub.player_index}`, { source: sub.source, original_name: sub.original_name, reason: sub.reason });
        }
        return map;
    }

    // Best individual performance among a given award's current duo
    // players this week - not a league-wide "best of any rostered player"
    // stat like Sleeper's own report, since each award here specifically
    // only ever tracks its own 24 players (12 teams x 2) to begin with.
    findTopScorerForWeek(week, awardType, allScores, allPlayerIds) {
        let topScorer = null;
        for (const teamName of Object.keys(this.knownDuos[awardType] || {})) {
            for (let index = 0; index < 2; index++) {
                const points = allScores[awardType]?.[teamName]?.[week]?.[index];
                const sleeperId = allPlayerIds[awardType]?.[teamName]?.[week]?.[index];
                if (points === undefined || points === null || !sleeperId) continue;
                if (!topScorer || points > topScorer.points) {
                    const playerInfo = this.playersData[sleeperId];
                    topScorer = {
                        teamName,
                        playerName: playerInfo ? `${playerInfo.first_name || ''} ${playerInfo.last_name || ''}`.trim() : 'Unknown',
                        playerPosition: playerInfo?.position || '',
                        points
                    };
                }
            }
        }
        return topScorer;
    }

    // The winning team with the lowest pre-week win probability, using the
    // same statistical model as the frontend's own win probability display
    // (see win-probability.js) - genuinely meaningful only once some prior
    // weeks of scoring history exist, so returns null on a week where no
    // matchup has a computable probability at all (most notably week 1,
    // where nothing but a league-wide fallback exists yet, and that
    // fallback alone can't distinguish any team from another).
    //
    // Main Award only - Next Up and Season of Boom have no matchup or
    // winner concept to evaluate an "upset" against at all.
    async findBiggestUpsetForWeek(week, matchupSummaries, allScores) {
        const getWeeklyTotalsBeforeWeek = (teamName) => {
            const totals = [];
            for (let w = 1; w < week; w++) {
                const byIndex = allScores.main[teamName]?.[w];
                if (!byIndex) continue;
                const weekTotal = Object.values(byIndex).reduce((sum, p) => sum + (p || 0), 0);
                totals.push(weekTotal);
            }
            return totals;
        };

        const allPriorValues = [];
        for (const teamName of Object.keys(this.knownDuos.main || {})) {
            allPriorValues.push(...getWeeklyTotalsBeforeWeek(teamName));
        }
        let leagueMean = null, leagueStdev = null;
        if (allPriorValues.length > 0) {
            leagueMean = allPriorValues.reduce((a, b) => a + b, 0) / allPriorValues.length;
            if (allPriorValues.length >= 2) {
                const variance = allPriorValues.reduce((s, x) => s + (x - leagueMean) ** 2, 0) / (allPriorValues.length - 1);
                leagueStdev = Math.sqrt(variance);
            }
        }

        let biggestUpset = null;
        for (const m of matchupSummaries) {
            if (!m.winner || m.winner === undefined) continue; // skip ties - no single winner to evaluate
            const loser = m.winner === m.teamA ? m.teamB : m.teamA;
            const statsWinner = computeTeamStats(getWeeklyTotalsBeforeWeek(m.winner), leagueMean, leagueStdev);
            const statsLoser = computeTeamStats(getWeeklyTotalsBeforeWeek(loser), leagueMean, leagueStdev);
            const winnerProbability = computeWinProbability(statsWinner, statsLoser);
            if (winnerProbability === null) continue;

            if (!biggestUpset || winnerProbability < biggestUpset.winnerProbability) {
                biggestUpset = {
                    winner: m.winner,
                    loser,
                    winnerProbability,
                    scoreWinner: m.winner === m.teamA ? m.scoreA : m.scoreB,
                    scoreLoser: m.winner === m.teamA ? m.scoreB : m.scoreA
                };
            }
        }
        return biggestUpset;
    }

    // League-wide prediction accuracy: for each matchup, whichever side got
    // the majority of votes is "the league's pick" - correct if that side
    // actually won, wrong otherwise. Distinct from (and unrelated to) any
    // individual owner's own prediction bonus - this is purely about
    // whether the room as a whole called it right.
    //
    // Main Award only - the prediction poll only ever exists for Main
    // Award matchups to begin with.
    async buildLeaguePredictionsForWeek(week, matchupSummaries) {
        const votes = await this.dataLayer.getMatchupPredictionsForWeek(week);
        if (votes.length === 0) return null;

        let correct = 0, wrong = 0;
        const matchups = [];

        for (const m of matchupSummaries) {
            const matchingVotes = votes.filter(v =>
                (v.teamAName === m.teamA && v.teamBName === m.teamB) ||
                (v.teamAName === m.teamB && v.teamBName === m.teamA)
            );
            if (matchingVotes.length === 0) continue;

            const votesForA = matchingVotes.filter(v => v.predictedWinnerName === m.teamA).length;
            const votesForB = matchingVotes.length - votesForA;
            const percentA = (votesForA / matchingVotes.length) * 100;
            const percentB = (votesForB / matchingVotes.length) * 100;
            // A dead-even split has no real "league pick" to grade.
            const leaguePick = votesForA > votesForB ? m.teamA : (votesForB > votesForA ? m.teamB : null);
            const leagueCorrect = leaguePick !== null && m.winner !== null ? leaguePick === m.winner : null;

            if (leagueCorrect === true) correct++;
            if (leagueCorrect === false) wrong++;

            matchups.push({ teamA: m.teamA, teamB: m.teamB, percentA, percentB, winner: m.winner, leagueCorrect });
        }

        if (matchups.length === 0) return null;
        return { record: { correct, wrong }, matchups };
    }

    // Top 3 teams for a given award, by season points through this week -
    // Main Award additionally adds its accumulated bonus points on top
    // (deliberately NOT including prediction-poll bonus points; see the
    // comment on dataLayer.getBonusTotalsThroughWeek for why, and when
    // that could start to matter). Next Up and Season of Boom have no
    // bonus mechanic at all, so bonusTotal is always 0 for those and
    // "combined" is just the season total.
    async buildStandingsTop3ThroughWeek(week, awardType, allScores, allPlayerIds, subInfoByTeamSlot = null) {
        const seasonTotals = {};
        for (const teamName of Object.keys(this.knownDuos[awardType] || {})) {
            let total = 0;
            for (let w = 1; w <= week; w++) {
                const byIndex = allScores[awardType]?.[teamName]?.[w];
                if (!byIndex) continue;
                total += Object.values(byIndex).reduce((sum, p) => sum + (p || 0), 0);
            }
            seasonTotals[teamName] = total;
        }

        const bonusTotals = awardType === 'main' ? await this.dataLayer.getBonusTotalsThroughWeek(week) : {};

        const ranked = Object.keys(seasonTotals)
            .map(teamName => {
                const seasonTotal = seasonTotals[teamName];
                const bonusTotal = bonusTotals[teamName] || 0;
                return { teamName, seasonTotal, bonusTotal, combined: seasonTotal + bonusTotal };
            })
            .sort((a, b) => b.combined - a.combined)
            .slice(0, 3)
            .map((row, i) => ({
                rank: i + 1,
                ...row,
                // This week's players specifically, not necessarily every
                // player who contributed to the season total - duos can
                // change over a season, so the current pairing is what's
                // actually meaningful to show alongside a live standing.
                players: this.getTeamPlayersForWeek(row.teamName, awardType, week, allScores, allPlayerIds, subInfoByTeamSlot)
            }));

        return ranked;
    }

    // The core decision engine for the duos-as-source-of-truth model. For every
    // duo slot: skip if not locked yet (pre-lock is fully owner-editable, the
    // automation stays out of it entirely). Once locked, freeze the original
    // player one time. Then classify: still rostered + healthy -> do nothing;
    // still rostered + genuinely injured -> temporary (unconditional, unlimited,
    // auto-reverts to the frozen original once they're healthy again); not on
    // the roster at all -> permanent (trade/release), gated by the team's
    // per-award permanent-swap budget. A temporary situation always
    // auto-fills immediately, for all three awards - a slot left blank
    // while waiting would show as empty on the Showdown tab's weekly
    // matchup and prediction poll, misleading anyone trying to vote that
    // week. A permanent departure instead clears the slot and gives the
    // owner a real window to pick their own replacement, with auto-sub as a
    // safety net that only kicks in once the best remaining candidate's own
    // kickoff is imminent (see isEligibleForSub's buffer) - originally
    // Season of Boom-only, now the universal pattern for all three awards.
    // resolveVacancy is shared between the initial detection (in
    // processDuoSlots below) and the periodic re-check of an already-vacant
    // slot (checkPendingVacancy) - both need the identical decision, just
    // with different wording depending on what caused the vacancy.
    async resolveVacancy(teamName, awardType, playerIndex, excludeIds, otherSlotInfo, originalPlayerSleeperId, currentPlayerName, currentPlayerPosition, reasonWhenWaiting, reasonWhenAutoFilled, reasonWhenNoneAvailable, eventTypeWaiting, eventTypeAutoFilled, week, existingSubstitutions, injuryUpdateEntry = null) {
        const bestCandidate = await this.selectAutoReplacement(teamName, awardType, week, excludeIds, otherSlotInfo, 0, originalPlayerSleeperId);

        if (!bestCandidate) {
            // Repeats identically on every run until either a candidate
            // appears or the owner acts - guarded the same way as the
            // injury/departure "left in slot" cases above.
            if (!this.alreadyLoggedThisWeek(existingSubstitutions, teamName, awardType, playerIndex, week, reasonWhenNoneAvailable)) {
                await this.dataLayer.logSubstitution({
                    teamName, awardType, playerIndex,
                    originalName: currentPlayerName, originalPosition: currentPlayerPosition,
                    substituteName: null, substitutePlayerId: null, substitutePosition: null,
                    week, source: 'auto', reason: reasonWhenNoneAvailable, noReplacementAvailable: true
                });
            }
            return { type: 'no-replacement', teamName, awardType };
        }

        // 15-minute buffer: the automation's own safety margin before it
        // steps in, wider than the owner's tighter 1-minute manual window
        // (enforced separately, in set-duo) since this only checks
        // periodically rather than continuously.
        const stillHasTime = await this.isEligibleForSub(bestCandidate.id, week, 15);

        if (stillHasTime) {
            // Clear but PRESERVE the row (sleeper_player_id: null, not a
            // deleted row) so original_sleeper_player_id survives for the
            // revert check and this same vacancy can be re-evaluated on a
            // later run without losing track of who was originally here.
            await this.dataLayer.upsertDuoSlot({
                teamName, awardType, playerIndex,
                playerName: null, playerPosition: null, sleeperPlayerId: null, source: 'auto'
            });
            // Same repeating-state risk as above - "still waiting, plenty
            // of time" can hold true for many consecutive runs before
            // kickoff actually approaches.
            if (!this.alreadyLoggedThisWeek(existingSubstitutions, teamName, awardType, playerIndex, week, reasonWhenWaiting)) {
                await this.dataLayer.logSubstitution({
                    teamName, awardType, playerIndex,
                    originalName: currentPlayerName, originalPosition: currentPlayerPosition,
                    substituteName: null, substitutePlayerId: null, substitutePosition: null,
                    week, source: 'auto', reason: reasonWhenWaiting
                });
            }
            return { type: eventTypeWaiting, teamName, awardType };
        }

        await this.dataLayer.upsertDuoSlot({
            teamName, awardType, playerIndex,
            playerName: bestCandidate.name, playerPosition: bestCandidate.position,
            // Same reasoning as the other permanent-departure auto-fill
            // above - this pick becomes the new frozen original, not the
            // player who already left the roster.
            sleeperPlayerId: bestCandidate.id, originalSleeperPlayerId: bestCandidate.id, source: 'auto'
        });
        // Keeps the later batched injuryStatusUpdates write in sync with
        // what upsertDuoSlot just wrote directly - without this, that
        // later call would stomp the correct, just-written status back
        // to whoever occupied this slot at the START of this run. Only
        // ever passed when reached from the main loop (a fresh permanent
        // departure detected and auto-filled this same run) -
        // checkPendingVacancy's own call never needs this, since a row
        // with no current occupant never got pushed to
        // injuryStatusUpdates in the first place this run.
        if (injuryUpdateEntry) {
            injuryUpdateEntry.injuryStatus = this.playersData[bestCandidate.id]?.injury_status || null;
        }
        await this.dataLayer.logSubstitution({
            teamName, awardType, playerIndex,
            originalName: currentPlayerName, originalPosition: currentPlayerPosition,
            substituteName: bestCandidate.name, substitutePlayerId: bestCandidate.id, substitutePosition: bestCandidate.position,
            week, source: 'auto', reason: reasonWhenAutoFilled
        });
        return { type: eventTypeAutoFilled, teamName, awardType, replacement: bestCandidate.name };
    }

    // Periodic re-check for ANY award's slot that's ALREADY empty (from a
    // prior run's clear-and-wait decision above). A slot that's simply
    // never been set at all (no frozen original) is untouched by this - the
    // owner just hasn't made their initial pick yet, nothing pending to
    // resolve.
    async checkPendingVacancy(row, week, byTeamAward, existingSubstitutions) {
        if (!row.originalSleeperPlayerId) return null;

        const originalPlayer = this.playersData[row.originalSleeperPlayerId];
        const originalOnRoster = this.isPlayerOnTeamRoster(row.teamName, row.originalSleeperPlayerId);
        const originalStatus = (originalPlayer?.injury_status || '').toLowerCase();
        const originalHealthy = originalOnRoster && !['out', 'doubtful', 'ir', 'pup'].includes(originalStatus);

        // A genuinely permanent departure can never pass originalOnRoster
        // (they're gone from this team's roster for good), so this revert
        // path is naturally safe for temporary vacancies only - no separate
        // "was this temporary or permanent" tracking needed.
        if (originalHealthy) {
            const originalName = `${originalPlayer.first_name || ''} ${originalPlayer.last_name || ''}`.trim();
            await this.dataLayer.upsertDuoSlot({
                teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                playerName: originalName, playerPosition: originalPlayer.position,
                sleeperPlayerId: row.originalSleeperPlayerId, source: 'auto'
            });
            await this.dataLayer.logSubstitution({
                teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                originalName: '(pending vacancy)', originalPosition: '-',
                substituteName: originalName, substitutePlayerId: row.originalSleeperPlayerId, substitutePosition: originalPlayer.position,
                week, source: 'auto', reason: 'Reverted to original player - healthy again'
            });
            return { type: 'reverted', teamName: row.teamName, awardType: row.awardType };
        }

        const pairRow = byTeamAward[`${row.teamName}|${row.awardType}`]?.[row.playerIndex === 0 ? 1 : 0];
        const otherSlotInfo = pairRow?.sleeperPlayerId
            ? {
                position: this.playersData[pairRow.sleeperPlayerId]?.position || pairRow.playerPosition,
                years: this.playersData[pairRow.sleeperPlayerId]?.years_exp || 0
            }
            : null;

        // Cross-award exclusivity - a player already used in this team's
        // OTHER award (main<->nextup only; boom's IDP positions never
        // overlap with either) can never be picked here either.
        const otherAwardType = row.awardType === 'main' ? 'nextup' : row.awardType === 'nextup' ? 'main' : null;
        const otherAwardRows = otherAwardType ? (byTeamAward[`${row.teamName}|${otherAwardType}`] || {}) : {};
        const otherAwardPlayerIds = [otherAwardRows[0]?.sleeperPlayerId, otherAwardRows[1]?.sleeperPlayerId].filter(Boolean);

        const excludeIds = [pairRow?.sleeperPlayerId, ...otherAwardPlayerIds].filter(Boolean);

        return this.resolveVacancy(
            row.teamName, row.awardType, row.playerIndex, excludeIds, otherSlotInfo, row.originalSleeperPlayerId, '(pending vacancy)', '-',
            'Still awaiting owner pick - plenty of time before kickoff',
            'Auto-sub - kickoff approaching, no owner pick made',
            'No eligible replacement currently available - still waiting',
            'permanent-cleared-for-owner', 'permanent-auto-fill', week, existingSubstitutions
        );
    }

    // Each award's permanent-swap budget is independent (see
    // 022-per-award-permanent-swaps.sql) - a departure in one award has no
    // effect on the other two's budgets.
    async processDuoSlots(week, existingSubstitutions) {
        existingSubstitutions = existingSubstitutions || [];
        const duoRows = await this.dataLayer.loadDuoRows();
        const events = [];
        // Captured for EVERY row with a resolved player, locked or not - this
        // is purely a display field for the Teams tab's injury dots, separate
        // from the lock/substitution decisions below.
        const injuryStatusUpdates = [];
        // Pre-lock only - a locked row's departure is actively resolved
        // (cleared/auto-filled) by the logic below instead, never just
        // flagged. See 027-duo-player-departed.sql.
        const departedFlagUpdates = [];

        const byTeamAward = {};
        for (const row of duoRows) {
            const key = `${row.teamName}|${row.awardType}`;
            byTeamAward[key] = byTeamAward[key] || {};
            byTeamAward[key][row.playerIndex] = row;
        }

        for (const row of duoRows) {
            if (!row.sleeperPlayerId) {
                const event = await this.checkPendingVacancy(row, week, byTeamAward, existingSubstitutions);
                if (event) events.push(event);
                continue;
            }

            const player = this.playersData[row.sleeperPlayerId];
            if (!player) {
                console.warn(`Could not resolve player ${row.sleeperPlayerId} for ${row.teamName}/${row.awardType}`);
                continue;
            }

            // originalInjuryStatus/irPupWeeksUntilPermanent default to
            // null and are only ever filled in later, in the auto-revert
            // check below, once row.originalSleeperPlayerId is known to
            // differ from the current occupant - kept as a live object
            // reference (not re-pushed) so that later code in this same
            // row's processing can set them without a second array entry.
            const injuryUpdateEntry = { rowId: row.rowId, injuryStatus: player.injury_status || null, originalInjuryStatus: null, irPupWeeksUntilPermanent: null };
            injuryStatusUpdates.push(injuryUpdateEntry);

            // Locks are for the SEASON - always checked against week 1, matching
            // the Edge Functions (get-eligible-roster/set-duo) exactly.
            const locked = await this.hasPlayerGameStarted(row.sleeperPlayerId, 1);
            if (!locked) {
                // Pre-lock slots are otherwise left alone below (fully
                // owner-editable) - but the display shouldn't keep showing
                // a player who has already left this roster (e.g. a
                // fantasy trade before their game locks) with nothing
                // indicating so. This is read-only awareness, not a
                // substitution - the owner still has to actually change
                // their own pick; this just makes it obvious they need to.
                const stillOnRoster = this.isPlayerOnTeamRoster(row.teamName, row.sleeperPlayerId);
                if (!!row.playerDeparted !== !stillOnRoster) {
                    departedFlagUpdates.push({ rowId: row.rowId, departed: !stillOnRoster });
                }
                continue;
            }

            // Once locked, departure is actively resolved (cleared/auto-filled)
            // by the logic below rather than just flagged - clear any stale
            // flag left over from when this row was still pre-lock.
            if (row.playerDeparted) {
                departedFlagUpdates.push({ rowId: row.rowId, departed: false });
            }

            if (!row.originalSleeperPlayerId) {
                await this.dataLayer.freezeOriginalPlayer(row.rowId, row.sleeperPlayerId);
                row.originalSleeperPlayerId = row.sleeperPlayerId;
            }

            const pairRow = byTeamAward[`${row.teamName}|${row.awardType}`]?.[row.playerIndex === 0 ? 1 : 0];
            const otherSlotInfo = pairRow?.sleeperPlayerId
                ? {
                    position: this.playersData[pairRow.sleeperPlayerId]?.position || pairRow.playerPosition,
                    years: this.playersData[pairRow.sleeperPlayerId]?.years_exp || 0
                }
                : null;

            // Cross-award exclusivity - a player already used in this team's
            // OTHER award can never be auto-filled into this one too.
            const otherAwardType = row.awardType === 'main' ? 'nextup' : 'main';
            const otherAwardRows = byTeamAward[`${row.teamName}|${otherAwardType}`] || {};
            const otherAwardPlayerIds = [otherAwardRows[0]?.sleeperPlayerId, otherAwardRows[1]?.sleeperPlayerId].filter(Boolean);

            const excludeIds = [row.sleeperPlayerId, pairRow?.sleeperPlayerId, ...otherAwardPlayerIds].filter(Boolean);

            // League rule: if the original pick plays, he counts, no
            // matter who holds the slot or how they got there (owner
            // pick, standby, auto-sub). Only a player gone for good
            // (traded or released) is exempt, which the roster check
            // covers. Sleeper reports points only, so "played" means
            // non-zero points. An exact 0 can't be told apart from a
            // scratch, so it keeps the current occupant. Checked before
            // the this-week-started guard below because the sub's game
            // can kick off before the original's.
            if (row.originalSleeperPlayerId
                && row.sleeperPlayerId !== row.originalSleeperPlayerId
                && this.isPlayerOnTeamRoster(row.teamName, row.originalSleeperPlayerId)) {
                const weekPoints = await this.getWeeklyScores(week);
                const originalPoints = weekPoints[row.originalSleeperPlayerId];
                if (originalPoints !== undefined && originalPoints !== 0) {
                    const originalPlayer = this.playersData[row.originalSleeperPlayerId];
                    const originalName = `${originalPlayer?.first_name || ''} ${originalPlayer?.last_name || ''}`.trim();
                    await this.dataLayer.upsertDuoSlot({
                        teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                        playerName: originalName, playerPosition: originalPlayer?.position || row.playerPosition,
                        sleeperPlayerId: row.originalSleeperPlayerId, source: 'auto'
                    });
                    injuryUpdateEntry.injuryStatus = originalPlayer?.injury_status || null;
                    injuryUpdateEntry.originalInjuryStatus = null;
                    injuryUpdateEntry.irPupWeeksUntilPermanent = null;
                    await this.dataLayer.logSubstitution({
                        teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                        originalName: row.playerName, originalPosition: row.playerPosition,
                        substituteName: originalName, substitutePlayerId: row.originalSleeperPlayerId, substitutePosition: originalPlayer?.position || row.playerPosition,
                        week, source: 'auto', reason: 'Reverted to original player - original played'
                    });
                    events.push({ type: 'original-played-revert', teamName: row.teamName, awardType: row.awardType });
                    continue;
                }
            }

            // This week's own lock - distinct from the SEASON-long lock
            // checked above (always against week 1). Even after that
            // season-long lock has passed, nothing below should ever
            // retroactively replace whatever the CURRENTLY-set player has
            // already earned once THEIR OWN game for THIS SPECIFIC WEEK has
            // started - the current week's score is computed live from
            // whoever is currently in the slot (see updateAllScores'
            // "week === currentWeek: duos is the live source of truth"),
            // so touching the slot after that point would silently hand
            // this week's already-in-progress-or-completed credit to a
            // totally different player who never earned it.
            //
            // Confirmed as a real, reported bug: a player got hurt mid-game
            // and was immediately auto-subbed out, replacing his already-
            // accumulating score for that same week with the substitute's
            // instead - exactly what this guards against, for all three
            // actions below (auto-revert, injury-swap, and departure-swap
            // alike, since all three share the identical failure mode).
            // Deferred until the following week's own processing, when
            // this same check for that new week will correctly be false
            // again if there's still a vacancy or injury to resolve.
            const thisWeeksGameAlreadyStarted = await this.hasPlayerGameStarted(row.sleeperPlayerId, week);
            if (thisWeeksGameAlreadyStarted) continue;

            const onRoster = this.isPlayerOnTeamRoster(row.teamName, row.sleeperPlayerId);

            if (onRoster) {
                // Auto-revert check FIRST, whenever we're currently covering with
                // someone other than the frozen original AND that stand-in was
                // placed by the AUTOMATION itself (source: 'auto') - regardless
                // of whether the stand-in is themselves fine right now. A
                // working auto-picked stand-in must never block restoring the
                // true original once they're back.
                //
                // Deliberately excludes an OWNER-picked stand-in (source:
                // 'owner' or 'admin'). Confirmed as a real, dangerous reported
                // case: an owner manually chose a specific replacement during a
                // temporary injury situation, and the very next automation run
                // silently reverted that deliberate choice back to the original
                // the moment the original's injury designation happened to read
                // as healthy for one single check - injury statuses fluctuate
                // throughout the week, sometimes hour to hour, well before a
                // final designation - discarding the owner's actual pick
                // without their knowledge, and then (once the original's status
                // flipped back to a qualifying injury on a LATER check)
                // auto-subbing in a random top-4 candidate the owner never
                // asked for at all. A human's most recent, deliberate choice
                // for this slot is never something the automation should
                // override on its own initiative - it should only ever clean
                // up after its OWN prior auto-picks. The owner can always
                // manually switch back to the original themselves if they want
                // to - temporary situations allow unlimited manual swaps.
                if (row.sleeperPlayerId !== row.originalSleeperPlayerId) {
                    const originalPlayer = this.playersData[row.originalSleeperPlayerId];
                    const originalOnRoster = this.isPlayerOnTeamRoster(row.teamName, row.originalSleeperPlayerId);
                    const originalStatus = (originalPlayer?.injury_status || '').toLowerCase();
                    const originalHealthy = originalOnRoster && !['out', 'doubtful', 'ir', 'pup'].includes(originalStatus);

                    // Only the revert is limited to the automation's own
                    // picks. The status tracking and IR/PUP conversion
                    // below apply to any substituted slot.
                    if (originalHealthy && row.source === 'auto') {
                        const originalName = `${originalPlayer.first_name || ''} ${originalPlayer.last_name || ''}`.trim();
                        await this.dataLayer.upsertDuoSlot({
                            teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                            playerName: originalName, playerPosition: originalPlayer.position,
                            sleeperPlayerId: row.originalSleeperPlayerId, source: 'auto'
                        });
                        injuryUpdateEntry.injuryStatus = originalPlayer.injury_status || null;
                        await this.dataLayer.logSubstitution({
                            teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                            originalName: row.playerName, originalPosition: row.playerPosition,
                            substituteName: originalName, substitutePlayerId: row.originalSleeperPlayerId, substitutePosition: originalPlayer.position,
                            week, source: 'auto', reason: 'Reverted to original player - healthy again'
                        });
                        events.push({ type: 'reverted', teamName: row.teamName, awardType: row.awardType });
                        continue;
                    }

                    // Live status of the frozen original, captured
                    // whenever a substitution exists regardless of the
                    // specific status - powers the Teams tab's display of
                    // WHY a slot is substituted, not just that it is.
                    injuryUpdateEntry.originalInjuryStatus = originalStatus || null;

                    // IR/PUP specifically (not out/doubtful) run multiple
                    // weeks minimum by NFL rule, unlike a single-game
                    // designation - previously treated identically, this
                    // let an owner get an unlimited, free, indefinite
                    // auto-sub for a season-ending IR/PUP player without
                    // ever spending this award's one permanent swap, while
                    // a genuine trade/release spent it on the very first
                    // pick. After the SAME replacement has held this slot
                    // for 4 consecutive weeks, the swap is spent
                    // automatically and that replacement becomes the new
                    // frozen original - no take-backs, and the revert
                    // check above naturally never fires again for this row
                    // once that happens, since originalSleeperPlayerId now
                    // matches the current occupant.
                    if (['ir', 'pup'].includes(originalStatus)) {
                        const IR_PUP_PERMANENT_CONVERSION_WEEKS = 4;
                        const activeSub = existingSubstitutions.find(sub =>
                            sub.teamName === row.teamName && sub.awardType === row.awardType &&
                            sub.playerIndex === row.playerIndex && sub.active === true
                        );
                        const swapState = this.dataLayer.getTeamSwapState(row.teamName, row.awardType);

                        if (activeSub && !swapState.permanentSwapUsed) {
                            const weeksElapsed = week - activeSub.startWeek;

                            if (weeksElapsed >= IR_PUP_PERMANENT_CONVERSION_WEEKS - 1) {
                                await this.dataLayer.freezeOriginalPlayer(row.rowId, row.sleeperPlayerId);
                                row.originalSleeperPlayerId = row.sleeperPlayerId;
                                await this.dataLayer.updateTeamSwapState(row.teamName, row.awardType, true);
                                await this.dataLayer.logSubstitution({
                                    teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                                    originalName: originalPlayer ? `${originalPlayer.first_name || ''} ${originalPlayer.last_name || ''}`.trim() : row.playerName,
                                    originalPosition: originalPlayer?.position || row.playerPosition,
                                    substituteName: row.playerName, substitutePlayerId: row.sleeperPlayerId, substitutePosition: row.playerPosition,
                                    week, source: 'auto',
                                    reason: `Converted to permanent - ${originalStatus.toUpperCase()} for ${IR_PUP_PERMANENT_CONVERSION_WEEKS}+ weeks, this award's manual swap now used`
                                });
                                events.push({ type: 'ir-pup-converted-permanent', teamName: row.teamName, awardType: row.awardType });
                                // No longer a temporary situation as of
                                // this run - clear both fields rather than
                                // leave a stale countdown behind.
                                injuryUpdateEntry.originalInjuryStatus = null;
                                injuryUpdateEntry.irPupWeeksUntilPermanent = null;
                                continue;
                            }

                            // Not yet at the cap - surfaced for the Teams
                            // tab's countdown badge.
                            injuryUpdateEntry.irPupWeeksUntilPermanent = IR_PUP_PERMANENT_CONVERSION_WEEKS - 1 - weeksElapsed;
                        }
                    } else {
                        // Week-boundary reset for short-term (non-IR/PUP)
                        // situations - covers both an ordinary temporary
                        // injury sub AND a standby activation alike, since
                        // neither was ever meant to persist past the
                        // specific week it actually covered. A single-game
                        // out/doubtful designation is tied to THAT week's
                        // game and doesn't reliably clear from Sleeper's
                        // own data the instant a new week begins -
                        // confirmed as a real reported gap where a
                        // stand-in stayed in place indefinitely, leaving
                        // the owner no chance to reconsider or set a fresh
                        // standby for their own original player going into
                        // the new week. Deliberately NOT limited to
                        // source === 'auto' like the healthy-revert check
                        // above - this is a predictable, once-per-week
                        // reset every owner can anticipate, not a random
                        // mid-week second-guess of a choice they just made.
                        const activeSub = existingSubstitutions.find(sub =>
                            sub.teamName === row.teamName && sub.awardType === row.awardType &&
                            sub.playerIndex === row.playerIndex && sub.active === true
                        );

                        if (activeSub && week > activeSub.startWeek && originalOnRoster
                            && !(await this.hasPlayerGameStarted(row.originalSleeperPlayerId, week))) {
                            const originalName = originalPlayer ? `${originalPlayer.first_name || ''} ${originalPlayer.last_name || ''}`.trim() : row.playerName;
                            await this.dataLayer.upsertDuoSlot({
                                teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                                playerName: originalName, playerPosition: originalPlayer?.position || row.playerPosition,
                                sleeperPlayerId: row.originalSleeperPlayerId, source: 'auto'
                            });
                            injuryUpdateEntry.injuryStatus = originalPlayer?.injury_status || null;
                            injuryUpdateEntry.originalInjuryStatus = null;
                            await this.dataLayer.logSubstitution({
                                teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                                originalName: row.playerName, originalPosition: row.playerPosition,
                                substituteName: originalName, substitutePlayerId: row.originalSleeperPlayerId, substitutePosition: originalPlayer?.position || row.playerPosition,
                                week, source: 'auto', reason: 'Reverted to original player - new week, short-term substitution reset'
                            });
                            events.push({ type: 'week-boundary-reset', teamName: row.teamName, awardType: row.awardType });
                            continue;
                        }
                    }
                }

                // Current occupant (whoever it is - original or a stand-in) still
                // needs to genuinely be out to warrant any further action.
                const status = (player.injury_status || '').toLowerCase();
                const qualifyingInjury = ['out', 'doubtful', 'ir', 'pup'].includes(status);
                if (!qualifyingInjury) continue;

                // Note: Season of Boom previously had its own clear-and-wait
                // branch here (owner window, auto-fill near kickoff), same
                // as its permanent-departure handling still does below. That
                // was removed for temporary/injury situations specifically:
                // leaving a slot blank while the owner decides means the
                // Showdown tab's weekly bonus matchup and prediction poll
                // would show an empty slot rather than a real player,
                // misleading anyone trying to vote on that matchup that
                // week. Immediate auto-fill (with unlimited manual override
                // after, same as Main Award/Next Up) keeps the slot always
                // showing someone real.

                // Standby checked FIRST now - an owner's pre-committed
                // choice takes priority over a random top-4 auto-sub pick,
                // matching a real, explicit decision: standby is no longer
                // a last-resort fallback for a structural scheduling
                // dead-end, it's the primary way to cover a temporary
                // injury, with auto-sub as the secondary fallback when no
                // standby was set (or it's no longer eligible) by kickoff.
                const standby = await this.dataLayer.getStandbyForSlot(row.teamName, row.awardType, row.playerIndex, week, row.sleeperPlayerId);
                const standbyPlayer = standby ? this.playersData[standby.standby_sleeper_player_id] : null;
                // Combo re-validation - a standby settable any time, for
                // any locked slot, makes a stale combo (valid when set,
                // invalid by the time it would activate, since the OTHER
                // slot can change in the meantime) a real risk, not just a
                // theoretical one.
                const standbyComboValid = !standby || row.awardType === 'boom' || !otherSlotInfo || !standbyPlayer?.position
                    ? true
                    : (row.awardType === 'main'
                        ? this.validateDuoCombination(otherSlotInfo.position, standbyPlayer.position)
                        : this.isValidNextUpCombo(otherSlotInfo, { position: standbyPlayer.position, years: standbyPlayer.years_exp || 0 }));

                // Re-validated now, not just trusted from when it was set -
                // time has passed, and the standby could since have been
                // traded away, gone on IR themselves, or gotten claimed by
                // this team's other award/slot in the meantime.
                const standbyStillEligible = standby
                    && this.isPlayerOnTeamRoster(row.teamName, standby.standby_sleeper_player_id)
                    && !excludeIds.includes(standby.standby_sleeper_player_id)
                    && !['out', 'doubtful', 'ir', 'pup'].includes((standbyPlayer?.injury_status || '').toLowerCase())
                    && standbyComboValid;

                if (standby && standbyStillEligible) {
                    // Only a definitive designation activates a standby.
                    // Doubtful can still change before kickoff, and an
                    // activated standby is used up and does not revert -
                    // so hold instead. Falling through to auto-sub here
                    // would be worse: it would take the slot, and the
                    // standby (tied to the original occupant) could then
                    // never fire if they're later ruled Out.
                    if (!['out', 'ir', 'pup'].includes(status)) continue;

                    await this.dataLayer.upsertDuoSlot({
                        teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                        playerName: standby.standby_player_name, playerPosition: standby.standby_player_position,
                        sleeperPlayerId: standby.standby_sleeper_player_id, source: 'owner'
                    });
                    injuryUpdateEntry.injuryStatus = standbyPlayer?.injury_status || null;
                    await this.dataLayer.logSubstitution({
                        teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                        originalName: row.playerName, originalPosition: row.playerPosition,
                        substituteName: standby.standby_player_name, substitutePlayerId: standby.standby_sleeper_player_id, substitutePosition: standby.standby_player_position,
                        week, source: 'owner', reason: `Standby activated - ${player.first_name} ${player.last_name} is ${status}`
                    });
                    await this.dataLayer.consumeStandby(standby.id);
                    events.push({ type: 'standby-activated', teamName: row.teamName, awardType: row.awardType, replacement: standby.standby_player_name });
                } else {
                    // No standby set, or it's no longer eligible - fall
                    // back to the normal auto-sub pool, same as always.
                    const replacement = await this.selectAutoReplacement(row.teamName, row.awardType, week, excludeIds, otherSlotInfo, 0, row.sleeperPlayerId);
                    if (replacement) {
                        await this.dataLayer.upsertDuoSlot({
                            teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                            playerName: replacement.name, playerPosition: replacement.position,
                            sleeperPlayerId: replacement.id, source: 'auto'
                        });
                        injuryUpdateEntry.injuryStatus = this.playersData[replacement.id]?.injury_status || null;
                        await this.dataLayer.logSubstitution({
                            teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                            originalName: row.playerName, originalPosition: row.playerPosition,
                            substituteName: replacement.name, substitutePlayerId: replacement.id, substitutePosition: replacement.position,
                            week, source: 'auto', reason: `Temporary - ${player.first_name} ${player.last_name} is ${status}`
                        });
                        events.push({ type: 'temporary-fill', teamName: row.teamName, awardType: row.awardType, replacement: replacement.name });
                    } else {
                        // No eligible replacement anywhere on the roster, and no
                        // usable standby either - leave the injured player in
                        // place (they're still legitimately theirs, just out
                        // this week) but log it so the owner isn't left
                        // guessing why nothing changed. Only once per distinct
                        // reason though - see alreadyLoggedThisWeek above.
                        const noReplacementReason = `No eligible replacement found - ${player.first_name} ${player.last_name} is ${status}, left in slot`;
                        if (!this.alreadyLoggedThisWeek(existingSubstitutions, row.teamName, row.awardType, row.playerIndex, week, noReplacementReason)) {
                            await this.dataLayer.logSubstitution({
                                teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                                originalName: row.playerName, originalPosition: row.playerPosition,
                                substituteName: null, substitutePlayerId: null, substitutePosition: null,
                                week, source: 'auto',
                                reason: noReplacementReason,
                                noReplacementAvailable: true
                            });
                            events.push({ type: 'no-replacement', teamName: row.teamName, awardType: row.awardType });
                        }
                    }
                }

            } else {
                // PERMANENT - not on roster at all (traded or released)
                const swapState = this.dataLayer.getTeamSwapState(row.teamName, row.awardType);

                if (swapState.permanentSwapUsed) {
                    // This award's one permanent swap is already used - auto-fill
                    // immediately. Independent of the other two awards' state.
                    const replacement = await this.selectAutoReplacement(row.teamName, row.awardType, week, excludeIds, otherSlotInfo, 0, row.sleeperPlayerId);
                    if (replacement) {
                        await this.dataLayer.upsertDuoSlot({
                            teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                            playerName: replacement.name, playerPosition: replacement.position,
                            // A permanent-departure auto-fill becomes the
                            // NEW frozen original - otherwise auto-revert
                            // would forever compare against whoever left
                            // the roster, never this pick, blocking it
                            // from ever being recognized as healthy again
                            // after its own future temporary injury.
                            sleeperPlayerId: replacement.id, originalSleeperPlayerId: replacement.id, source: 'auto'
                        });
                        injuryUpdateEntry.injuryStatus = this.playersData[replacement.id]?.injury_status || null;

                        await this.dataLayer.logSubstitution({
                            teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                            originalName: row.playerName, originalPosition: row.playerPosition,
                            substituteName: replacement.name, substitutePlayerId: replacement.id, substitutePosition: replacement.position,
                            week, source: 'auto',
                            reason: 'Permanent departure - this award\'s manual swap is already used up this season, auto-filled'
                        });
                        events.push({ type: 'permanent-auto-fill', teamName: row.teamName, awardType: row.awardType });
                    } else {
                        // No eligible replacement anywhere on the roster. Leaving the
                        // slot pointing at a player who's no longer even on this
                        // team would be actively misleading - clear it instead, same
                        // as the "1st departure" case below, so it honestly reads as
                        // empty rather than showing a phantom player. clearDuoSlot is
                        // idempotent regardless, but the log entry still needs its
                        // own once-per-reason guard - see alreadyLoggedThisWeek above.
                        await this.dataLayer.clearDuoSlot(row.teamName, row.awardType, row.playerIndex);
                        const slotClearedReason = 'No eligible replacement found - slot cleared, awaiting owner pick';
                        if (!this.alreadyLoggedThisWeek(existingSubstitutions, row.teamName, row.awardType, row.playerIndex, week, slotClearedReason)) {
                            await this.dataLayer.logSubstitution({
                                teamName: row.teamName, awardType: row.awardType, playerIndex: row.playerIndex,
                                originalName: row.playerName, originalPosition: row.playerPosition,
                                substituteName: null, substitutePlayerId: null, substitutePosition: null,
                                week, source: 'auto',
                                reason: slotClearedReason,
                                noReplacementAvailable: true
                            });
                            events.push({ type: 'no-replacement', teamName: row.teamName, awardType: row.awardType });
                        }
                    }
                } else {
                    // This award's one permanent departure of the season -
                    // same owner-window-then-auto-fallback pattern for every
                    // award now (originally Season of Boom-only).
                    const event = await this.resolveVacancy(
                        row.teamName, row.awardType, row.playerIndex, excludeIds, otherSlotInfo, row.sleeperPlayerId, row.playerName, row.playerPosition,
                        'Permanent departure - cleared (one of this award\'s permanent swaps for the season) - pick a replacement or auto-sub kicks in near kickoff',
                        'Permanent departure - auto-subbed (kickoff approaching, no owner pick made) - this award\'s permanent swap for the season',
                        'Permanent departure - no eligible replacement currently available - still waiting (this award\'s permanent swap of the season)',
                        'permanent-cleared-for-owner', 'permanent-auto-fill', week, existingSubstitutions, injuryUpdateEntry
                    );
                    events.push(event);
                    // Uses up this award's one permanent swap - independent of
                    // the other two awards' own budgets for the same team.
                    // Only actually consumed once a real vacancy was created
                    // (not on a 'no-replacement' outcome, where nothing about
                    // this award's roster situation changed enough to warrant
                    // spending the one swap on it).
                    if (event.type !== 'no-replacement') {
                        await this.dataLayer.updateTeamSwapState(row.teamName, row.awardType, true);
                    }
                }
            }
        }

        await this.dataLayer.updateDuoInjuryStatuses(injuryStatusUpdates);
        await this.dataLayer.updateDuoDepartedFlags(departedFlagUpdates);

        return events;
    }

    hasActiveSubstitution(teamName, playerIndex, week, awardType, existingSubstitutions) {
        return existingSubstitutions.some(sub =>
            sub.teamName === teamName &&
            sub.playerIndex === playerIndex &&
            sub.awardType === awardType &&
            sub.startWeek <= week &&
            // Deliberately == null, not a falsy check (!sub.endWeek) - a
            // superseded pick before lock gets end_week: 0 (see set-duo's
            // "Owner changed pick before lock" rows), meaning "never
            // actually took effect," which is a real, meaningful value -
            // not the same as end_week: null (genuinely permanent, no
            // end at all). !sub.endWeek treats 0 and null identically in
            // JS, which was a confirmed real bug: it let an old,
            // superseded pick's row still match as "active" for every
            // week, and once multiple rows all matched, whichever was
            // created first won regardless of which pick was actually
            // current.
            (sub.endWeek == null || sub.endWeek >= week)
        );
    }

    // "No eligible replacement, left in slot" situations don't change
    // anything about the duo itself, so the exact same check keeps
    // matching on every watchdog run (every ~15 min during game windows)
    // for as long as the situation persists - sometimes for hours. Without
    // this, that logs a fresh, identical History entry every single run.
    // Confirmed as a real reported case: 6 back-to-back duplicate entries
    // for one player in one week. Guards on the exact reason text (not
    // just team/award/slot/week) so a genuine change - the player's
    // status moving from questionable to out, say - still logs its own
    // new entry rather than being silently swallowed too.
    alreadyLoggedThisWeek(existingSubstitutions, teamName, awardType, playerIndex, week, reason) {
        return existingSubstitutions.some(sub =>
            sub.teamName === teamName &&
            sub.awardType === awardType &&
            sub.playerIndex === playerIndex &&
            sub.startWeek === week &&
            sub.reason === reason
        );
    }

    // Recovered from the original implementation - filters/fixes the raw
    // substitutions list loaded each run. Still relied on by updateAllScores'
    // legacy historical-scoring path (getPlayerExperienceForWeek, active-sub
    // lookups for past weeks) - not yet migrated to the flat duos model, see
    // the known gap noted elsewhere. Pure filtering + a minor date-range
    // fixup, no other side effects.
    cleanupSubstitutions(substitutions, currentWeek) {
        // Only rows genuinely fixed here (the invalid-date-range case)
        // should ever get written back - see the matching change in
        // saveSubstitutions/generateCompleteData. Confirmed as a real,
        // widespread bug: saveSubstitutions used to blanket-rewrite EVERY
        // row's end_week/active from this function's return value, which
        // is a snapshot taken once at the very start of the run - so any
        // close-out that happened DURING this same run (this file's own
        // logSubstitution calls, or an owner's set-duo call mid-run) got
        // silently reopened the moment this run's saveSubstitutions call
        // fired at the end. 13 team/slot combinations were found with
        // multiple simultaneously "active" rows as a direct result, one
        // with 7 - each one meant an ambiguous, effectively-random pick
        // among them for both current-week display and historical scoring.
        const modifiedForSave = [];
        const validSubstitutions = substitutions.filter(sub => {
            // Fix invalid date ranges. Only flag as genuinely corrupt when
            // more than one week off - end_week exactly one less than
            // start_week is a legitimate, intentional marker (a row
            // superseded by another starting the SAME week, so it never
            // actually took effect for any week at all). logSubstitution
            // and set-duo both close out the prior open row with
            // end_week = week - 1, so any second change within one week
            // writes exactly this. Confirmed as a real bug where this
            // check reopened those rows on every single run, recreating
            // duplicate open substitutions for the same slot.
            if (sub.endWeek && sub.endWeek < sub.startWeek - 1) {
                console.log(`Fixing invalid date range for ${sub.substituteName}`);
                sub.endWeek = null;
                modifiedForSave.push(sub);
            }

            // Remove future substitutions
            if (sub.startWeek > currentWeek) {
                console.log(`Removing future substitution: ${sub.substituteName} (starts Week ${sub.startWeek})`);
                return false;
            }

            return true;
        });

        console.log(`Validated ${validSubstitutions.length} substitutions (removed ${substitutions.length - validSubstitutions.length})`);
        return { validSubstitutions, modifiedForSave };
    }

    async updateAllScores(existingSubstitutions, rosterChanges, existingScores) {
        console.log('Updating all weekly scores...');

        const currentWeek = await this.getCurrentWeek();
        const scores = { main: {}, nextup: {}, boom: {} };
        const playerIds = { main: {}, nextup: {}, boom: {} };
        const wasBye = { main: {}, nextup: {}, boom: {} }; // captured alongside scores - who was on bye, per week, for the historical badge
        // Captured alongside scores/playerIds - who was a substitute (and
        // why) for each slot at each week, so a PLAYED week's stored row
        // can carry this info too, not just the live/current week. See
        // 034-weekly-scores-sub-info.sql.
        const subInfo = { main: {}, nextup: {}, boom: {} };

        existingSubstitutions = existingSubstitutions || [];
        rosterChanges = rosterChanges || [];
        // Fallback source for inactive teams' historical weeks only - see PRIORITY 3 below.
        existingScores = existingScores || { main: {}, nextup: {}, boom: {} };

        // Process each award type
        for (const awardType of ['main', 'nextup', 'boom']) {
            const duos = this.knownDuos[awardType] || {};

            for (const [teamName, originalDuo] of Object.entries(duos)) {
                scores[awardType][teamName] = {};
                playerIds[awardType][teamName] = {};
                wasBye[awardType][teamName] = {};
                subInfo[awardType][teamName] = {};

                const roster = this.leagueData.rosters.find(r =>
                    this.leagueData.userMap[r.owner_id] === teamName
                );

                const inactiveTeam = this.inactiveTeams[teamName];
                const teamLastWeek = inactiveTeam ? inactiveTeam.lastActiveWeek : currentWeek;

                if (inactiveTeam) {
                    console.log(`⚠️ Team ${teamName} is inactive after Week ${inactiveTeam.lastActiveWeek} - ${inactiveTeam.reason}`);
                }

                if (!roster) {
                    console.warn(`⚠️ No roster found for ${teamName} - using historical data only`);
                    // For inactive teams, still process historical scores
                    if (!inactiveTeam) {
                        continue; // Skip if no roster and not a known inactive team
                    }
                }

                // Get scores for each week up to current OR last active week
                for (let week = 1; week <= Math.min(currentWeek, teamLastWeek); week++) {
                    const weekScores = await this.getWeeklyScores(week);
                    scores[awardType][teamName][week] = {};
                    playerIds[awardType][teamName][week] = {};
                    wasBye[awardType][teamName][week] = {};
                    subInfo[awardType][teamName][week] = {};

                    for (let index = 0; index < originalDuo.length; index++) {
                        const originalPlayer = originalDuo[index];
                        let playerId;
                        // Only meaningful for past-week reconstruction and the log
                        // lines below - left null on the current-week fast path.
                        let activeSub = null;

                        if (week === currentWeek) {
                            // Current week: duos is the live source of truth, loaded
                            // fresh at the top of this run - no ambiguity, so read it
                            // directly rather than reconstructing "who was playing"
                            // via the substitutions log (which exists for genuinely
                            // historical weeks, not to second-guess right now).
                            playerId = originalPlayer.sleeperId || null;
                            if (playerId) {
                                console.log(`Week ${week} (current): ${originalPlayer.name} (${playerId}) for ${teamName}, from live duos`);
                            }
                            // Still need to know whether the LIVE occupant is
                            // itself a substitute, so the current week's stored
                            // row carries the same sub_source/sub_reason info
                            // a historical week's does - mirrors the same
                            // active=true lookup DuoRow's current_sub_* fields
                            // use on the frontend (see useSeasonData.ts).
                            // Excludes two active:true reasons that don't
                            // actually mean "this player is a substitute":
                            // the initial pick itself (every slot gets one
                            // of these the moment it locks, whether or not
                            // it's ever subbed), and a revert back to the
                            // original after a temporary sub - both leave
                            // an active:true row behind, but neither means
                            // the CURRENT occupant is a stand-in. Confirmed
                            // as a real reported bug: every player was
                            // showing "Sub... for (not set)" because this
                            // lookup was matching the initial-pick row for
                            // slots that had never actually been subbed.
                            activeSub = existingSubstitutions.find(sub =>
                                sub.teamName === teamName &&
                                sub.playerIndex === index &&
                                sub.awardType === awardType &&
                                sub.active === true &&
                                isRealSubstitutionReason(sub.reason)
                            ) || null;
                        } else {
                        // Check if this player was traded
                        const tradeInfo = rosterChanges.find(rc =>
                            rc.teamName === teamName &&
                            rc.playerIndex === index &&
                            rc.awardType === awardType
                        );

                        // Check for active substitution in this week
                        // PRIORITY ORDER:
                        // 1. Temporary bye replacements (isTemporaryByeReplacement: true)
                        // 2. Other temporary subs (has endWeek)
                        // 3. Permanent subs (endWeek: null)
                        const activeSubstitutions = existingSubstitutions.filter(sub =>
                            sub.teamName === teamName &&
                            sub.playerIndex === index &&
                            sub.awardType === awardType &&
                            sub.startWeek <= week &&
                            (sub.endWeek == null || sub.endWeek >= week)
                        );

                        // Find temporary bye replacement first (highest priority)
                        activeSub = activeSubstitutions.find(sub => sub.isTemporaryByeReplacement === true);

                        // If no temporary bye replacement, find other temporary subs
                        if (!activeSub) {
                            activeSub = activeSubstitutions.find(sub => sub.endWeek !== null && !sub.isTemporaryByeReplacement);
                        }

                        // If no temporary subs, use permanent sub
                        if (!activeSub) {
                            activeSub = activeSubstitutions.find(sub => sub.endWeek === null);
                        }

                        // PRIORITY 1: Active substitution (trade or injury)
                        if (activeSub) {
                            playerId = activeSub.substitutePlayerId;
                            console.log(`Week ${week}: Using substitute ${activeSub.substituteName} (${playerId}) for ${teamName}`);
                        }
                        // PRIORITY 2: Pre-trade weeks - use original player's historical points
                        else if (tradeInfo && week < tradeInfo.changeWeek) {
                            playerId = this.findPlayerInRoster(originalPlayer, roster, true); // Allow traded players
                            if (playerId) {
                                console.log(`Week ${week}: Using pre-trade ${originalPlayer.name} (${playerId}) for ${teamName}`);
                            }
                        }
                        // PRIORITY 3: Normal active roster
                        else {
                            if (!roster) {
                                // No roster available (inactive team) - fall back to previously
                                // recorded scores for this frozen historical week
                                const awardScores = existingScores[awardType];
                                scores[awardType][teamName][week][index] = awardScores?.[teamName]?.[week]?.[index] || 0;
                                playerIds[awardType][teamName][week][index] = null;
                                wasBye[awardType][teamName][week][index] = false;
                                subInfo[awardType][teamName][week][index] = null;
                                continue;
                            }
                            playerId = this.findPlayerInRoster(originalPlayer, roster);
                        }
                        }

                        playerIds[awardType][teamName][week][index] = playerId || null;
                        // Captured whether this week's branch was the live-duos
                        // fast path or the historical reconstruction above -
                        // activeSub is whatever either path left it as (a
                        // matched substitutions row, or null for a
                        // never-substituted original pick). The historical
                        // branch's own activeSub resolution above deliberately
                        // stays broad enough to match an initial pick or a
                        // pre-lock change too - that's exactly how playerId
                        // correctly resolves for a slot that was never really
                        // subbed. But none of those three reasons are an
                        // actual in-season substitution, so they're excluded
                        // here, at the metadata level, rather than from that
                        // broader match. Confirmed as a real reported case: a
                        // pre-lock pick change (Kenneth Walker replacing Caleb
                        // Williams before the season even started) showed as
                        // "Sub for Caleb Williams" in a played week's matchup
                        // card and recap, and every never-subbed player in
                        // that same week showed "Sub for (not set)" - both
                        // from this same historical-week gap, which the
                        // current-week lookup above already excludes.
                        subInfo[awardType][teamName][week][index] = (activeSub && isRealSubstitutionReason(activeSub.reason))
                            ? { source: activeSub.source, originalName: activeSub.originalName, reason: activeSub.reason }
                            : null;

                        if (playerId && weekScores[playerId] !== undefined) {
                            // Check if this player is on bye this week
                            const onBye = await this.isPlayerOnBye(playerId, week);
                            wasBye[awardType][teamName][week][index] = onBye;
                            if (onBye) {
                                scores[awardType][teamName][week][index] = 0;
                                const playerName = activeSub ? activeSub.substituteName : originalPlayer.name;
                                console.log(`${playerName} on bye week ${week} - 0 points`);
                            } else {
                                scores[awardType][teamName][week][index] = weekScores[playerId];
                                if (activeSub) {
                                    console.log(`Substitute score: ${activeSub.substituteName} = ${weekScores[playerId]} points`);
                                }
                            }
                        } else {
                            // No live score data yet - could mean genuinely on bye, or just
                            // too early in the week for this game's data to have posted.
                            // These are different things; check for real rather than assume.
                            wasBye[awardType][teamName][week][index] = playerId ? await this.isPlayerOnBye(playerId, week) : false;
                            scores[awardType][teamName][week][index] = 0;
                            if (activeSub) {
                                console.log(`No score found for substitute ${activeSub.substituteName} (${playerId})`);
                            }
                        }
                    }

                    // Validate Next Up Award combinations after scores are set
                    if (awardType === 'nextup') {
                        // Get both players' current { years, position } for this week
                        // A problem resolving experience for one team/week must never stop the whole
                        // update (it used to abort every run when a duo slot was vacant).
                        let player1Experience = null;
                        let player2Experience = null;
                        try {
                            player1Experience = this.getPlayerExperienceForWeek(teamName, 0, week, existingSubstitutions, currentWeek);
                            player2Experience = this.getPlayerExperienceForWeek(teamName, 1, week, existingSubstitutions, currentWeek);
                        } catch (e) {
                            console.warn(`Next Up experience check skipped for ${teamName} week ${week}: ${e.message}`);
                        }

                        // Valid combo (2026 rule): both players individually eligible (0-3 yrs
                        // experience) AND they differ in both years of experience and position.
                        // Two rookies, two players at the same experience year, two players at
                        // the same position, or anyone 4+ years, are all invalid. A null result
                        // means one/both couldn't be resolved at all - not flagged, since there's
                        // no live data to judge against yet (distinct from a resolved-but-invalid combo).
                        const combo = this.isValidNextUpCombo(player1Experience, player2Experience);

                        if (combo === false) {

                            console.log(`Invalid Next Up combination for ${teamName} Week ${week}: ${JSON.stringify(player1Experience)} + ${JSON.stringify(player2Experience)}`);

                            // Only zero the substitute's score, not the original player's score
                            const player1Sub = existingSubstitutions.find(sub =>
                                sub.teamName === teamName && sub.playerIndex === 0 && sub.awardType === 'nextup' &&
                                sub.startWeek <= week && (sub.endWeek == null || sub.endWeek >= week)
                            );
                            const player2Sub = existingSubstitutions.find(sub =>
                                sub.teamName === teamName && sub.playerIndex === 1 && sub.awardType === 'nextup' &&
                                sub.startWeek <= week && (sub.endWeek == null || sub.endWeek >= week)
                            );

                            // Zero only the substitute player's score
                            if (player1Sub) {
                                scores[awardType][teamName][week][0] = 0;
                                console.log(`Zeroing substitute ${player1Sub.substituteName} score`);
                            }
                            if (player2Sub) {
                                scores[awardType][teamName][week][1] = 0;
                                console.log(`Zeroing substitute ${player2Sub.substituteName} score`);
                            }
                        }
                    }
                }
            }
        }

        return { scores, playerIds, wasBye, subInfo };
    }

    getPlayerExperienceForWeek(teamName, playerIndex, week, existingSubstitutions, currentWeek) {
        const originalDuo = this.knownDuos.nextup[teamName];
        if (!originalDuo) return null;

        if (week === currentWeek) {
            // Current week: duos is live and unambiguous - read directly rather
            // than reconstructing via the substitutions log. Same principle as
            // the main scoring resolution above, and the same reason: multiple
            // "active" (end_week: null) entries can exist for one slot, and
            // which one .find() returns first isn't guaranteed to be the most
            // recent pick.
            const sleeperId = originalDuo[playerIndex]?.sleeperId;
            const player = sleeperId ? this.playersData?.[sleeperId] : null;
            if (!player) return null;
            const resolved = { years: player.years_exp || 0, position: player.position };
            console.log(`Week ${week} (current): ${originalDuo[playerIndex].name} experience: ${resolved.years} yrs, ${resolved.position}, from live duos`);
            return resolved;
        }

        // Check for active substitution
        const activeSub = existingSubstitutions.find(sub =>
            sub.teamName === teamName &&
            sub.playerIndex === playerIndex &&
            sub.awardType === 'nextup' &&
            sub.startWeek <= week &&
            (sub.endWeek == null || sub.endWeek >= week)
        );

        if (activeSub && activeSub.substitutePlayerId) {
            const player = this.playersData?.[activeSub.substitutePlayerId];
            if (!player) return null;
            const resolved = { years: player.years_exp || 0, position: player.position };
            console.log(`Substitute ${activeSub.substituteName} experience: ${resolved.years} yrs, ${resolved.position}`);
            return resolved;
        }

        const roster = this.leagueData?.rosters?.find(r => this.leagueData.userMap[r.owner_id] === teamName);
        return this.resolveNextUpExperience(originalDuo[playerIndex], roster);
    }

    // Next Up Award eligibility rule (2026 revision): any player with 0-3 years NFL
    // experience is individually eligible, at QB/RB/WR/TE/K - meaning a player
    // entering their 1st, 2nd, or 3rd season (years_exp 0, 1, or 2). A player
    // entering their 4th season (years_exp 3, like Jordan Addison in 2026) is
    // NOT eligible. A valid PAIR additionally needs the two players to differ
    // in BOTH years of experience and position - two rookies, two 2nd-years,
    // or two players at the same position (even with different experience)
    // are all invalid. Computed live from years_exp - no per-player hardcoding.
    isNextUpEligibleExperience(yearsExp) {
        const exp = yearsExp || 0;
        return exp >= 0 && exp <= 2;
    }

    // true/false when both players are resolvable, null when one/both can't be
    // determined at all (caller should skip validation in that case, same as the
    // old 'unknown' handling).
    isValidNextUpCombo(a, b) {
        if (!a || !b) return null;
        if (!this.isNextUpEligibleExperience(a.years) || !this.isNextUpEligibleExperience(b.years)) return false;
        if (a.years === b.years) return false;
        if (a.position === b.position) return false;
        return true;
    }

    // Resolves a duo slot's live { years, position }, whether it's the original
    // drafted player or a currently active substitute in that slot. Returns null
    // if the player can't be resolved at all (not a null "years" - see above).
    resolveNextUpExperience(duoPlayer, roster) {
        if (!duoPlayer) return null;
        const playerId = duoPlayer.sleeperId || (roster ? this.findPlayerInRoster(duoPlayer, roster) : null);
        const player = playerId ? this.playersData?.[playerId] : null;
        if (!player) return null;
        return { years: player.years_exp || 0, position: player.position };
    }

    async loadKnownDuos() {
        this.knownDuos = await this.dataLayer.loadKnownDuos();
    }

    // Determine checkpoint type and whether this run should process
    // substitution/roster-change detection. Each cron line in the workflow
    // maps to an explicit checkpoint below via CRON_SCHEDULE
    // (github.event.schedule, passed through by the workflow) - this avoids
    // re-deriving "which checkpoint is this" from the runner's server-local
    // day/hour, which is UTC on GitHub Actions and does not line up with the
    // Arizona-time comments the cron schedule was written against. Several
    // scheduled runs (Saturday prep, early Sunday, both Monday slots)
    // previously fell through this check entirely and skipped substitution
    // processing for that run without any error.
    //
    // Extracted into its own method specifically so this logic is directly
    // unit-testable (see test-manual-trigger-checkpoint.js) rather than only
    // exercisable by running the entire multi-minute generateCompleteData
    // flow end to end.
    determineCheckpoint(currentDay, currentHour) {
        // Highest priority, checked before anything else - watchdog.js sets
        // this on every internal loop iteration. The watchdog only ever
        // runs during a real, known game window (see update-standings.yml's
        // low-frequency watchdog-start triggers), so every iteration should
        // behave exactly like a real LIVE_CHECK checkpoint - skip cleanly
        // if no game is actually in progress right now, otherwise do a real
        // update - regardless of what day/hour it technically is.
        if (process.env.WATCHDOG_MODE === 'true') {
            return { checkpointType: 'LIVE_CHECK', shouldRunSubstitutions: true };
        }

        const CRON_CHECKPOINTS = {
            // Standalone checkpoints, outside any game-day window
            '0 14 * * 2': 'TUESDAY_CHECK',                 // Tue 10am ET / 7am AZ - weekly cleanup
            '0 14 * * 3': 'WEDNESDAY_CHECK',               // Wed 7am AZ - rolls the season to the new week
            '30 14 * * 4': 'THURSDAY_CHECK',                // Thu 2:30pm AZ - pre-TNF injury checkpoint
            '0 11 * * 6': 'SATURDAY_INTERNATIONAL_PREP',    // Sat 4am AZ - international prep
            '0 11 * * 0': 'SUNDAY_INTERNATIONAL_CHECK',     // Sun 4am AZ - pre-international
            '30 14 * * 1': 'MONDAY_CHECK',                  // Mon 2:30pm AZ - post-game cleanup

            // 15-minute live-score windows - see the matching comment in
            // update-standings.yml for why these windows are this wide,
            // and why Wed/Sat were added alongside the original Thu/Sun/Mon
            // (confirmed directly: the actual 2026 season opener, a
            // one-off special kickoff game, landed on a Wednesday with no
            // live-check coverage at all under the original schedule).
            // All map to LIVE_CHECK, which gates on whether a game is
            // actually in progress before doing any real work (see below).
            '*/15 23 * * 3': 'LIVE_CHECK',   // Wed night window, part 1 (early-season kickoff game slot)
            '*/15 0-4 * * 4': 'LIVE_CHECK',  // Wed night window, part 2 (wraps past UTC midnight)
            '*/15 23 * * 4': 'LIVE_CHECK',   // Thu night window, part 1
            '*/15 0-4 * * 5': 'LIVE_CHECK',  // Thu night window, part 2 (wraps past UTC midnight)
            '*/15 13-23 * * 6': 'LIVE_CHECK', // Sat window, part 1 (late-season Saturday games)
            '*/15 0-4 * * 0': 'LIVE_CHECK',   // Sat window, part 2 (wraps past UTC midnight)
            '*/15 13-23 * * 0': 'LIVE_CHECK', // Sunday window, part 1
            '*/15 0-4 * * 1': 'LIVE_CHECK',   // Sunday window, part 2 (wraps past UTC midnight)
            '*/15 23 * * 1': 'LIVE_CHECK',    // Monday night window, part 1
            '*/15 0-4 * * 2': 'LIVE_CHECK'    // Monday night window, part 2 (wraps past UTC midnight)
        };

        let checkpointType = null;
        let shouldRunSubstitutions = false;

        if (process.env.FORCE_SUBSTITUTIONS === 'true') {
            checkpointType = 'MANUAL_TRIGGER';
            shouldRunSubstitutions = true;
        } else if (process.env.INTERNATIONAL_CHECK === 'true') {
            checkpointType = 'INTERNATIONAL_CHECK';
            shouldRunSubstitutions = true;
        } else if (process.env.PREGAME_CHECK === 'true') {
            checkpointType = 'PREGAME_CHECK';
            shouldRunSubstitutions = true;
        } else if (process.env.CRON_SCHEDULE && CRON_CHECKPOINTS[process.env.CRON_SCHEDULE]) {
            checkpointType = CRON_CHECKPOINTS[process.env.CRON_SCHEDULE];
            shouldRunSubstitutions = true;
        } else if (process.env.CRON_SCHEDULE) {
            // A scheduled run fired with a cron string we don't recognize (e.g. the
            // workflow's cron list changed but this map wasn't updated) - fail loudly
            // instead of silently skipping substitution processing for the run.
            console.warn(`\u26a0\ufe0f Unrecognized CRON_SCHEDULE "${process.env.CRON_SCHEDULE}" - falling back to day/hour heuristic`);
        }

        // A deliberate manual trigger of the real GitHub Actions workflow
        // (the "Run workflow" button, no checkbox inputs set) always runs
        // substitution/roster-change processing, regardless of what day it
        // happens to be. Detected via GITHUB_ACTIONS, which the runner sets
        // for every workflow run - scheduled or manual - while CRON_SCHEDULE
        // is only ever populated for an actual `schedule` trigger. Without
        // this, a manual run fell through to the day/hour fallback below,
        // which has NO coverage at all for Wednesday or Friday - a manual
        // "run it now to check" click on either of those days would
        // silently skip roster-change detection entirely while still
        // updating scores/schedule normally, giving no indication anything
        // was skipped.
        if (!checkpointType && process.env.GITHUB_ACTIONS === 'true') {
            checkpointType = 'MANUAL_TRIGGER';
            shouldRunSubstitutions = true;
        }

        // Fallback for genuine local/dev runs with no CRON_SCHEDULE set (e.g.
        // `node update-standings.js` on your own machine, GITHUB_ACTIONS
        // unset). Arizona does not observe DST, so AZ = UTC-7 year-round;
        // this mirrors the same slots as CRON_CHECKPOINTS above, corrected
        // to actually cover every day.
        if (!checkpointType) {
            if (currentDay === 2) {
                checkpointType = 'TUESDAY_CHECK';
                shouldRunSubstitutions = true;
            } else if (currentDay === 4) {
                checkpointType = 'THURSDAY_CHECK';
                shouldRunSubstitutions = true;
            } else if (currentDay === 1) {
                checkpointType = 'MONDAY_CHECK';
                shouldRunSubstitutions = true;
            } else if (currentDay === 6) {
                checkpointType = 'SATURDAY_INTERNATIONAL_PREP';
                shouldRunSubstitutions = true;
            } else if (currentDay === 0 && currentHour < 16) { // roughly before ~9am AZ
                checkpointType = 'SUNDAY_INTERNATIONAL_CHECK';
                shouldRunSubstitutions = true;
            } else if (currentDay === 0) {
                checkpointType = 'SUNDAY_PREGAME_CHECK';
                shouldRunSubstitutions = true;
            }
        }

        return { checkpointType, shouldRunSubstitutions };
    }

    async generateCompleteData() {
        await this.initializeLeagueData();

        // Independent of season/week - RotoWire's feed is just timestamped
        // real-world NFL news, not scoped to this league's fantasy season.
        // Best-effort: fetchAndSavePlayerNews already logs its own errors
        // rather than throwing, so a hiccup here never blocks the actual
        // scoring run below.
        // News is skipped on watchdog loop iterations (every 15 minutes
        // through game windows). Each one re-fetched every news source
        // and pruning re-read the whole player_news table, which is
        // Supabase egress. Standalone checkpoints and manual runs still
        // do all of it.
        const skipNewsThisRun = true; // player news switched off (egress)
        if (!skipNewsThisRun) await this.fetchAndSavePlayerNews();

        const seasonYear = Number(process.env.NFL_SEASON_YEAR || '2026');
        const { currentWeek: storedWeek } = await this.dataLayer.loadSeason(seasonYear, this.leagueId);
        await this.loadKnownDuos();

        // Discovers RotoWire URLs directly from team depth chart pages
        // (offense only - see fetchAndSaveDepthChartLinks) rather than
        // waiting on the shared feed's tiny rolling window to randomly
        // surface each player. Best effort per team.
        if (!skipNewsThisRun) await this.fetchAndSaveDepthChartLinks();

        // Deeper, per-player news history for whichever of this league's
        // current duo players we've already learned a RotoWire URL for
        // (via the depth chart discovery above, or the shared feed in
        // fetchAndSavePlayerNews) - the shared feed alone only ever shows
        // a tiny rolling window across the whole NFL, but a player's own
        // profile page keeps a much fuller history. Best effort per
        // player - one player's page failing to parse never blocks the
        // others or the actual scoring run below.
        if (!skipNewsThisRun) await this.fetchAndSaveProfileNews();

        // Per-player Google News search - covers ALL positions (including
        // defense/IDP, the one gap the two RotoWire paths above can't
        // close) at the cost of headline + source only, no factual
        // snippet. See fetchAndSaveGoogleNews for the full reasoning.
        if (!skipNewsThisRun) await this.fetchAndSaveGoogleNews();

        // Cleans up any already-saved item that no longer passes the
        // current filter rules above - see pruneDisqualifiedNews for why
        // this is necessary rather than optional.
        if (!skipNewsThisRun) await this.pruneDisqualifiedNews();

        const currentWeek = await this.getCurrentWeek();
        const currentDay = new Date().getDay(); // 0=Sunday, 1=Monday, 2=Tuesday, 4=Thursday
        const currentHour = new Date().getHours();

        const { checkpointType, shouldRunSubstitutions } = this.determineCheckpoint(currentDay, currentHour);

        console.log(`Current week: ${currentWeek}, Checkpoint: ${checkpointType || 'ROUTINE_UPDATE'}`);

        // Saved the moment it's known, not at the end of the run - the
        // header reads this, and a full run (news fetching, scoring) can
        // take many minutes. Also before the LIVE_CHECK skip below, so
        // even a skipped run rolls the week.
        if (currentWeek !== storedWeek) {
            await this.dataLayer.setCurrentWeek(currentWeek);
            console.log(`📅 Rolled season from week ${storedWeek} to week ${currentWeek}`);
        }

        // LIVE_CHECK fires every 15 min across a wide, generous window (see
        // update-standings.yml) - wide enough to safely cover any kickoff
        // time across the season, which means it also wakes up during real
        // dead gaps (an early international game has ended, the noon games
        // haven't started yet). Rather than trying to make the cron schedule
        // itself precise to the minute, the job checks LIVE schedule data
        // here and skips all the real work - Sleeper API calls, Supabase
        // reads/writes - the instant it's clear nothing is actually being
        // played right now. This reuses fetchNFLSchedule's cache, so nothing
        // extra gets fetched if a game IS live and the run proceeds normally.
        if (checkpointType === 'LIVE_CHECK') {
            const liveSchedule = await this.fetchNFLSchedule(currentWeek);
            const anyGameInProgress = !!liveSchedule && Object.values(liveSchedule).some(game => game.status === 'in');
            if (!anyGameInProgress) {
                console.log('LIVE_CHECK: no games currently in progress - skipping this run');
                return {
                    version: '3.0',
                    timestamp: new Date().toISOString(),
                    currentWeek,
                    sleeperLeagueId: this.leagueId,
                    lastCheckpointType: 'LIVE_CHECK_SKIPPED',
                    automationStats: { scoresUpdated: 0, duoSlotChanges: 0, scheduleChangesThisWeek: 0 }
                };
            }
            console.log('LIVE_CHECK: at least one game is in progress - proceeding with a real update');
        }

        // Next week's schedule, saved ahead of time. The frontend reads
        // kickoff times and byes from nfl_schedule, and the week now
        // switches at Wednesday noon ET on the dot - without this, the new
        // week's rows only existed once a run had happened IN that week,
        // so for a while after the switch there were no game times (and
        // no bye detection) for anyone. Best effort, same as the
        // current week's fetch.
        if (currentWeek < 18) {
            await this.fetchNFLSchedule(currentWeek + 1);
        }

        // Load existing state from Supabase (replaces the old file-based JSON read)
        const cleanedSubstitutionsRaw = await this.dataLayer.loadSubstitutions();
        let { validSubstitutions: cleanedSubstitutions, modifiedForSave } = this.cleanupSubstitutions(cleanedSubstitutionsRaw, currentWeek);
        const rosterChanges = await this.dataLayer.loadRosterChanges();
        this.managerChanges = await this.dataLayer.loadManagerChanges();

        // Weekly schedule-change check: compares this week's live schedule against the
        // baseline captured at the first checkpoint of the week, flagging any game whose
        // kickoff time moved since (flex scheduling, weather reschedule, etc). This is purely
        // informational - hasPlayerGameStarted() already fetches live schedule data on every
        // checkpoint regardless, so locking behavior doesn't depend on this. It just surfaces
        // the change here instead of you having to notice it in the Action logs.
        const priorSnapshotRecord = await this.dataLayer.loadScheduleSnapshot(currentWeek);
        const priorSnapshotForWeek = priorSnapshotRecord ? priorSnapshotRecord.teams : null;
        const scheduleCheck = await this.checkForScheduleChanges(currentWeek, priorSnapshotForWeek);
        const scheduleSnapshotTeams = priorSnapshotForWeek || scheduleCheck.snapshot;
        const scheduleSnapshotCapturedAt = priorSnapshotRecord ? priorSnapshotRecord.capturedAt : new Date().toISOString();

        const existingWeekChanges = await this.dataLayer.loadScheduleChanges(currentWeek);
        const changeKey = c => `${c.team}|${c.type}|${c.newTime || ''}`;
        const existingChangeKeys = new Set(existingWeekChanges.map(changeKey));
        const newlyDetectedChanges = scheduleCheck.changes.filter(c => !existingChangeKeys.has(changeKey(c)));

        // Slot changes run BEFORE scoring. Scores for the current week
        // come from whoever holds each slot, so scoring first meant the
        // run that made a change (an original reclaiming his slot, a
        // standby or auto-sub stepping in) still saved the old
        // occupant's points. The Teams tab read the live slot and showed
        // the new player while Showdown read the saved scores and showed
        // the old one, until the next run caught up.
        //
        // Process every duo slot: pre-lock slots are skipped entirely (fully
        // owner-editable), locked slots get the full healthy/temporary/permanent
        // decision tree. This runs the same way regardless of checkpoint type -
        // the old checkpoint-specific dispatch (deep vs light check) belonged to
        // the previous substitutions-layered model and no longer applies now
        // that duos is the single source of truth.
        let slotEvents = [];
        if (shouldRunSubstitutions) {
            slotEvents = await this.processDuoSlots(currentWeek, cleanedSubstitutions);
            console.log(`${checkpointType}: ${slotEvents.length} duo slot change(s) this run`);

            if (slotEvents.length > 0) {
                // Re-read what those changes just wrote. The substitution
                // snapshot is replaced as a whole, including its cleanup
                // list, so nothing from the earlier stale read gets
                // written back over a close-out made during this run.
                await this.loadKnownDuos();
                const refreshedRaw = await this.dataLayer.loadSubstitutions();
                ({ validSubstitutions: cleanedSubstitutions, modifiedForSave } = this.cleanupSubstitutions(refreshedRaw, currentWeek));
            }
        }

        // Update scores
        const existingScoresForFallback = { main: {}, nextup: {}, boom: {} }; // inactive-team historical fallback; see updateAllScores
        const { scores: allScores, playerIds: allPlayerIds, wasBye: allWasBye, subInfo: allSubInfo } = await this.updateAllScores(cleanedSubstitutions, rosterChanges, existingScoresForFallback);

        // Brown Bell weekly bonus matchups - a separate round-robin schedule,
        // scored off this week's Main Award totals (already computed above).
        // Recomputed every run so bonus standings update live through the week,
        // same as everything else - not locked until some explicit finalization step.
        //
        // GATE: only compute/save results once Sleeper actually has real stat
        // data for this week. Before that (pre-season, or just before that
        // week's games start), every team's total is genuinely 0 - not
        // because they tied, but because nothing has been played yet. Without
        // this check, every matchup gets saved as a real "0-0 tie" with
        // real bonus points awarded, which is wrong and (if it already
        // happened on an earlier run before this check existed) needs
        // cleaning up, not just avoiding going forward.
        const weekScoresCheck = await this.getWeeklyScores(currentWeek);
        // Check for genuinely non-zero activity, not just key presence -
        // Sleeper's matchups endpoint can pre-populate every rostered
        // player's entry at 0 points before any games start, rather than
        // returning an empty structure. Checking for keys alone would have
        // treated that pre-populated placeholder data as "the week has
        // started" - it hasn't, every value is a real, uniform zero.
        const weekHasRealData = Object.values(weekScoresCheck).some(points => points > 0);

        if (weekHasRealData) {
            const brownBellWeekTotals = {};
            for (const [teamName, byWeek] of Object.entries(allScores.main || {})) {
                const byIndex = byWeek[currentWeek] || {};
                brownBellWeekTotals[teamName] = Object.values(byIndex).reduce((sum, p) => sum + (p || 0), 0);
            }
            const brownBellMatchups = this.getBrownBellMatchupsForWeek(currentWeek);
            const brownBellBonuses = this.computeBrownBellBonuses(brownBellMatchups, brownBellWeekTotals);

            // Per-matchup finality: a matchup only needs its OWN 4 players
            // (both teams' Main Award duos) to have finished their games -
            // it doesn't need to wait for unrelated games elsewhere in the
            // week (e.g. Monday Night Football) if everyone involved
            // already played Thursday or Sunday. Matches standard fantasy
            // convention at the level that actually matters here: the
            // specific matchup's own record, not the whole week as one unit.
            const weekSchedule = this.cachedSchedule?.[currentWeek] || {};
            const isPlayerDone = (sleeperId) => {
                const player = sleeperId ? this.playersData[sleeperId] : null;
                if (!player || !player.team) return false; // can't resolve - be conservative, don't declare final
                const status = weekSchedule[player.team]?.status;
                return status === 'post' || status === 'bye';
            };

            const matchupIsFinal = {};
            for (const [teamA, teamB] of brownBellMatchups) {
                const playersInvolved = [
                    ...(this.knownDuos.main?.[teamA] || []),
                    ...(this.knownDuos.main?.[teamB] || [])
                ].filter(Boolean);

                // Zero players set on either side means there's no real
                // matchup to speak of yet - don't vacuously call that final.
                const allDone = playersInvolved.length > 0 &&
                    playersInvolved.every(duoPlayer => isPlayerDone(duoPlayer.sleeperId));

                matchupIsFinal[teamA] = allDone;
                matchupIsFinal[teamB] = allDone;
            }

            // A matchup's OWN win/loss is genuinely decided as soon as its own
            // 4 players are done (matchupIsFinal above) - that part doesn't
            // depend on anything else. But the TIER and bonus AMOUNT come from
            // ranking all 6 matchups' winning scores against each other in one
            // shared sort (see computeBrownBellBonuses) - so a team's tier can
            // still shift if a DIFFERENT, still-pending matchup elsewhere in
            // the week later posts a score that reshuffles the ranking. The
            // bonus amount isn't genuinely final until every matchup that
            // week is done, even if this specific one already is.
            const weekBonusIsStable = brownBellMatchups.length > 0 &&
                brownBellMatchups.every(([teamA, teamB]) => matchupIsFinal[teamA] && matchupIsFinal[teamB]);

            const isFinalByTeamName = {};
            for (const teamName of Object.keys(matchupIsFinal)) {
                isFinalByTeamName[teamName] = matchupIsFinal[teamName] && weekBonusIsStable;
            }

            // matchupIsFinal itself, passed through unmodified - a specific
            // matchup's own winner is genuinely decided as soon as its own
            // 4 players are done, independent of the rest of the week (see
            // the comment above matchupIsFinal). This is what should drive
            // the season-long W-L-T record, updating matchup by matchup as
            // each one wraps up - rather than isFinalByTeamName above,
            // which correctly waits for the whole week before the TIER and
            // BONUS AMOUNT are stable, but was also (incorrectly, per a
            // real reported case) the only flag the record itself could
            // use, forcing every matchup's record to wait on the week's
            // single slowest game.
            await this.dataLayer.saveBonusResults(currentWeek, brownBellBonuses, isFinalByTeamName, matchupIsFinal);

            // Generate this week's shareable recap the moment the whole
            // week is genuinely done (same condition that clears "(Not
            // Final)" on the matchup cards) - saveWeeklyRecapIfNotExists
            // is itself a no-op if one was already generated on an
            // earlier run, so this is safe to reach on every run.
            if (weekBonusIsStable) {
                const recapContent = await this.buildWeeklyRecap(currentWeek, brownBellMatchups, brownBellBonuses, allScores, allPlayerIds);
                await this.dataLayer.saveWeeklyRecapIfNotExists(currentWeek, recapContent);
            }
        } else {
            console.log(`No real score data yet for week ${currentWeek} - skipping bonus computation and clearing any stale results`);
            await this.dataLayer.clearBonusResultsForWeek(currentWeek);
        }

        // Persist everything to Supabase - this replaces the single JSON file write.
        // Substitutions and scores are the actual core of the automation and should
        // always be saved. The schedule-change check is informational on top of that -
        // if the schedule fetch failed entirely (network blip, external API hiccup),
        // that should never take down the whole run, so it's skipped gracefully here
        // rather than trying to save a null snapshot (which the DB correctly rejects).
        //
        // Note: processDuoSlots() above already wrote any new substitution log
        // entries directly via dataLayer.logSubstitution() as they happened - this
        // call only persists cleanupSubstitutions()'s in-memory fixups (e.g. an
        // invalid date range correction) to the existing rows, nothing new.
        await this.dataLayer.saveSubstitutions(modifiedForSave);
        await this.dataLayer.saveWeeklyScores(allScores, allPlayerIds, this.playersData, allWasBye, allSubInfo);
        if (scheduleSnapshotTeams) {
            await this.dataLayer.saveScheduleSnapshot(currentWeek, scheduleSnapshotTeams, scheduleSnapshotCapturedAt);
            await this.dataLayer.saveScheduleChanges(currentWeek, newlyDetectedChanges);
        } else {
            console.warn('⚠️ Skipping schedule snapshot/change save - schedule fetch returned no data this run');
        }
        const summary = {
            version: '3.0',
            timestamp: new Date().toISOString(),
            currentWeek,
            sleeperLeagueId: this.leagueId,
            lastCheckpointType: checkpointType || 'ROUTINE_UPDATE',
            automationStats: {
                scoresUpdated: Object.keys(allScores.main).length + Object.keys(allScores.nextup).length,
                duoSlotChanges: slotEvents.length,
                scheduleChangesThisWeek: existingWeekChanges.length + newlyDetectedChanges.length
            }
        };

        return summary;
    }

    async testScheduleFetch(week) {
        console.log('\n🧪 TESTING NFL SCHEDULE FETCH\n');

        await this.initializeLeagueData();

        const schedule = await this.fetchNFLSchedule(week);

        if (!schedule) {
            console.log('❌ Failed to fetch schedule');
            return;
        }

        console.log(`\n📋 Week ${week} Schedule Summary:`);
        console.log(`Total teams: ${Object.keys(schedule).length}`);

        // Group by game time
        const games = {};
        Object.entries(schedule).forEach(([team, info]) => {
            if (info.date === null) {
                console.log(`🏖️ ${team}: BYE WEEK`);
            } else {
                const dateKey = info.date.toISOString();
                if (!games[dateKey]) games[dateKey] = [];
                games[dateKey].push(team);
            }
        });

        // Show games in chronological order
        const sortedTimes = Object.keys(games).sort();
        sortedTimes.forEach(time => {
            const date = new Date(time);
            const teams = games[time];
            console.log(`\n⏰ ${date.toLocaleString('en-US', {
                weekday: 'long',
                month: 'short',
                day: 'numeric',
                hour: 'numeric',
                minute: '2-digit',
                timeZone: 'America/New_York'
            })} ET`);
            console.log(`   Teams: ${teams.join(', ')}`);
        });

        // Test game started logic for a few teams
        console.log('\n🔍 Testing Game Started Logic:');
        const testTeams = ['PIT', 'CIN', 'BAL', 'BUF'];
        for (const team of testTeams) {
            // Find a player from this team
            const player = Object.values(this.playersData).find(p => p.team === team);
            if (player) {
                const hasStarted = await this.hasPlayerGameStarted(player.player_id, week);
                const status = schedule[team];
                console.log(`${team} (${player.first_name} ${player.last_name}): Game started = ${hasStarted}, Status = ${status?.date ? 'Playing' : 'BYE'}`);
            }
        }
    }

    async run() {
        try {
            console.log('🏈 Starting Brown Bell automation...');

            // generateCompleteData() persists everything to Supabase itself - there is
            // no file to write here anymore, just the run summary for the Action log.
            const data = await this.generateCompleteData();

            console.log('✅ Automation complete!');
            console.log(`📊 Updated ${data.automationStats.scoresUpdated} team scores`);
            console.log(`🔄 ${data.automationStats.duoSlotChanges} duo slot change(s) this run`);
            console.log(`📅 Schedule changes flagged this week: ${data.automationStats.scheduleChangesThisWeek}`);
            console.log(`📅 Current week: ${data.currentWeek}`);

            return data;

        } catch (error) {
            console.error('❌ Automation failed:', error);
            throw error;
        }
    }
}

// Run automation
const leagueId = process.env.SLEEPER_LEAGUE_ID || '1313661584425385984'; // 2026 season
const automator = new BrownBellAutomator(leagueId);

if (require.main === module) {
    // TEST MODE: Set environment variable to test schedule fetch
    if (process.env.TEST_SCHEDULE === 'true') {
        const testWeek = parseInt(process.env.TEST_WEEK || '7');
        automator.testScheduleFetch(testWeek)
            .then(() => process.exit(0))
            .catch(error => {
                console.error(error);
                process.exit(1);
            });
    } else {
        // Normal automation
        automator.run()
            .then(() => process.exit(0))
            .catch(error => {
                console.error(error);
                process.exit(1);
            });
    }
}

module.exports = BrownBellAutomator;