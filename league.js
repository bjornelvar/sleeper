const API_BASE = "https://api.sleeper.app/v1";
const params = new URLSearchParams(location.search);
const leagueId = params.get("leagueId");
const leagueName = params.get("leagueName") ?? "League";

const $ = (sel) => document.querySelector(sel);
const leagueEl = $("#league-name");
const weekEl = $("#week-label");
const listEl = $("#standings");
const loadingEl = $("#loading");
const errorEl = $("#error");
const modeEl = $("#mode");

if (leagueEl) leagueEl.textContent = leagueName;

const fmt2 = (n) => {
  const x = Number(n);
  return Number.isFinite(x) ? x.toFixed(2) : n;
};

async function fetchJSON(url) {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  return res.json();
}

// Sleeper's own app reads live scores, stats and projections from this endpoint. Unlike the REST
// endpoints it isn't CDN-cached (REST matchups lag up to ~6 min, the schedule up to ~20 min).
async function gql(query) {
  const res = await fetch("https://sleeper.com/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query })
  });
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  const { data, errors } = await res.json();
  if (errors?.length) throw new Error(errors[0]?.message ?? "Sleeper GraphQL error");
  return data;
}

const round2 = (n) => Math.round(n * 100) / 100;

async function load() {
  try {
    if (!leagueId) {
      throw new Error("Missing leagueId. Add ?leagueId=<SLEEPER_LEAGUE_ID> to the URL.");
    }

    loadingEl?.classList.remove("hidden");
    errorEl.textContent = "";

    // Fetch core state + league
    const [state, league] = await Promise.all([
      fetchJSON(`${API_BASE}/state/nfl`),
      fetchJSON(`${API_BASE}/league/${leagueId}`)
    ]);

    // The week to add on top of roster W-L/points = first week Sleeper hasn't scored into them yet.
    // Not state.week: that flips to next week right after MNF, before the finished week is scored.
    const week = Number(league?.settings?.last_scored_leg ?? (state?.week - 1)) + 1;
    const playoffStart = Number(league?.settings?.playoff_week_start ?? Number.POSITIVE_INFINITY);
    const seasonType = league?.season_type || state?.season_type || "regular";

    if (weekEl && Number.isFinite(week) && week > 0) {
      weekEl.textContent = `Week ${week}${seasonType !== "regular" ? ` • ${seasonType}` : ""}`;
    }

    // Rosters + Users
    const [rosters, users] = await Promise.all([
      fetchJSON(`${API_BASE}/league/${leagueId}/rosters`),
      fetchJSON(`${API_BASE}/league/${leagueId}/users`)
    ]);

    const userMap = new Map(users.map(u => [u.user_id, u]));
    const rosterMap = new Map();

    for (const r of rosters) {
      const baseFpts = Number(r?.settings?.fpts ?? 0);
      const baseFptsDec = Number(r?.settings?.fpts_decimal ?? 0);
      const startingPoints = baseFpts + baseFptsDec / 100;

      const wins = Number(r?.settings?.wins ?? 0);
      const losses = Number(r?.settings?.losses ?? 0);
      const ties = Number(r?.settings?.ties ?? 0);
      const ownerId = r?.owner_id ?? null;

      const rosterTeamName = r?.metadata?.team_name?.trim?.();
      const userName = userMap.get(ownerId)?.display_name?.trim?.();

      const name =
        (rosterTeamName && rosterTeamName.length > 0) ? rosterTeamName :
        (userName && userName.length > 0) ? userName :
        `Team ${r?.roster_id}`;

      rosterMap.set(r.roster_id, {
        rosterId: r.roster_id,
        name,
        wins,
        losses,
        ties,
        points: startingPoints,
        // This week's points and result ("W" / "L" / null), per mode
        week: { live: 0, proj: 0 },
        weekRes: { live: null, proj: null },
        opp: null
      });
    }

    // Add current week’s live + projected points and wins if still in regular season
    if (Number.isFinite(week) && week > 0 && seasonType === "regular" && week < playoffStart) {
      const matchups = await fetchJSON(`${API_BASE}/league/${leagueId}/matchups/${week}`);
      // One call for game clocks + starters' live stats and projections ("0" = empty starter slot)
      const ids = JSON.stringify([...new Set(matchups.flatMap(m => m.starters ?? []))].filter(id => id !== "0"));
      const args = `sport: "nfl", season: "${state.season}", season_type: "regular", week: ${week}`;
      const live = await gql(`query live {
        scores(${args}) { game_id status metadata }
        stat: stats_for_players_in_week(${args}, category: "stat", player_ids: ${ids}) { player_id stats }
        proj: stats_for_players_in_week(${args}, category: "proj", player_ids: ${ids}) { player_id game_id stats }
      }`);

      // Score stats with the league's own scoring settings (handles custom scoring; matches Sleeper's official points)
      const scoring = league?.scoring_settings ?? {};
      const score = (stats) => Object.entries(stats ?? {}).reduce((sum, [k, v]) => sum + v * (scoring[k] ?? 0), 0);
      const games = new Map((live?.scores ?? []).map(g => [g.game_id, g]));
      const actualById = new Map((live?.stat ?? []).map(p => [p.player_id, score(p.stats)]));
      const projById = new Map((live?.proj ?? []).map(p => [p.player_id, { pts: score(p.stats), game: games.get(p.game_id) }]));

      for (const m of matchups) {
        const e = rosterMap.get(m.roster_id);
        if (!e) continue;
        let liveSum = 0, projSum = 0;
        for (const id of m.starters ?? []) {
          const actual = actualById.get(id) ?? Number(m.players_points?.[id] ?? 0);
          const p = projById.get(id);
          liveSum += actual;
          if (!p?.game || p.game.status === "complete") projSum += actual;
          else if (p.game.status === "pre_game") projSum += p.pts;
          // Mid-game: points so far + the projection for the part of the game still to play (as Sleeper does).
          else projSum += actual + p.pts * gameShareLeft(p.game.metadata);
        }
        e.week.live = round2(liveSum);
        e.week.proj = round2(projSum);
      }

      const grouped = new Map();
      for (const m of matchups) {
        if (!grouped.has(m.matchup_id)) grouped.set(m.matchup_id, []);
        grouped.get(m.matchup_id).push(m);
      }
      for (const pair of grouped.values()) {
        if (pair.length !== 2) continue;
        const [a, b] = pair.map(m => rosterMap.get(m.roster_id));
        if (!a || !b) continue;
        a.opp = b;
        b.opp = a;
        for (const mode of ["live", "proj"]) {
          if (a.week[mode] > b.week[mode]) [a.weekRes[mode], b.weekRes[mode]] = ["W", "L"];
          else if (b.week[mode] > a.week[mode]) [a.weekRes[mode], b.weekRes[mode]] = ["L", "W"];
        }
      }
      modeEl?.classList.remove("hidden");
    }

    const resultWords = { live: { W: "Ahead", L: "Behind", null: "Tied" }, proj: { W: "Win", L: "Loss", null: "Tie" } };
    const standingsFor = (mode) => Array.from(rosterMap.values())
      .map(e => ({
        name: e.name,
        wins: e.wins + (e.weekRes[mode] === "W"),
        losses: e.losses + (e.weekRes[mode] === "L"),
        ties: e.ties,
        points: e.points + e.week[mode],
        res: e.weekRes[mode],
        weekLine: e.opp ? `${resultWords[mode][e.weekRes[mode]]} ${fmt2(e.week[mode])}–${fmt2(e.opp.week[mode])}` : ""
      }))
      .sort((x, y) => (y.wins - x.wins) || (y.points - x.points))
      .map((e, i) => ({ rank: i + 1, ...e }));

    const playoffTeams = Number(league?.settings?.playoff_teams ?? 0);
    const selectedMode = () => modeEl?.querySelector("input:checked")?.value ?? "live";
    modeEl?.addEventListener("change", () => render(standingsFor(selectedMode()), playoffTeams));
    render(standingsFor(selectedMode()), playoffTeams);
  } catch (err) {
    errorEl.textContent = err?.message ?? String(err);
    console.error(err);
  } finally {
    loadingEl?.classList.add("hidden");
  }
}

