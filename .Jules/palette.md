## 2026-07-26 - Added missing ARIA label to image viewer buttons
**Learning:** Image preview buttons (cursor-zoom-in) in message bubbles wrapped images that had `alt` text, but the buttons themselves lacked accessible names, making their function (zooming/viewing full screen) unclear to screen readers.
**Action:** Add descriptive `aria-label` attributes to all interactive elements that only contain images/icons, even if the images have `alt` text.

## 2026-07-28 - Reactive DOM Bindings in Svelte 5
**Learning:** In Svelte 5, variables bound to DOM elements via `bind:this` must be explicitly declared as reactive using the `$state` rune (e.g., `let el = $state<HTMLElement | null>(null)`) if they are read inside `$effect` blocks. Otherwise, Svelte will not correctly trigger updates when the DOM element is attached, leading to silent failures in event listeners and broken interactions.
**Action:** Always use `$state` for `bind:this` references in Svelte 5 when the component logic relies on tracking the element's lifecycle or properties reactively.
