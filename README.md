# Echo Focus Sender (`obsidian-focus-sender`)

Zero-build, mobile-ready (`isDesktopOnly: false`) Obsidian plugin that streams your active note, heading, cursor line, and optional selection preview to `echo-api-d` (`POST /v1/context/obsidian/focus`), feeding Echo's `[obsidian-sense]` hook in real time across Mac and iPadOS.

## Features

- **Passive focus tracking:** Hooks `file-open` and `active-leaf-change` (1.5s debounce) using Obsidian's CORS-free `requestUrl()`.
- **Toolbar / Command Palette actions:**
  - `Send active note to Echo`
  - `Send selection to Echo` (bind both to iPad mobile toolbar via **Commander**)
- **Settings tab:** `endpointUrl`, `bearerToken`, `deviceLabel`, `passiveEnabled`, plus a **Test /v1/health** button.

## 3-Step BRAT Install (iPadOS & Desktop)

1. Push the contents of `ops/obsidian-focus-sender/` (`manifest.json`, `versions.json`, `main.js`) to an unlisted/private GitHub repo (e.g. `globo-gobo-99/obsidian-focus-sender`) with a release tag matching `0.1.0` (attaching `manifest.json` and `main.js`, or installing straight from the repo root via BRAT).
2. In Obsidian (iPad or Mac) → **Settings → Community Plugins → BRAT → Add Beta Plugin**, paste the repo URL, and enable **Echo Focus Sender**.
3. Open **Settings → Echo Focus Sender**, set **Endpoint URL** to your `echo-api-d` HTTPS URL (and optional scoped Bearer token), tap **Test /v1/health**, and optionally map `Send active note to Echo` / `Send selection to Echo` onto your iPad toolbar with **Commander**.
