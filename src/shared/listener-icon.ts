/**
 * The listener: a learner in headphones, which is what 旁听 means. The YouTube entry button and
 * the AI's avatar both use it; the toolbar icon is the same drawing (assets/icon.svg).
 * Lines take currentColor, the hair --gold, so it sits on a light or a dark page alike. The drawing
 * spans y 2.3-18.7, so it is moved down 1.5 to sit in the middle; the mouth is thin so it stays a
 * smile at small sizes instead of merging with the eyes.
 */
export const LISTENER_ICON = `<svg class="listener-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><g transform="translate(0 1.5)" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
<path d="M7 11c0-3.5 2.2-5.5 5-5.5s5 2 5 5.5c-1.5-1.6-3.3-2.3-5-2.3S8.5 9.4 7 11Z" fill="var(--gold, #f4ca64)" stroke="none"/>
<circle cx="12" cy="12.5" r="5.3"/>
<g class="reader-eyes" fill="currentColor" stroke="none"><circle cx="10.1" cy="12.6" r=".9"/><circle cx="13.9" cy="12.6" r=".9"/></g>
<path d="M10.6 15.1q1.4 .9 2.8 0" stroke-width="1.2"/>
<path d="M4.2 13V11a7.8 7.8 0 0 1 15.6 0v2"/>
<rect x="3" y="12" width="2.6" height="4.6" rx="1.2" fill="currentColor"/><rect x="18.4" y="12" width="2.6" height="4.6" rx="1.2" fill="currentColor"/>
</g></svg>`;
