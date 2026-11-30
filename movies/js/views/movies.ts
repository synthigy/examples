import { layout } from "./layout.ts";
import { esc } from "../lib/bff.ts";
import { icon as renderIcon } from "../lib/icons.ts";
import type { MovieList, MovieDetail, MovieActorList, MovieGenreList } from "../generated/ops.ts";
import { EDITABLE_TYPES, type MovieField } from "../lib/movie-model.ts";
import type { HistoryEntry } from "../lib/movie-history.ts";
import { TITLE_MAX } from "../lib/validate.ts";

// Projection sub-shapes (the nested types the generated row types expose).
type Genre = NonNullable<MovieList["genres"]>[number];
type DetailRating = NonNullable<MovieDetail["movie_ratings"]>[number];
type DetailActor = NonNullable<MovieDetail["actors"]>[number];
// The cast renderer handles a richer actor than the detail query selects today —
// extra fields are optional (always undefined under the current selection).
type CastActor = DetailActor & {
  avatar?: string | null; death_year?: number | null;
  place_of_birth?: string | null; gender?: string | null; popularity?: number | null;
};

// ──────────────────────────────────────────────────────────────────────────
// Movies list — whole row clickable, Tyrell ty-tag for every chip.
// ──────────────────────────────────────────────────────────────────────────

// Shared fragment builders — used by the page AND the /movies-search
// debounced endpoint so the patched HTML can't drift from the rendered HTML.
export function moviesQs(term: string, p: number) {
  const s = new URLSearchParams({
    ...(term ? { q: term } : {}),
    ...(p > 1 ? { page: String(p) } : {}),
  }).toString();
  return s ? "?" + s : "";
}
export function searchMeta(term: string, total: number) {
  return `${term ? `<a class="movies-search-clear" href="/movies">clear</a> · ` : ""}${total} match${total === 1 ? "" : "es"}`;
}
const PAGER_BTN = "pager-btn inline-flex items-center gap-1.5 px-3.5 py-[7px] rounded-lg border text-[0.88rem] no-underline";
export function moviesPagerInner(term: string, page: number, pages: number) {
  if (pages <= 1) return "";
  const href = (p: number) => `/movies${moviesQs(term, p)}`;
  return /* html */ `
    ${
      page > 1
        ? `<a class="${PAGER_BTN}" href="${href(page - 1)}">${renderIcon("arrow-left", { size: "sm" })} Prev</a>`
        : `<span class="${PAGER_BTN} disabled">${renderIcon("arrow-left", { size: "sm" })} Prev</span>`
    }
    <span class="pager-status">Page ${page} of ${pages}</span>
    ${
      page < pages
        ? `<a class="${PAGER_BTN}" href="${href(page + 1)}">Next ${renderIcon("arrow-right", { size: "sm" })}</a>`
        : `<span class="${PAGER_BTN} disabled">Next ${renderIcon("arrow-right", { size: "sm" })}</span>`
    }`;
}

export function moviesPage({
  user,
  initial,
  actors = [],
  genres = [],
  error,
  term = "",
  page = 1,
  total = 0,
  perPage = 20,
}: {
  user: any; initial: MovieList[]; actors?: MovieActorList[]; genres?: MovieGenreList[];
  error?: string | null; term?: string; page?: number; total?: number; perPage?: number;
}) {
  const pages = Math.max(1, Math.ceil(total / perPage));
  return layout({
    title: "Movies",
    user,
    // Stream tracks the CURRENT page/search window — every page is live.
    stream: `/stream/movies${moviesQs(term, page)}`,
    content: /* html */ `
      <section class="movies-head grid grid-cols-[1fr_auto] items-end gap-6 mb-[18px] max-[860px]:grid-cols-1 max-[860px]:gap-4">
        <div>
          <h1 class="m-0 mb-1.5 text-[1.45rem] font-bold tracking-[-0.02em]">Top-rated movies</h1>
          <p class="hint m-0">
            Live — this page tracks its own window via
            <code>Movie.watchList({ q, limit, offset })</code>. Rate any visible
            movie and its row updates in place.
          </p>
        </div>
        <div class="flex flex-col items-end gap-1.5 whitespace-nowrap max-[860px]:items-start">
          <ty-button
            flavor="primary"
            size="sm"
            data-on:click="$_modalOpen = true">
            ${renderIcon("plus", { slot: "start", size: "sm" })}
            Add movie
          </ty-button>
        </div>
      </section>

      <div class="flex items-center gap-2.5 mb-4 flex-wrap">
        <ty-input id="movie-search" class="flex-1 max-w-[420px] max-[560px]:basis-full" type="search" value="${esc(term)}"
                  placeholder="Search movies by title…" autocomplete="off"
                  debounce="400"
                  data-on:input="@get('/movies-search?q=' + encodeURIComponent(evt.detail.value || ''))">
          ${renderIcon("search", { slot: "start", size: "sm" })}
        </ty-input>
        <span id="movies-meta" class="movies-search-count ml-auto max-[560px]:ml-0">${searchMeta(term, total)}</span>
      </div>

      ${
        error
          ? `<div class="movies-error" style="background:#3a1212;color:#ffb4b4;border:1px solid #ff4040;padding:14px 16px;border-radius:6px;margin:12px 0;line-height:1.5;">
        <strong>Initial fetch failed.</strong> ${esc(error)}
        <br><a href="/logout" style="color:#ffb4b4;text-decoration:underline;">Log out and sign back in</a> if this looks session-related.
      </div>`
          : ""
      }

      <ul id="movies" class="movies list-none p-0 m-0 rounded-lg border overflow-hidden" data-tour="movies-list">
        ${initial.map((m, i) => movieRow(m, { tour: i === 0 })).join("")}
      </ul>

      <nav id="movies-pager" class="flex items-center justify-center gap-[18px] mt-5 mb-2">${moviesPagerInner(term, page, pages)}</nav>

      <aside id="debug-ribbon" class="debug-ribbon ty-content" hidden>
        <header class="ribbon-header">
          <span class="ribbon-title">
            <span class="ribbon-dot"></span>
            event console
          </span>
          <span class="ribbon-header-end">
            <span class="ribbon-meta">/data/events</span>
            <button type="button" id="debug-ribbon-close" class="ribbon-close" aria-label="Hide event console">&times;</button>
          </span>
        </header>
        <pre id="debug-log" class="ribbon-log"></pre>
      </aside>
      <button type="button" id="debug-ribbon-restore" class="ribbon-restore">
        ${renderIcon("terminal", { size: "sm" })}
        event console
      </button>
      <script>
        (function () {
          // Hidden by default — only shown once the user explicitly restores it,
          // remembered per-browser so it stays out of the way across reloads.
          // Docked into the footer's #footer-tools slot alongside the
          // Model/Data/Files/Logs rail (see layout.ts) instead of floating fixed.
          // #footer-tools lives in <footer>, which this script — rendered
          // inside <main> — precedes in the DOM, so the slot doesn't exist
          // yet at parse time; wait for DOMContentLoaded like layout.ts does.
          var KEY = "movies-debug-ribbon-hidden";
          var ribbon = document.getElementById("debug-ribbon");
          var restore = document.getElementById("debug-ribbon-restore");
          var closeBtn = document.getElementById("debug-ribbon-close");
          if (!ribbon || !restore || !closeBtn) return;
          function apply(hidden) {
            ribbon.hidden = hidden;
            restore.hidden = !hidden;
          }
          apply(localStorage.getItem(KEY) !== "0");
          closeBtn.addEventListener("click", function () {
            localStorage.setItem(KEY, "1");
            apply(true);
          });
          restore.addEventListener("click", function () {
            localStorage.setItem(KEY, "0");
            apply(false);
          });
          function dock() {
            var slot = document.getElementById("footer-tools");
            if (slot) slot.appendChild(restore);
          }
          if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", dock);
          else dock();
        })();
      </script>

      ${movieModal({ actors, genres })}
    `,
  });
}

