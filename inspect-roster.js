// Read-only: prints a roster's players with position, team, injury and status from Sleeper.
// Usage: ROSTER_ID=10 node inspect-roster.js
const league = process.env.SLEEPER_LEAGUE_ID || '1313661584425385984';
const rid = process.env.ROSTER_ID || '10';
const H = { 'User-Agent': 'Mozilla/5.0 (compatible; BrownBellApp/1.0)' };
const [rosters, players] = await Promise.all([
  fetch(`https://api.sleeper.app/v1/league/${league}/rosters`, { headers: H }).then(r => r.json()),
  fetch('https://api.sleeper.app/v1/players/nfl', { headers: H }).then(r => r.json()),
]);
const r = rosters.find(x => String(x.roster_id) === String(rid));
const IDP = new Set(['DL','LB','DB','DE','DT','NT','ILB','OLB','MLB','CB','S','FS','SS']);
console.log(`roster ${rid}: ${r.players.length} players; reserve=${(r.reserve||[]).length} taxi=${(r.taxi||[]).length}`);
for (const id of r.players) {
  const p = players[id] || {};
  const pos = p.position || (p.fantasy_positions||[])[0];
  if (!IDP.has(pos)) continue;
  console.log(`IDP ${id} ${p.first_name} ${p.last_name} ${pos} ${p.team||'FA'} status=${p.status} injury=${p.injury_status||'-'} exp=${p.years_exp}${(r.reserve||[]).includes(id)?' RESERVE':''}`);
}
for (const id of ['12571']) { const p = players[id]||{}; console.log(`original ${id}: ${p.first_name} ${p.last_name} ${p.position} ${p.team||'FA'} onRoster=${r.players.includes(id)}`); }
