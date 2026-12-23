# Recall — Visual Architecture & Cover Image Prompts (Nano Banana)

This document defines a cohesive set of 4 visual assets for **Recall (`v0.6.0`)** in a **Linear / Vercel dark developer-tool aesthetic**. Each section works both as a human-readable layout blueprint and as a copy-paste prompt for **Gemini Nano Banana**.

---

## Shared Visual Design System (Linear / Vercel Style)

Use this consistent design language across all 4 images so they feel like one unified brand:

- **Background:** Deep obsidian / carbon canvas (`#09090B` to `#0B0F17`) with an ultra-subtle 1px architectural dot or hairline grid (`#18181B`, ~15% opacity) and a soft radial top-center ambient glow.
- **Surfaces & Cards:** Elevated dark glass/matte cards (`#111318`) with crisp `1px` subtle borders (`#27272A`) and faint top-edge specular highlights.
- **Accent Palette:**
  - Primary Signal / Active Flow: Crisp Emerald (`#10B981`) & Ice Cyan (`#38BDF8`)
  - Secondary / Metadata / Neutral: Cool Zinc (`#A1A1AA`, `#52525B`)
  - Problem / Bloat Contrast (Before state only): Muted Coral Red (`#F87171`)
- **Typography:** Clean geometric neo-grotesk sans-serif (Inter / Geist feel) for titles; monospace (Geist Mono / JetBrains Mono feel) for filenames and commands (`PASSPORT.md`, `recall.db`, `SessionStart`).
- **Iconography:** Crisp `1.5px` stroke monochrome geometric icons (Lucide / Geist icon style).
- **Strict Rules for All Prompts:**
  - Keep every text label short (`2–4 words`) and explicitly quoted.
  - Generous negative space (~35–45% breathing room).
  - **Negative constraints:** No 3D neon brains, no sci-fi holograms, no photorealistic people, no cluttered paragraphs of tiny text, no watermarks, no stock-photo gradients.

---

## 1. Cover / Hero Banner (GitHub Social Preview & README Top)

- **Placement:** `README.md` hero banner & GitHub repository social preview (`1280×640` / `16:9`)
- **Goal:** Communicate *"Zero-maintenance, local-first persistent memory for AI coding agents"* in under 2 seconds.
- **Allowed Verbatim Labels:**
  - `Recall`
  - `Local-First Memory for AI Coding Agents`
  - `.recall/`
  - `PASSPORT.md`
  - `SQLite FTS5`
  - `Zero Cloud`

### Human Layout Blueprint

```text
+------------------------------------------------------------------------+
|                                                                        |
|   [ Recall ]                               [  .recall/  Local Vault ]  |
|   Local-First Memory for                     ├── PASSPORT.md           |
|   AI Coding Agents                           ├── SQLite FTS5           |
|                                              └── Semantic Task State   |
|   [ Zero Cloud ]  (subtle pill)                  /       |       \     |
|                                            Antigravity  Claude  Cursor |
|                                                                        |
+------------------------------------------------------------------------+
```

### Nano Banana Prompt

```text
Minimalist dark developer-tool hero cover image (16:9) designed in a Linear and
Vercel aesthetic on a deep obsidian background (#09090B) with a faint architectural
dot grid and a soft emerald-cyan top ambient glow.

Left side (generous whitespace, clean left-aligned typography):
- Large crisp white geometric sans-serif title: "Recall"
- Clean zinc-gray subtitle underneath: "Local-First Memory for AI Coding Agents"
- A small dark pill badge below with a 1px border and tiny shield icon reading: "Zero Cloud"

Right side (sleek modular UI illustration):
- A centered elevated matte-dark card (#111318) with a 1px border (#27272A) and subtle
  top-edge light highlight, labeled in crisp monospace: ".recall/"
- Inside it, two clean nested rows with 1.5px geometric line icons: "PASSPORT.md" and
  "SQLite FTS5"
- Smooth, thin glowing emerald (#10B981) and ice-cyan (#38BDF8) vector connector lines
  radiating subtly outward to three minimal dark agent nodes below (clean abstract
  terminal/spark/code-cursor icons without cluttered brand logos).

Style: Linear / Vercel product launch artwork, flat 2D vector precision, ultra-crisp
1px borders, subtle glass depth, high contrast, modern Geist/Inter typography.
No 3D glowing brains, no sci-fi clutter, no paragraphs of tiny text, no watermarks.
```