export function movieRow(m: MovieList, { fresh = false, tour = false }: { fresh?: boolean; tour?: boolean } = {}) {
  // Count + average are operations in the query (count(...), avg(...)) — no
  // per-rating rows shipped to the BFF, no JS reduce. Detail view still pulls rows.
  const count = m.rating_count ?? 0;
  const actorCount = m.actor_count ?? 0;
  const avgVal = m.avg_rating;
  const avg = avgVal != null ? Number(avgVal).toFixed(2) : null;
  const year = m.release_year;
  const genres = (m.genres ?? []).slice(0, 3);
  const flashClass = fresh ? `flash-${count % 2 === 0 ? "a" : "b"}` : "";

  return /* html */ `<li id="movie-${esc(m.xid)}" class="movie relative">
    <a class="movie-link grid grid-cols-[auto_minmax(0,1fr)_auto] gap-4 items-center px-[22px] py-3.5 relative no-underline max-[860px]:grid-cols-[auto_1fr] max-[860px]:gap-2" href="/movies/${esc(m.xid)}"${tour ? ` data-tour="movie-link"` : ""}>
      ${moviePoster(m, "movie-thumb shrink-0 max-[860px]:row-span-2")}
      <div class="min-w-0">
        <div class="truncate font-medium text-base leading-[1.3] mb-1.5">${esc(m.title ?? "(untitled)")}</div>
        <div class="movie-meta flex flex-wrap items-center gap-1.5 text-[0.82rem]">
          ${year ? `<span class="movie-year text-[0.78rem] font-medium tabular-nums mr-0.5">${esc(String(year))}</span>` : ""}
          ${genres.map((g) => genreTag(g)).join("")}
        </div>
      </div>
      <div class="movie-stats inline-flex items-center gap-2 px-1.5 py-1 rounded-md whitespace-nowrap ${flashClass}">
        ${
          actorCount > 0
            ? `<ty-tag size="sm" flavor="neutral" title="${actorCount} cast member${actorCount === 1 ? "" : "s"}">
               ${renderIcon("users", { slot: "start", size: "xs" })}
               <span class="tabular-nums font-semibold">${actorCount}</span>
             </ty-tag>`
            : ""
        }
        ${
          avg
            ? `<ty-tag size="sm" flavor="rating">
               ${renderIcon("star", { slot: "start", size: "xs" })}
               <span class="tabular-nums font-semibold">${esc(avg)}</span>
             </ty-tag>
             <span class="movie-stats-count text-[0.78rem] font-medium tabular-nums min-w-6 text-right">${count}</span>`
            : `<ty-tag size="sm" flavor="neutral">no ratings</ty-tag>`
        }
      </div>
    </a>
  </li>`;
}

// The two panels below the card that are NOT part of the typed watchDetail()
// projection: fields from the modeler and the audit history. serve.ts renders
// them separately (they need their own reads) and hands the latest HTML back
// in every time the card itself re-renders, so a card repaint never blanks them.
export type DetailSide = { extras?: string; history?: string };