// Share (0–1) of an in-progress game's 60 regulation minutes still to play, from Sleeper's game clock
// (quarter_num + "MM:SS" left in it). Halftime = 0.5; overtime counts as nothing left.
function gameShareLeft(meta) {
  if (meta?.quarter === "HALF") return 0.5;
  const q = Number(meta?.quarter_num);
  if (!(q >= 1)) return 1; // flagged in-game but the clock hasn't started
  const [min, sec] = String(meta?.time_remaining ?? "").split(":").map(Number);
  const left = (4 - q) * 15 + (min || 0) + (sec || 0) / 60;
  return Math.min(1, Math.max(0, left / 60));
}

// Arcade-style ranks: 1ST, 2ND, 3RD, 4TH, 11TH...
const ordinal = (n) => n + ((n % 100 >= 11 && n % 100 <= 13) ? "TH" : ({ 1: "ST", 2: "ND", 3: "RD" }[n % 10] ?? "TH"));

function render(items, playoffTeams) {
  listEl.innerHTML = "";
  for (const t of items) {
    const tr = document.createElement("tr");
    tr.className = "t";

    const rank = document.createElement("td");
    rank.className = "rank";
    rank.textContent = ordinal(t.rank);

    const team = document.createElement("td");
    team.className = "team";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = t.name ?? "";
    const weekLine = document.createElement("span");
    weekLine.className = "week";
    if (t.weekLine) {
      // Fixed-width slot on every row (tie = dim dash) so the score text lines up either way.
      const icon = document.createElement("span");
      icon.className = `res ${t.res ?? "T"}`;
      icon.textContent = { W: "O", L: "X" }[t.res] ?? "-";
      icon.setAttribute("aria-hidden", "true"); // the word after it already says win/loss
      weekLine.append(icon, t.weekLine);
    }
    team.append(name, weekLine);

    const rec = document.createElement("td");
    rec.className = "num rec";
    rec.textContent = `${t.wins}–${t.losses}${t.ties ? `–${t.ties}` : ""}`;

    const pts = document.createElement("td");
    pts.className = "num pts";
    pts.textContent = fmt2(t.points);

    tr.append(rank, team, rec, pts);
    listEl.appendChild(tr);

    if (t.rank === playoffTeams && t.rank < items.length) {
      listEl.insertAdjacentHTML("beforeend", `<tr class="cut"><td colspan="4">Playoff line</td></tr>`);
    }
  }
}

document.addEventListener("DOMContentLoaded", load);
