---
"@spree/cli": minor
---

Add `spree upgrade` — interactive scripted-runbook for Spree version upgrades. Reads per-version manifests shipped inside `spree_core` (`lib/spree/upgrades/<from>_to_<to>/manifest.yml`) and walks each step in order, prompting before automated steps and pausing on manual steps. Auto-detects the current version from `bundle info spree_core`. Flags: `--from`, `--to`, `--plan` (print without executing), `--step <id>`, `--yes` (skip automated-step prompts; manual steps still pause). Supports multi-hop upgrades (5.4 → 5.5 → 6.0) by chaining manifests.