export function movieDetailCard(movie: MovieDetail, side: DetailSide = {}) {
  const genres = movie.genres ?? [];
  const actors = (movie.actors ?? []).slice().sort(byActorName);
  const ratings = (movie.movie_ratings ?? []).slice().sort(byRatingTimeDesc);
  const avg = ratings.length
    ? (
        ratings.reduce((a, r) => a + (r.value ?? 0), 0) / ratings.length
      ).toFixed(2)
    : null;

  return /* html */ `<section id="movie-${esc(movie.xid)}" class="movie-detail max-w-[920px]">
    <div class="flex items-center justify-between mb-4">
      <a class="back-link inline-flex items-center gap-1 text-[0.84em] tracking-[0.02em]" href="/movies">
        ${renderIcon("arrow-left", { size: "sm" })}
        all movies
      </a>
      <ty-button flavor="neutral" size="sm" data-indicator="_editLoading" data-attr:loading="$_editLoading"
                 data-on:click="@get('/movies/${esc(movie.xid)}/edit')">
        ${renderIcon("pencil", { slot: "start", size: "sm" })}
        Edit
      </ty-button>
    </div>

    <article class="detail-card rounded-xl mb-8 border overflow-hidden">
      <div class="detail-head pt-[26px] px-7 pb-[22px] max-[560px]:px-4 max-[560px]:pt-5 max-[560px]:pb-4">
        ${moviePoster(movie, "detail-poster shrink-0")}
        <div class="detail-head-text min-w-0">
        <h1 id="movie-title" class="m-0 mb-3.5 max-[560px]:mb-2.5 text-[2rem] max-[560px]:text-[1.4rem] font-bold tracking-[-0.025em] leading-[1.1]">${esc(movie.title ?? "(untitled)")}</h1>
        <div class="flex flex-wrap items-center gap-2 mb-[22px] max-[560px]:mb-0">
          <span class="detail-score-inline inline-flex items-baseline gap-1 px-3 py-1 rounded-lg border font-bold tabular-nums">
            ${renderIcon("star", { size: "sm" })}
            <span class="text-[1.1rem] tracking-[-0.01em]">${avg ?? "—"}</span>
            <span class="detail-score-divider text-[0.8rem] mx-px font-normal">/</span>
            <span class="detail-score-max text-[0.9rem] font-semibold">5</span>
          </span>
          <span class="detail-meta-sep mx-0.5 select-none">·</span>
          <span class="detail-rating-count inline-flex items-center gap-1 tabular-nums">
            ${renderIcon("users", { size: "xs" })}
            ${ratings.length} rating${ratings.length === 1 ? "" : "s"}
          </span>
          <span class="detail-meta-sep mx-0.5 select-none">·</span>
          ${
            movie.release_year
              ? `<span class="detail-year text-[0.92rem] font-medium tabular-nums" id="movie-year">${esc(movie.release_year)}</span>`
              : `<span class="detail-year detail-year-empty text-[0.92rem] font-medium">year unknown</span>`
          }
          ${
            genres.length
              ? `<span class="detail-meta-sep mx-0.5 select-none">·</span>
               <span class="inline-flex flex-wrap gap-1 items-center">${genres.map((g) => genreTag(g)).join("")}</span>`
              : ""
          }
        </div>
        </div>
        <form class="rate-form flex items-center gap-2.5 flex-wrap" data-tour="rate"
              data-signals="{rateValue: 4, _rateHover: 0, _rateErr: ''}"
              data-on:submit__prevent="$_rateErr = ''; @post('/movies/${esc(movie.xid)}/rate')">
          <span class="rate-form-label mr-1.5">Add your rating</span>
          ${starPicker()}
          <ty-button flavor="primary" type="submit" size="sm">
            ${renderIcon("send", { slot: "start", size: "sm" })}
            Submit
          </ty-button>
          <span class="form-error basis-full" data-show="$_rateErr" data-text="$_rateErr" style="display:none"></span>
        </form>
      </div>
      <div class="detail-card-footer flex items-center justify-between gap-3 px-7 py-[11px] flex-wrap max-[560px]:px-4">
        <ty-copy value="${esc(movie.xid)}" size="sm">
          <span class="detail-id-label mr-1">xid</span>
          <code class="detail-id-value px-1.5 py-0.5 rounded">${esc(movie.xid)}</code>
        </ty-copy>
        <span class="detail-card-hint">edits propagate live via <code>watchDetail()</code></span>
      </div>
    </article>

    <div id="movie-extras">${side.extras ?? ""}</div>
    <div id="movie-history">${side.history ?? ""}</div>

    <section class="mb-8">
      <h2 class="section-title m-0 mb-3.5 flex items-center gap-2 text-[0.78rem]">
        ${renderIcon("users", { size: "sm" })}
        Cast <span class="section-count px-[9px] py-0.5 rounded-full ml-1">${actors.length}</span>
      </h2>
      ${
        actors.length
          ? /* html */ `<div class="grid grid-cols-[repeat(auto-fill,minmax(158px,1fr))] gap-3.5">
            ${actors.slice(0, 24).map(actorCard).join("")}
          </div>`
          : `<p class="empty-panel m-0 px-[22px] py-[18px] rounded-lg">No cast credited in the dataset for this title.</p>`
      }
    </section>

    <section class="mb-8">
      <h2 class="section-title m-0 mb-3.5 flex items-center gap-2 text-[0.78rem]">
        ${renderIcon("star", { size: "sm" })}
        Ratings <span class="section-count px-[9px] py-0.5 rounded-full ml-1">${ratings.length}</span>
      </h2>
      ${
        ratings.length
          ? /* html */ `<ul id="ratings" class="ratings list-none p-0 m-0 rounded-lg border overflow-hidden" data-tour="rating-list">
            ${ratings.map(ratingRow).join("")}
          </ul>`
          : `<p class="empty-panel m-0 px-[22px] py-[18px] rounded-lg">No ratings yet — be the first.</p>`
      }
    </section>
  </section>`;
}

export function movieDetailPage({ user, movie, actors = [], genres = [], side = {} }: {
  user: any; movie: MovieDetail; actors?: MovieActorList[]; genres?: MovieGenreList[]; side?: DetailSide;
}) {
  return layout({
    title: movie.title ?? "Movie",
    user,
    stream: `/stream/movies/${encodeURIComponent(movie.xid)}`,
    content: movieDetailCard(movie, side) + movieModal({ movie, actors, genres }),
  });
}

// ──────────────────────────────────────────────────────────────────────────
// Fields from the modeler — attributes on Movie that the generated client
// does not know about, read from the live schema (lib/movie-model.ts).
// ──────────────────────────────────────────────────────────────────────────