---

## 2. Before vs. After Context Optimization

- **Placement:** `README.md` (Context Optimization / Why Recall section)
- **Aspect Ratio:** `16:9`
- **Goal:** Visually explain Recall's core research-backed value proposition — separating compact semantic state from on-demand evidence (`-35%` input tokens, `115` always-on tokens).
- **Allowed Verbatim Labels:**
  - `Before: Full History Replay`
  - `After: Recall Semantic Handoff`
  - `PASSPORT.md`
  - `Active Task State`
  - `On-Demand Evidence`
  - `115 Always-On Tokens`

### Human Layout Blueprint

```text
+----------------------------------+     +----------------------------------+
|  Before: Full History Replay     |     |  After: Recall Semantic Handoff  |
|                                  |     |                                  |
|  [ Repeated Prompt Rules ]       |     |  [1] PASSPORT.md (Static Prefix) |
|  [ Raw Tool Output Dump  ]       | ==> |  [2] Active Task State (Compact) |
|  [ Stale Chat History    ]       |     |  [3] On-Demand Evidence  <--pull |
|  [ Context Window 95% !  ]       |     |                                  |
|                                  |     |  (pill) 115 Always-On Tokens     |
+----------------------------------+     +----------------------------------+
```

### Nano Banana Prompt

```text
Clean technical split-screen comparison infographic (16:9) in a Linear and Vercel
dark developer-tool style on a deep obsidian canvas (#09090B) with a subtle hairline grid.

Left panel with a muted coral-red header (#F87171) reading "Before: Full History Replay":
- A dense, overflowing vertical stack of overlapping dark cards (#111318) with coral
  accent bars depicting messy repeated chat bubbles, heavy raw terminal log blocks, and
  duplicate prompt sheets pushing against an almost-full red context meter bar.

Center divider:
- A sleek, minimal horizontal arrow pointing from left to right with a subtle emerald glow.

Right panel with a crisp emerald header (#10B981) reading "After: Recall Semantic Handoff":
- Three clean, generously spaced modular dark cards (#111318, 1px #27272A border)
  stacked vertically with crisp 1.5px line icons:
  1. "PASSPORT.md" (small blueprint/lock icon, emerald accent dot)
  2. "Active Task State" (small checklist icon, cyan accent dot)
  3. "On-Demand Evidence" (connected by a clean dashed cyan pull-arrow and magnifying
     glass icon, showing it is fetched only when queried)
- At the bottom of the right panel, a sleek dark pill badge with emerald border reading:
  "115 Always-On Tokens"

Style: Linear / Vercel documentation graphic, flat 2D geometric precision, clean
sans-serif and monospace typography, crisp 1px borders, ample negative space.
No 3D renders, no glowing brains, no extra unreadable body text, no watermarks.
```

---

## 3. Automatic Lifecycle Loop (`SessionStart` → Work → `Stop`)

- **Placement:** `docs/ARCHITECTURE.md` & `README.md` (How It Works)
- **Aspect Ratio:** `16:9`
- **Goal:** Show that Recall is **automatic via native hooks** — zero manual CLI ceremony required during normal coding sessions.
- **Allowed Verbatim Labels:**
  - `SessionStart`
  - `Inject Blueprint + Task`
  - `Agent Work`
  - `where / context / evidence`
  - `Stop`
  - `Incremental Sync`
  - `0 Writes on Idle Q&A`

### Human Layout Blueprint

```text
+--------------------+      +----------------------+      +---------------------+
|  1. SessionStart   | ---> |    2. Agent Work     | ---> |       3. Stop       |
|  Inject Blueprint  |      | where / context /    |      |  Incremental Sync   |
|  + Task            |      | evidence (on-demand) |      |  0 Writes on Idle   |
+--------------------+      +----------------------+      +---------------------+
          ^                                                          |
          |__________________ Local .recall/ Cache __________________|
```

### Nano Banana Prompt

