# Stage 3 — Tool Semantics & Optional Domain SOP Skills

In **Spotlight 1.0 (DSH Runtime)**, hand-written `.inupedia/skills/**/SKILL.md` files are **optional** (`0` files required for standard apps; `skill.knowledge` is obsolete and must **not** be created).

DSH natively:
- discovers deferred host tools on demand via `search_tools`;
- asks interactive multiple-choice clarifications via `ask_user_question`;
- queries knowledge bases via `search_project_knowledge` and recalls user preferences via `recall_user_memory`.

## 1. Mandatory Tool & Resource Semantic Audit (Always Run)

Review every bound capability in `spotlight.config.ts` / resource definitions so the DSH model can route accurately without brittle skills:

- **Clear action verb + domain noun** in tool names (`getEcologyLayers`, `showEcologyLayer`, `archiveProject`).
- **Crisp one-sentence `description`** stating *what* it reads/changes and *when* to use vs sibling tools (e.g. list summary vs open single named item).
- **Accurate parameter descriptions / literal union enums** so invalid values are rejected by schema validation before execution.
- **Explicit `confirm: true`** on every mutating tool.

## 2. When to Author an Optional `.inupedia/skills/<id>/SKILL.md`

Create a domain `SKILL.md` **only** when the host has a multi-step domain SOP (Standard Operating Procedure) that spans 3+ tools in a mandatory business order (for example: "before opening a 3D tunnel roam, always switch scene mode to 3D and load the tunnel section").

Never create:
- `skill.knowledge` (handled natively by DSH);
- one-skill-per-tool wrappers that merely repeat tool descriptions.