export function extrasPanel(xid: string, extras: MovieField[], values: Record<string, unknown>) {
  const rows = extras.map((f) => extraRow(xid, f, values[f.name])).join("");
  return /* html */ `<section class="mb-8" data-tour="extra-fields">
    <h2 class="section-title m-0 mb-3.5 flex items-center gap-2 text-[0.78rem]">
      ${renderIcon("blocks", { size: "sm" })}
      Fields from the modeler <span class="section-count px-[9px] py-0.5 rounded-full ml-1">${extras.length}</span>
    </h2>
    ${
      extras.length
        ? `<div class="extras rounded-lg border overflow-hidden">${rows}</div>`
        : /* html */ `<div class="empty-panel extras-empty m-0 px-[22px] py-[18px] rounded-lg">
            <p class="m-0 mb-3">
              This app was generated for <code>title</code>, <code>release_year</code> and
              <code>poster</code> — nothing else. Add an attribute to <strong>Movie</strong> in the
              modeler and deploy: it shows up here, editable, without a restart or a codegen run.
            </p>
            <ty-button size="sm" flavor="success" onclick="window.SYNTHIGY_TOOLS && SYNTHIGY_TOOLS.open('model')">
              ${renderIcon("external-link", { slot: "start", size: "sm" })}
              Open the modeler
            </ty-button>
          </div>`
    }
  </section>`;
}

function extraRow(xid: string, f: MovieField, value: unknown) {
  const label = /* html */ `<span class="extra-name"><code>${esc(f.name)}</code><span class="extra-type">${esc(f.type)}</span></span>`;
  if (!EDITABLE_TYPES.has(f.type)) {
    return /* html */ `<div class="extra-row">${label}<code class="extra-value">${esc(formatValue(value))}</code></div>`;
  }
  const text = value == null ? "" : String(value);
  // Attribute names are snake_case identifiers, so they are safe both as a
  // signal key and inside the expression.
  return /* html */ `<form class="extra-row" data-signals="${esc(JSON.stringify({ xf: { [f.name]: text } }))}"
        data-on:submit__prevent="@post('/movies/${esc(xid)}/field?name=${esc(f.name)}')">
    ${label}
    <ty-input size="sm" value="${esc(text)}" placeholder="${f.type === "boolean" ? "true / false" : "empty"}"
              data-on:input="$xf.${f.name} = evt.detail.value">
      <ty-button slot="end" flavor="primary" type="submit" size="sm">
        ${renderIcon("save", { slot: "start", size: "sm" })}
        Save
      </ty-button>
    </ty-input>
  </form>`;
}

// ──────────────────────────────────────────────────────────────────────────
// History — the movie's audit trail (lib/movie-history.ts)
// ──────────────────────────────────────────────────────────────────────────

const HISTORY_ROWS = 8;

export function historyPanel(xid: string, entries: HistoryEntry[], error: string | null = null) {
  return /* html */ `<section class="mb-8" data-tour="history">
    <h2 class="section-title m-0 mb-3.5 flex items-center gap-2 text-[0.78rem]">
      ${renderIcon("history", { size: "sm" })}
      History <span class="section-count px-[9px] py-0.5 rounded-full ml-1">${entries.length}</span>
      <span class="section-hint ml-auto">audit/persist · <code>client.history</code></span>
    </h2>
    ${
      error
        ? `<p class="empty-panel m-0 px-[22px] py-[18px] rounded-lg">History unavailable: ${esc(error)}</p>`
        : entries.length
          ? `<ol class="history list-none p-0 m-0 rounded-lg border overflow-hidden">
               ${entries.slice(0, HISTORY_ROWS).map((e) => historyRow(xid, e)).join("")}
             </ol>`
          : `<p class="empty-panel m-0 px-[22px] py-[18px] rounded-lg">
               No changes recorded yet. Edit the title or a field above — every save
               lands here: who made it, when, and what it replaced.
             </p>`
    }
  </section>`;
}

function historyRow(xid: string, e: HistoryEntry) {
  const verb = e.op === "insert" ? "created it" : "changed";
  const changes = e.fields.map((f) => /* html */ `<div class="history-field">
      <code>${esc(f.name)}</code>
      ${f.knownFrom
        ? `<del>${esc(formatValue(f.from))}</del><span class="history-arrow">→</span>`
        : e.op === "insert" ? "" : `<span class="history-unknown" title="This movie was imported before history was turned on for Movie">earlier value not recorded</span><span class="history-arrow">→</span>`}
      <ins>${esc(formatValue(f.to))}</ins>
    </div>`).join("");
  // Restore puts the fields this change touched back the way they were just
  // before it — itself a new change, so it shows up here as one more row.
  const restore = e.restorable
    ? /* html */ `<ty-button size="sm" flavor="neutral" appearance="outlined" title="Put ${esc(e.fields.map((f) => f.name).join(", "))} back the way ${e.fields.length === 1 ? "it was" : "they were"} before this change"
                 data-on:click="@post('/movies/${esc(xid)}/restore?at=${encodeURIComponent(e.ts)}')">
        ${renderIcon("undo", { slot: "start", size: "sm" })}
        Restore
      </ty-button>`
    : "";
  return /* html */ `<li class="history-row">
    <time class="history-ts tabular-nums" datetime="${esc(e.ts)}">${esc(formatTsSeconds(e.ts))}</time>
    <div class="min-w-0">
      <div class="history-who"><strong>${esc(e.actor)}</strong> ${verb}</div>
      ${changes}
    </div>
    <div>${restore}</div>
  </li>`;
}

function formatValue(v: unknown): string {
  if (v === undefined || v === null || v === "") return "empty";
  const s = typeof v === "string" ? `“${v}”` : typeof v === "object" ? JSON.stringify(v) : String(v);
  return s.length > 80 ? s.slice(0, 79) + "…" : s;
}

