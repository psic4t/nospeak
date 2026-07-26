## 2026-07-26 - Added missing ARIA label to image viewer buttons
**Learning:** Image preview buttons (cursor-zoom-in) in message bubbles wrapped images that had `alt` text, but the buttons themselves lacked accessible names, making their function (zooming/viewing full screen) unclear to screen readers.
**Action:** Add descriptive `aria-label` attributes to all interactive elements that only contain images/icons, even if the images have `alt` text.
