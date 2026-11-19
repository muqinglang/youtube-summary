/**
 * A reader sitting cross-legged with a book, one finger up, a lightbulb beside them: the AI's
 * face beside answers and on empty pages. Lines in the text colour, hair in the accent.
 */
const READER = `<g class="reader" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
  <path class="reader-hair" d="M31 22c-1-8 4-12 10-12 6 0 10 4 9 10-3-3-7-3-10-2-3 1-6 3-9 4Z" fill="var(--accent)" stroke="none"/>
  <circle cx="40" cy="23" r="9"/>
  <g class="reader-eyes" fill="currentColor" stroke="none">
    <circle cx="36.5" cy="23.5" r="1.2"/>
    <circle cx="43.5" cy="23.5" r="1.2"/>
  </g>
  <path d="M37 27.5q3 2 6 0"/>
  <path d="M33 36q-4 6-4 15m18-15q4 6 4 15"/>
  <path d="M33 36q7-3 14 0"/>
  <path d="M47 38l7-5 2-9"/>
  <path d="M56 24v-6"/>
  <path class="reader-book" d="M28 45l12 3 12-3v-9l-12 3-12-3Z"/>
  <path d="M40 39v9"/>
  <path d="M20 59q2-7 12-7h16q10 0 12 7"/>
  <path d="M20 59q20 7 40 0"/>
  <path d="M30 55q10 5 20 0"/>
  <g class="reader-bulb">
    <path d="M14 38a6 6 0 1 1 6 0v3h-6Z"/>
    <path d="M15 44h4"/>
    <path d="M17 22v-3m-9 6-2-2m18 2 2-2"/>
  </g>
</g>`;

/** Small sizes show only the head: a whole figure at 28px is a smudge. */
export const MASCOT_AVATAR = `<svg class="mascot-icon" viewBox="4 8 60 60" focusable="false">${READER}</svg>`;
export const MASCOT_HEAD = `<svg class="mascot-icon mascot-head" viewBox="28 7 24 26" focusable="false">${READER}</svg>`;

/** The reader with the bulb glowing on and off above three dots: a long job's waiting card. */
export const MASCOT_LOADING = `<svg class="mascot-loading" viewBox="4 8 60 74" focusable="false">${READER}
  <g class="mascot-dots" fill="currentColor"><circle cx="24" cy="76" r="2.4"/><circle cx="34" cy="76" r="2.4"/><circle cx="44" cy="76" r="2.4"/></g>
</svg>`;