function formatTsSeconds(iso: string) {
  const m = String(iso).match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/);
  return m ? `${m[1]} ${m[2]}` : iso;
}

// Single actor card — linked to actor detail if xid is present.
function actorCard(a: CastActor) {
  const initials = initialsOf(a.name);
  const stripe = initialColor(initials);
  const bio = buildActorBio(a);
  const inner = /* html */ `<div class="pt-[18px] px-3 pb-3.5 text-center" title="${esc(bio.tooltip)}">
      <div class="cast-avatar" style="background:${stripe.bg};color:${stripe.fg};margin:0 auto 12px">
        ${
          a.avatar
            ? `<img src="${esc(a.avatar)}" alt="${esc(a.name ?? "")}">`
            : `<span class="cast-initials">${esc(initials)}</span>`
        }
      </div>
      <div class="truncate font-semibold text-[0.92rem] mb-[3px]">${esc(a.name ?? "Unknown")}</div>
      ${bio.subtitle ? `<div class="cast-meta truncate">${esc(bio.subtitle)}</div>` : ""}
    </div>`;
  return a.xid
    ? `<a class="cast-card block no-underline rounded-[10px] border" href="/actors/${esc(a.xid)}">${inner}</a>`
    : `<div class="cast-card rounded-[10px] border">${inner}</div>`;
}

function buildActorBio(a: CastActor) {
  const subtitleParts = [];
  const tipParts = [a.name ?? "Unknown"];
  if (a.birth_year) {
    const life = `${a.birth_year}${a.death_year ? `–${a.death_year}` : ""}`;
    subtitleParts.push(life);
    tipParts.push(`Lived ${life}`);
  }
  if (a.nationality) {
    subtitleParts.push(a.nationality);
    tipParts.push(`Nationality: ${a.nationality}`);
  }
  if (a.place_of_birth) tipParts.push(`Born in ${a.place_of_birth}`);
  if (a.gender) tipParts.push(`Gender: ${a.gender}`);
  if (a.popularity != null) tipParts.push(`Popularity: ${a.popularity}`);
  return {
    subtitle: subtitleParts.join(" · "),
    tooltip: tipParts.join(" · "),
  };
}

// Half-star picker: two rows of five stars, the filled one clipped to the
// value; ten invisible halves on top take the hover and the click. Only
// 0.5–5 in half steps can be picked, so the form cannot send anything else.
function starPicker() {
  const stars = (cls: string) =>
    `<span class="star-row ${cls}" aria-hidden="true">${Array.from({ length: 5 }, () => renderIcon("star", { size: "lg" })).join("")}</span>`;
  const halves = Array.from({ length: 10 }, (_, i) => {
    const v = (i + 1) / 2;
    return `<button type="button" class="star-hit" role="radio" aria-label="${v} star${v === 1 ? "" : "s"}"
      data-attr:aria-checked="$rateValue === ${v}"
      data-on:mouseenter="$_rateHover = ${v}" data-on:focus="$_rateHover = ${v}"
      data-on:click="$rateValue = ${v}; $_rateErr = ''"></button>`;
  }).join("");
  return /* html */ `<span class="star-picker" role="radiogroup" aria-label="Your rating"
      data-on:mouseleave="$_rateHover = 0" data-on:focusout="$_rateHover = 0">
    ${stars("star-row--empty")}
    <span class="star-fill" data-style:width="(($_rateHover || $rateValue) * 20) + '%'">${stars("star-row--full")}</span>
    <span class="star-hits">${halves}</span>
  </span>
  <span class="star-value tabular-nums" data-text="($_rateHover || $rateValue).toFixed(1)">4.0</span>`;
}

// One rating line with rater avatar + name + timestamp.
export function ratingRow(r: DetailRating) {
  // A user reference reads as its label (a string); older engines sent {xid, name}.
  const by = r.created_by as unknown as string | { name?: string } | null | undefined;
  const rater = (typeof by === "string" ? by : by?.name) || "anonymous";
  const value =
    typeof r.value === "number" ? r.value.toFixed(1) : (r.value ?? "?");
  const initials = initialsOf(rater);
  const stripe = initialColor(initials);
  return /* html */ `<li id="rating-${esc(r.xid)}" class="rating grid grid-cols-[76px_1fr_auto] gap-4 items-center px-[18px] py-[11px] max-[860px]:grid-cols-[auto_1fr]">
    <ty-tag size="sm" flavor="rating">
      ${renderIcon("star", { slot: "start", size: "xs" })}
      ${esc(value)}
    </ty-tag>
    <span class="rating-rater inline-flex items-center gap-2 text-[0.86rem]">
      <span class="rating-avatar" style="background:${stripe.bg};color:${stripe.fg}">${esc(initials)}</span>
      <span class="rating-rater-name font-medium">${esc(rater)}</span>
    </span>
    <time class="rating-ts tabular-nums whitespace-nowrap text-[0.78rem] max-[860px]:col-span-full max-[860px]:text-right" datetime="${esc(r.created_on ?? "")}">${esc(formatTs(r.created_on))}</time>
  </li>`;
}

// ──────────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────────

// Real TMDb poster when we have one; otherwise the same title-initial +
// flavor-color tile the actor/rating avatars use, so a missing poster still
// looks intentional rather than broken.
function moviePoster(m: { title?: string | null; poster?: string | null }, cls: string) {
  if (m.poster) return `<img class="${cls}" src="${esc(m.poster)}" alt="" loading="lazy">`;
  const initials = initialsOf(m.title);
  const stripe = initialColor(initials);
  return `<div class="${cls} movie-poster-fallback" style="background:${stripe.bg};color:${stripe.fg}">${esc(initials)}</div>`;
}

function initialsOf(name: string | null | undefined) {
  if (!name) return "?";
  const words = String(name).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  const first = words[0][0] ?? "?";
  const last = words.length > 1 ? (words[words.length - 1][0] ?? "") : "";
  return (first + last).toUpperCase();
}

