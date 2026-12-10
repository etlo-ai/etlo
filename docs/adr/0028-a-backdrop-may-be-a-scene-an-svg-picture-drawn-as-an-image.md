# ADR 0028: Scene backdrops render as SVG-in-image, never inline DOM

Animated SVG scenes render **only** as `data:` URLs in `background-image`, because Chromium draws SVG images in secure animated mode (no scripts, no event handlers, no external loads).

- **Not embedded in theme CSS:** larger scenes exceed theme CSS's size cap and toggling theme CSS off would disable the backdrop.
- **Not inline SVG or sandboxed iframe:** inline SVG can fire event handlers; iframes add a full document per window for isolation image mode gives natively.
- **Testing gotcha:** Inside an SVG-as-image, `prefers-reduced-motion` follows the OS setting (`--force-prefers-reduced-motion` in Chromium), **not** DevTools media emulation — DevTools emulation produces false negatives. Overlaid panels avoid live `backdrop-filter` blur so animated scenes are not re-blurred every frame.