```text
Horizontal 3-stage system workflow diagram (16:9) in a Linear and Vercel dark
developer-tool style on a deep obsidian background (#09090B) with a subtle dot grid.

Three evenly spaced elevated dark cards (#111318) with crisp 1px borders (#27272A)
connected left-to-right by thin glowing cyan-to-emerald directional arrows, plus a
clean return arrow looping neatly underneath from Stage 3 back to Stage 1:

Card 1 (emerald top highlight, play/bolt icon):
- Monospace title: "SessionStart"
- Clean subtitle: "Inject Blueprint + Task"

Card 2 (ice-cyan top highlight, terminal/search icon):
- Monospace title: "Agent Work"
- Clean monospace subtitle: "where / context / evidence"

Card 3 (emerald top highlight, sync/check icon):
- Monospace title: "Stop"
- Clean subtitle: "Incremental Sync"
- Small subtle pill badge at the bottom of Card 3: "0 Writes on Idle Q&A"

Style: Linear / Vercel engineering architecture diagram, flat 2D vector lines,
ultra-clean alignment, Geist/Inter + JetBrains Mono typography feel, subtle glass
card elevation, generous margins. No 3D effects, no extra paragraphs, no watermarks.
```

---

## 4. Two-Layer Storage Architecture (Durable Memory vs. Local State & Evidence)

- **Placement:** `docs/ARCHITECTURE.md` (Storage & Separation of Concerns)
- **Aspect Ratio:** `16:9`
- **Goal:** Clarify the clean boundary between **Git-tracked durable knowledge** and **gitignored local caches / task state / evidence** so users trust that Recall will not pollute Git history.
- **Allowed Verbatim Labels:**
  - `Git-Tracked Durable Memory`
  - `PASSPORT.md`
  - `MEMORY.md`
  - `decisions/`
  - `Gitignored Local Cache & State`
  - `SQLite FTS5`
  - `Landmarks Cache`
  - `Task State`
  - `Evidence Store`

### Human Layout Blueprint

```text
+------------------------------------------------------------------------+
|  LAYER 1: Git-Tracked Durable Memory (Shared & Reviewable)             |
|    [ PASSPORT.md ]        [ MEMORY.md ]        [ decisions/ ]          |
+------------------------------------------------------------------------+
                           |  (fast stat-key sync)
                           v
+------------------------------------------------------------------------+
|  LAYER 2: Gitignored Local Cache & State (Disposable & Fast)           |
|    [ SQLite FTS5 ]   [ Landmarks Cache ]   [ Task State ] -> [ Evidence Store ]
+------------------------------------------------------------------------+
```

### Nano Banana Prompt

```text
Clean two-tier layered software architecture diagram (16:9) in a Linear and Vercel
dark developer-tool style on a deep obsidian canvas (#09090B) with a faint hairline grid.

Top Tier container (wide dark rounded panel #111318, crisp 1px emerald-tinted border,
small Git branch icon in top-left):
- Header label: "Git-Tracked Durable Memory"
- Three clean inner cards side by side in monospace:
  1. "PASSPORT.md" (blueprint icon)
  2. "MEMORY.md" (book/rule icon)
  3. "decisions/" (folder icon)

Middle connector:
- Subtle thin vertical cyan/emerald data-flow lines connecting the Top Tier down to
  the Bottom Tier.

Bottom Tier container (wide dark rounded panel #111318, crisp 1px zinc/cyan dashed
border indicating gitignored local state, small hard-drive/cache icon in top-left):
- Header label: "Gitignored Local Cache & State"
- Four clean inner cards side by side in monospace:
  1. "SQLite FTS5" (database icon)
  2. "Landmarks Cache" (compass/code icon)
  3. "Task State" (checklist icon)
  4. "Evidence Store" (linked from "Task State" by a small dashed arrow, file/shield icon)

Style: Linear / Vercel system architecture diagram, flat 2D vector aesthetic, crisp
1.5px stroke icons, strict grid alignment, clean sans-serif headers and monospace
filenames, generous spacing. No 3D renders, no neon clutter, no small body text,
no watermarks.
```

---

## Quick Post-Generation Checklist

1. **Text check:** Verify every quoted label (`PASSPORT.md`, `SQLite FTS5`, `SessionStart`, `115 Always-On Tokens`) is spelled cleanly with zero garbled glyphs.
2. **Dark/Light README compatibility:** Save generated assets under `docs/assets/` (e.g., `docs/assets/cover.png`, `docs/assets/before-after.png`, `docs/assets/lifecycle.png`, `docs/assets/storage-layers.png`) and embed with clean rounded framing or standard Markdown `![...](docs/assets/...)`.
3. **Keep prompts synced:** If a metric or architectural layer changes in a future release, update the verbatim labels here first before regenerating.