// Avatar colours come straight from Tyrell's flavour palette — a vivid flavour
// fill + a near-white initial — so they re-theme with --ty-brand-hue like the
// rest of the page instead of being hardcoded hex.
const AVATAR_FLAVORS = ["primary", "secondary", "success", "warning", "danger"];
function initialColor(initials: string) {
  let h = 0;
  const s = String(initials || "?");
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  const f = AVATAR_FLAVORS[Math.abs(h) % AVATAR_FLAVORS.length];
  return {
    bg: `var(--ty-color-${f})`,
    fg: "oklch(0.99 0.012 var(--ty-brand-hue))",
  };
}

// Map genre name to a Tyrell flavor. ty-tag supports the six built-in
// flavors out of the box, no custom CSS needed.
// Genre tags stay subtle (neutral) — the icon carries the identity. The only
// highlight is the selected genre in the picker (primary), handled in the
// picker's click logic.
function genreFlavor(_name?: string) {
  return "neutral";
}

function byActorName(a: CastActor, b: CastActor) {
  return String(a.name ?? "").localeCompare(String(b.name ?? ""));
}
function byRatingTimeDesc(a: DetailRating, b: DetailRating) {
  return String(b.created_on ?? "").localeCompare(String(a.created_on ?? ""));
}
function formatTs(iso: string | null | undefined) {
  if (!iso) return "";
  const s = String(iso);
  const m = s.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  return m ? `${m[1]} ${m[2]}` : s;
}

// ──────────────────────────────────────────────────────────────────────────
// New-movie modal
// ──────────────────────────────────────────────────────────────────────────

export const ACTOR_PICKER_PAGE = 50;

// One selectable cast chip — pure client-side Datastar: clicking toggles the
// actor's xid in the `$actors` signal (instant, no network). `data-attr-selected`
// reflects membership reactively; CSS floats selected chips to the top of the
// picker (`.actor-tag[selected]{order:-1}`) so picked cast stays visible with
// their avatars — no separate token box, no per-click round-trip.
// (xids are nanoid-safe inside the single-quoted expression.)
export function actorChip(a: MovieActorList) {
  const initials = initialsOf(a.name);
  const stripe = initialColor(initials);
  const name = a.name ?? "?";
  const x = esc(a.xid);
  return /* html */ `<ty-tag class="actor-tag" pill size="md" value="${x}"
    data-attr:selected="$actors.includes('${x}')"
    data-on:click="$actors = $actors.includes('${x}') ? $actors.filter(v => v !== '${x}') : $actors.concat(['${x}'])">
    <span slot="start" class="tag-av" style="background:${stripe.bg};color:${stripe.fg}">${esc(initials)}</span>
    ${esc(name)}
  </ty-tag>`;
}

// Per-genre lucide icon (all verified present in Tyrell's icon set).
const GENRE_ICONS = {
  Action: "zap",
  Adventure: "compass",
  Animation: "sparkles",
  Children: "baby",
  Comedy: "laugh",
  Crime: "fingerprint",
  Documentary: "camera",
  Drama: "drama",
  Fantasy: "wand-sparkles",
  "Film-Noir": "moon",
  Horror: "ghost",
  IMAX: "maximize",
  Musical: "music",
  Mystery: "puzzle",
  Romance: "heart",
  "Sci-Fi": "rocket",
  Thriller: "skull",
  War: "swords",
  Western: "tent",
};
function genreIcon(name: string | null | undefined) {
  return (GENRE_ICONS as Record<string, string>)[name ?? ""] || "film";
}

// Display-only genre tag (movie list + detail) — coloured by its flavour, with
// its category icon in the start slot.
export function genreTag(g: Genre, size = "xs") {
  const name = g.name ?? "";
  return /* html */ `<ty-tag size="${esc(size)}" flavor="${genreFlavor(name)}">${renderIcon(genreIcon(name), { slot: "start", size: "xs" })}${esc(name)}</ty-tag>`;
}

// A selectable genre — Datastar toggles its xid in `$genres`; flavor + selected
// reflect membership reactively (primary when picked, neutral otherwise). Small
// fixed set, no token box needed — the chip itself is the selected state.
export function genreChip(g: Genre) {
  const name = g.name ?? "?";
  const x = esc(g.xid);
  return /* html */ `<ty-tag class="genre-tag" pill size="sm" value="${x}"
    data-attr:flavor="$genres.includes('${x}') ? 'primary' : 'neutral'"
    data-attr:selected="$genres.includes('${x}')"
    data-on:click="$genres = $genres.includes('${x}') ? $genres.filter(v => v !== '${x}') : $genres.concat(['${x}'])">
    ${renderIcon(genreIcon(name), { slot: "start", size: "xs" })}
    ${esc(name)}
  </ty-tag>`;
}

