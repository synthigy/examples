// What a movie form and a rating may hold. The browser only guides: every
// write goes through these first, so a hand-made request is held to the same
// rules as the form.

export const TITLE_MAX = 200
export const YEAR_MIN = 1888 // the oldest surviving film
export const yearMax = () => new Date().getFullYear() + 5

export const RATING_MIN = 0.5
export const RATING_MAX = 5
export const RATING_STEP = 0.5

export type MovieErrors = { title?: string; release_year?: string }

export function checkMovie(body: Record<string, unknown>): {
  title: string
  release_year: number | null
  errors: MovieErrors
} {
  const errors: MovieErrors = {}
  const title = String(body.title ?? "").trim()
  if (!title) errors.title = "Title is required."
  else if (title.length > TITLE_MAX) errors.title = `At most ${TITLE_MAX} characters.`

  const rawYear = String(body.release_year ?? "").trim()
  let release_year: number | null = null
  if (rawYear) {
    const n = Number(rawYear)
    if (!/^\d{4}$/.test(rawYear) || n < YEAR_MIN || n > yearMax())
      errors.release_year = `A year from ${YEAR_MIN} to ${yearMax()}.`
    else release_year = n
  }
  return { title, release_year, errors }
}

/** A rating 0.5–5 in half steps, or null. */
export function checkRating(raw: unknown): number | null {
  const n = Number(raw)
  if (!Number.isFinite(n) || n < RATING_MIN || n > RATING_MAX) return null
  return Number.isInteger(n / RATING_STEP) ? n : null
}
