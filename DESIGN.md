# Deebug design language

Taken from the live CSS and pages of deebuginstitute.com (login, about, courses) on 2026-12-28,
with notes on how Lesson Recorder applies it.

## Character

Editorial headings on a plain, functional interface. Light-weight serif titles, a clean sans for
everything else, warm greys, one deep blue for actions. Flat at rest: 1px borders separate things,
and shadows appear mainly on hover or on floating layers.

## Color

| Role | Site token | Light | Dark |
|---|---|---|---|
| Page behind cards | `--surface` | `#f5f5f4` | `#141414` |
| Cards, nav, inputs | `--white` | `#ffffff` | `#0a0a0a` |
| Headings, strong text | `--black` | `#000000` | `#f5f5f4` |
| Body text | `--text-body` | `#444441` | `#c8c7c4` |
| Secondary text | `--text-meta` | `#888780` | `#8e8d87` |
| Borders | `--border` | `#e8e7e4` | `#2a2a2a` |
| Links, focus | `--blue` | `#084f85` | `#5ea3ff` |
| Primary button fill | `--blue-solid` | `#084f85` | `#2563eb` |
| Primary button hover | | `#3a7bb8` | `#3b82f6` |
| Blue tint | `--blue-light` | `#e8f0f8` | `#14263d` |
| Accent | `--yellow` | `#fcc02c` | `#fcc02c` |
| Accent tint / its text | `--yellow-light` / `--yellow-dark` | `#fff3b6` / `#865f00` | `#2a2210` / `#fcd34d` |
| Success / tint | `--success` / `--success-light` | `#1a7a4a` / `#dcf5e9` | `#4ade80` / `#4ade801f` |
| Danger / tint | `--danger` / `--danger-light` | `#b91c1c` / `#fee2e2` | `#f87171` / `#f871711f` |

Yellow is rare: badges and warnings, never buttons. Solid black is used for hero bands, the footer
and the selected filter button.

## Type

- **Fraunces** (serif), weight 300: h1 and h2. One word may be italic or blue for emphasis.
- **DM Sans**: all other text and controls.
- **DM Mono**: loaded for numbers and code.

| Style | Font | Size | Weight | Line height | Tracking |
|---|---|---|---|---|---|
| Display | Fraunces | `clamp(40px, 6vw, 80px)` | 300 | 1 | -0.03em |
| h1 | Fraunces | `clamp(32px, 4vw, 52px)` | 300 | 1.1 | -0.02em |
| h2 | Fraunces | `clamp(24px, 3vw, 40px)` | 300 | 1.15 | -0.015em |
| h3 | DM Sans | `clamp(18px, 2vw, 24px)` | 600 | 1.25 | -0.01em |
| h4 | DM Sans | 16px | 600 | 1.4 | |
| Body | DM Sans | 16px | 400 | 1.6 to 1.7 | |
| Button | DM Sans | 14px (13 small, 16 large) | 600 | | 0.02em |
| Form label | DM Sans | 13px | 600 | | |
| Eyebrow label | DM Sans | 11px uppercase | 600 | | 0.1em |

The signature heading pattern is a small grey uppercase eyebrow, a light serif title, then one line
of grey text.

## Space, shape, depth, motion

- Spacing: 4, 8, 12, 16, 20, 24, 32, 40, 48, 64, 80, 96px. Container 1200px with 24px sides
  (16px on phones). Nav height 68px. Grid gaps 24px.
- Radius: 6px buttons and inputs, 12px cards, 20px dialogs, full for badges and progress bars.
- Shadows: small `0 1px 3px #00000014, 0 1px 2px #0000000f`; large (card hover, dialogs)
  `0 10px 30px #0000001f, 0 4px 10px #0000000f`; primary button hover `0 4px 20px #084f8540`.
- Main easing `cubic-bezier(.16, 1, .3, 1)`; .25s buttons, .35s cards, .38s dialogs.
- Hover lifts buttons 1px and cards 3px. Press scales buttons to .97.
- `prefers-reduced-motion` turns movement off.

## Components

- **Button**: 12px 24px padding (small 8px 16px, large 16px 32px), 6px radius.
  Primary is blue with white text. Outline is a 1.5px border that turns black on hover.
- **Input**: 12px 16px padding, 15px text, 1.5px border, 6px radius. On focus, blue border and a
  3px blue-tint ring.
- **Card**: white, 1px border, 12px radius.
- **Badge**: pill, 4px 10px, 11px uppercase 600, tinted background with matching dark text.
- **Alert**: tinted background, 4px solid left border, 6px radius, 14px text.
- **Progress**: 6px pill track in the border color, blue fill.
- **Dialog**: 20px radius, large shadow, backdrop `#0006` with 4px blur, rises 14px as it opens.
- **Selected filter**: solid black with white text; the others stay outlined.

## In Lesson Recorder

The tokens are in `:root` in `src/style.css`. The names clash: the site's `--surface` is the page
and `--white` is the card, while in this app `--bg` is the page and `--surface` is the card.

- **Red means recording.** Only the stop button (`.primary.record`) and the live status are red. Other
  main buttons (`.primary`), including the one that starts a recording, are blue.
- **Theme** follows the computer until the header button is used (`src/theme.ts`).
- **Titles** use Fraunces 300. Fieldset legends are eyebrow labels.
- **Cards** hold the setup panel, the recordings list and the settings tools.
- **Running times** use DM Mono, because DM Sans digits vary in width and would jitter.
- **Timeline scenes**: blue for both, yellow for camera, warm grey for screen.

Deliberate differences from the site:

- **Grey text** is darker. The site's `#888780` has about 3.6:1 contrast on white; WCAG AA needs 4.5:1.
- **Primary hover** gets darker, not lighter, so its white text stays readable.
- **Fonts** are bundled in `public/fonts` (SIL Open Font License), as this app fetches nothing from
  elsewhere.
- **Spacing** is tighter: 8 to 48px between things, not the site's 48 to 96px sections.