export function movieModal({ movie, actors = [], genres = [] }: {
  movie?: MovieDetail | null; actors?: MovieActorList[]; genres?: MovieGenreList[];
} = {}) {
  const editing = !!movie?.xid;
  const sorted = actors
    .slice()
    .sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")));
  const action = editing ? `/movies/${esc(movie!.xid)}` : "/movies";
  // Selection lives in Datastar signals (xid arrays). On submit, @post serializes
  // every signal as a JSON body; the server reads title/release_year/actors/genres.
  // Initial picked tokens are server-rendered (Datastar has no client-side loop).
  const signals = {
    title: movie?.title ?? "",
    release_year: movie?.release_year ?? null,
    actors: (movie?.actors ?? []).map((a) => a.xid),
    genres: (movie?.genres ?? []).map((g) => g.xid),
    // Infinite-scroll paging. nearend fires repeatedly while parked at the
    // bottom; the handler flips _pickerMore→false synchronously before @get so
    // duplicate fires are gated, and the server flips it back when the page lands.
    _err: { title: "", release_year: "", form: "" },
    _actorSearch: "",
    _pickerOffset: sorted.length,
    _pickerMore: sorted.length === ACTOR_PICKER_PAGE,
  };
  // Edit mode: render the current cast FIRST (deduped) so pre-selected actors
  // are present + `selected` + floated to the top, even if they're not on the
  // picker's first page. No token box, no round-trip.
  const initActors = movie?.actors ?? [];
  const initSet = new Set(initActors.map((a) => a.xid));
  const pickerChips = [
    ...initActors.map(actorChip),
    ...sorted.filter((a) => !initSet.has(a.xid)).map(actorChip),
  ].join("");
  return /* html */ `
<ty-modal id="new-movie-dialog" data-signals__ifmissing="{_modalOpen: false}"
          data-attr:open="$_modalOpen"
          data-on:close="$_modalOpen = false" data-on:cancel="$_modalOpen = false">
  <form class="movie-form ty-floating flex flex-col w-[min(640px,calc(100vw-32px))] max-h-[calc(100dvh-64px)] overflow-hidden rounded-[14px] border"
        data-signals="${esc(JSON.stringify(signals))}"
        data-indicator="saving"
        data-on:submit__prevent="@post('${action}')">
    <div class="dialog-header flex items-center justify-between px-6 pt-5 pb-4 border-b shrink-0">
      <h2 class="m-0 text-[1.1rem]">
        ${renderIcon("film", { size: "sm" })}
        ${editing ? "Edit movie" : "Add new movie"}
      </h2>
    </div>

    <div class="dialog-body px-6 py-5 overflow-y-auto flex-1 flex flex-col gap-5">
      <div class="flex gap-3.5 max-[560px]:flex-col max-[560px]:gap-4">
        <div class="flex flex-col gap-[7px] flex-[2] min-w-0">
          <label class="form-label text-[0.88rem] font-medium" for="nmd-title">Title <span class="form-required">*</span></label>
          <ty-input id="nmd-title" required maxlength="${TITLE_MAX}" value="${esc(movie?.title ?? "")}"
                    placeholder="e.g. The Shawshank Redemption" autocomplete="off"
                    data-attr:error="$_err.title || ''"
                    data-on:input="$_err.title = ''"
                    data-bind:title__event.input.change>
          </ty-input>
        </div>
        <div class="flex flex-col gap-[7px] flex-1 min-w-0">
          <label class="form-label text-[0.88rem] font-medium" for="nmd-year">Year</label>
          <ty-input id="nmd-year" inputmode="numeric" maxlength="4" value="${movie?.release_year ?? ""}"
                    placeholder="1994"
                    data-attr:error="$_err.release_year || ''"
                    data-on:input="$_err.release_year = ''"
                    data-bind:release_year__event.input.change>
          </ty-input>
        </div>
      </div>

      <div class="flex flex-col gap-[7px]">
        <label class="form-label text-[0.88rem] font-medium">
          Genres <span class="cast-count" data-text="$genres.length ? '(' + $genres.length + ')' : ''"></span>
          <span class="form-field-hint font-normal">— click to toggle</span>
        </label>
        <div id="genre-list" class="flex flex-wrap gap-1.5">
          ${genres.map(genreChip).join("")}
        </div>
      </div>

      <div class="flex flex-col gap-[7px]">
        <label class="form-label text-[0.88rem] font-medium">
          Cast <span class="cast-count" data-text="$actors.length ? '(' + $actors.length + ')' : ''"></span>
          <span class="form-field-hint font-normal">— search & click to add</span>
        </label>
        <ty-input id="actor-search" class="block my-2" placeholder="Search actors by name…" autocomplete="off" debounce="300"
                  data-on:input="$_actorSearch = (evt.detail.value || ''); @get('/actors-picker?offset=0&q=' + $_actorSearch)">
          ${renderIcon("search", { slot: "start", size: "sm" })}
        </ty-input>
        <ty-scroll-container class="picker-scroll block rounded-lg border" max-height="240px" shadow custom-scrollbar
                             data-on:nearend="$_pickerMore && (($_pickerMore = false), @get('/actors-picker?offset=' + $_pickerOffset + '&q=' + $_actorSearch))">
          <div id="picker-list" class="flex flex-wrap gap-2 p-1.5">
            ${pickerChips}
          </div>
        </ty-scroll-container>
      </div>
    </div>

    <div class="dialog-footer flex items-center justify-end gap-2.5 px-6 py-4 border-t shrink-0">
      <span class="form-error mr-auto" data-show="$_err.form" data-text="$_err.form" style="display:none"></span>
      <ty-button type="button" flavor="neutral" size="sm"
                 data-on:click="$_modalOpen = false">
        Cancel
      </ty-button>
      <ty-button type="submit" flavor="primary" size="sm" data-attr:loading="$saving">
        ${renderIcon(editing ? "send" : "plus", { slot: "start", size: "sm" })}
        ${editing ? "Save changes" : "Create movie"}
      </ty-button>
    </div>
  </form>
</ty-modal>`;
}

// ──────────────────────────────────────────────────────────────────────────
// Dashboard
// ──────────────────────────────────────────────────────────────────────────

export function dashboardPage({ user }: { user: any }) {
  return layout({
    title: "Dashboard",
    user,
    stream: "/stream/dashboard",
    content: /* html */ `
      <section class="dashboard">
        <h1 class="m-0 mb-1.5 text-[1.5rem] font-bold tracking-[-0.02em]">
          ${renderIcon("chart-column", { size: "md" })}
          Live counters
        </h1>
        <p class="hint mb-6">
          All four tiles run as one <code>Dashboard.watchStats()</code> — a single SQL
          template declaring <code>@watch movie, user_rating, movie_actor</code>, one
          watch, one BFF→Synthigy SSE. The engine knows which writes touch which
          query; you declared it once.
        </p>

        <div class="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-3.5 max-[560px]:grid-cols-2 max-[560px]:gap-2.5" data-tour="dashboard">
          ${counterTile({ id: "counter-movies-val", label: "Movies", icon: "film" })}
          ${counterTile({ id: "counter-ratings-val", label: "Ratings", icon: "star" })}
          ${counterTile({ id: "counter-avg-val", label: "Avg rating", icon: "trending-up" })}
          ${counterTile({ id: "counter-actors-val", label: "Actors", icon: "users" })}
        </div>

        ${yearCharts([])}

      </section>
    `,
  });
}

