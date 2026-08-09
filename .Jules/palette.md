## 2026-07-26 - Added missing ARIA label to image viewer buttons
**Learning:** Image preview buttons (cursor-zoom-in) in message bubbles wrapped images that had `alt` text, but the buttons themselves lacked accessible names, making their function (zooming/viewing full screen) unclear to screen readers.
**Action:** Add descriptive `aria-label` attributes to all interactive elements that only contain images/icons, even if the images have `alt` text.

## 2026-07-28 - Reactive DOM Bindings in Svelte 5
**Learning:** In Svelte 5, variables bound to DOM elements via `bind:this` must be explicitly declared as reactive using the `$state` rune (e.g., `let el = $state<HTMLElement | null>(null)`) if they are read inside `$effect` blocks. Otherwise, Svelte will not correctly trigger updates when the DOM element is attached, leading to silent failures in event listeners and broken interactions.
**Action:** Always use `$state` for `bind:this` references in Svelte 5 when the component logic relies on tracking the element's lifecycle or properties reactively.
## 2024-05-18 - Semantic Roles & Focus States in Dynamically Rendered Context Menus
**Learning:** Dynamically portaled, absolute-positioned context menus often lack essential ARIA roles (e.g., `role="menu"` on the container and `role="menuitem"` on the buttons). Furthermore, keyboard users lose track of focus without explicitly defined `focus-visible` styling (typically mirroring hover states) and removing the default outline using `focus-visible:outline-none` can provide a much cleaner UX for those using keyboard navigation compared to standard browser outlines.
**Action:** When creating or editing context menus, dropdowns, or popovers, ensure the container has `role="menu"` and items have `role="menuitem"`. Always add explicit `focus-visible` classes matching the `hover` states to guarantee visibility and polish for keyboard users.
## 2024-08-03 - Missing Input Labels and Error Associations in Modals
**Learning:** Some custom modal forms lacked semantic `<label>` to `<input>` associations (e.g. using `<p>` tags for labels), and validation errors were not linked to the input via `aria-describedby` or `aria-invalid`. This is a common pattern in custom components outside the UI library.
**Action:** When auditing forms (especially standalone inputs in modals outside of standard UI components), verify that `<label for="id">` is used and that error messages are properly tied to the input using `aria-invalid` and `aria-describedby`.
## 2024-08-06 - Semantic Labels for Standalone Settings Inputs
**Learning:** Custom layout elements (like `div`) used as labels next to inputs without an `id` or a `for` attribute prevent users from focusing the input by clicking the text.
**Action:** Replace presentation-only labels (`div`, `span`) with semantic `<label for="...">` elements and assign matching `id` attributes to their corresponding `<input>` tags, enabling click-to-focus behavior and ensuring screen reader compatibility.