// ── Movies by release year ─────────────────────────────────────────────────
// Plain server-rendered SVG, re-patched whole on every result/changed from
// Dashboard.watchByYear() — no chart library, no client JS. Bars for each
// year, then the running total as an area so growth spurts read as slope.

type YearRow = { year: number; movies: number; cumulative: number }

const CW = 800, CH = 200, PAD_L = 44, PAD_R = 12, PAD_T = 12, PAD_B = 26

export function yearCharts(rows: YearRow[]) {
  const body = rows.length
    ? `${chartCard("Movies per year", "Releases in each year — where the catalog is dense.", barChart(rows))}
       ${chartCard("Catalog growth", "Running total by release year — steeper slope, faster growth.", growthChart(rows))}`
    : `<p class="hint">Loading…</p>`
  return /* html */ `<div id="year-charts" class="grid grid-cols-1 gap-3.5 mt-6">${body}</div>`
}

function chartCard(title: string, hint: string, svg: string) {
  return /* html */ `<div class="counter p-[18px] max-[560px]:p-3 rounded-lg border">
    <h2 class="text-[1rem] font-semibold mb-0.5">${esc(title)}</h2>
    <p class="hint m-0 mb-3 text-[0.85rem]">${esc(hint)}</p>
    ${svg}
  </div>`
}

function niceMax(v: number) {
  if (v <= 0) return 1
  const p = 10 ** Math.floor(Math.log10(v))
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p
  return 10 * p
}

function axes(rows: YearRow[], yMax: number, x: (yr: number) => number, y: (v: number) => number) {
  const first = rows[0].year, last = rows[rows.length - 1].year
  const grid = [0, 0.5, 1].map(f => {
    const v = yMax * f, yy = y(v).toFixed(1)
    return `<line class="chart-grid" x1="${PAD_L}" x2="${CW - PAD_R}" y1="${yy}" y2="${yy}"/>
      <text class="chart-tick" x="${PAD_L - 6}" y="${yy}" text-anchor="end" dominant-baseline="middle">${Math.round(v).toLocaleString("en-US")}</text>`
  }).join("")
  const step = last - first > 60 ? 20 : 10
  const ticks: string[] = []
  for (let yr = Math.ceil(first / step) * step; yr <= last; yr += step)
    ticks.push(`<text class="chart-tick" x="${x(yr).toFixed(1)}" y="${CH - 8}" text-anchor="middle">${yr}</text>`)
  return grid + ticks.join("")
}

function svgWrap(label: string, inner: string) {
  return `<svg class="year-chart" viewBox="0 0 ${CW} ${CH}" role="img" aria-label="${esc(label)}">${inner}</svg>`
}

function barChart(rows: YearRow[]) {
  const first = rows[0].year, last = rows[rows.length - 1].year
  const span = Math.max(1, last - first + 1)
  const slot = (CW - PAD_L - PAD_R) / span
  const yMax = niceMax(Math.max(...rows.map(r => r.movies)))
  const x = (yr: number) => PAD_L + (yr - first + 0.5) * slot
  const y = (v: number) => CH - PAD_B - (v / yMax) * (CH - PAD_T - PAD_B)
  const w = Math.max(1, slot - (slot > 4 ? 1 : 0))
  const bars = rows.map(r => {
    const top = y(r.movies)
    return `<rect class="chart-bar" x="${(x(r.year) - w / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${w.toFixed(1)}" height="${(CH - PAD_B - top).toFixed(1)}" rx="1"><title>${r.year}: ${r.movies} movie${r.movies === 1 ? "" : "s"}</title></rect>`
  }).join("")
  return svgWrap("Movies per release year", axes(rows, yMax, x, y) + bars)
}

function growthChart(rows: YearRow[]) {
  const first = rows[0].year, last = rows[rows.length - 1].year
  const span = Math.max(1, last - first)
  const yMax = niceMax(rows[rows.length - 1].cumulative)
  const x = (yr: number) => PAD_L + ((yr - first) / span) * (CW - PAD_L - PAD_R)
  const y = (v: number) => CH - PAD_B - (v / yMax) * (CH - PAD_T - PAD_B)
  const pts = rows.map(r => `${x(r.year).toFixed(1)},${y(r.cumulative).toFixed(1)}`)
  const base = (CH - PAD_B).toFixed(1)
  const area = `<path class="chart-area" d="M${x(first).toFixed(1)},${base} L${pts.join(" L")} L${x(last).toFixed(1)},${base} Z"/>`
  const line = `<polyline class="chart-line" points="${pts.join(" ")}"/>`
  // invisible per-year hit targets carry the hover title
  const hits = rows.map(r => `<circle class="chart-hit" cx="${x(r.year).toFixed(1)}" cy="${y(r.cumulative).toFixed(1)}" r="5"><title>${r.year}: ${r.cumulative.toLocaleString("en-US")} total (+${r.movies})</title></circle>`).join("")
  return svgWrap("Cumulative movies by release year", axes(rows, yMax, x, y) + area + line + hits)
}

function counterTile({ id, label, icon }: { id: string; label: string; icon: string }) {
  return /* html */ `<div class="counter p-[22px] max-[560px]:p-3 rounded-lg border text-center">
    <div class="counter-icon mb-2.5 max-[560px]:mb-1.5">
      ${renderIcon(icon, { size: "md" })}
    </div>
    <span class="label block mb-1.5">${esc(label)}</span>
    <span class="value block" id="${esc(id)}">…</span>
  </div>`;
}
