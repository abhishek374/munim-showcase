---
name: munim-rca-brand-setup
description: Set up and check Ask's root-cause analysis for a new brand folder, or re-check it after the brand's sales pattern changes — build the driver profile (no LLM), read what it says about this brand, check the anomaly gate and the RCA evidence for free, then confirm on two or three questions whose answers the profile already knows. Use when a brand is onboarded, when a brand's level or trend has shifted, or when a "why did X change" answer for a brand looks wrong.
---

# Munim — RCA setup for a brand

Design and history: `.agents/specs/rca-augmented-analytics.md` (§12 to §15). Worked example with
every figure: `eval/ask-munim/runs/2026-10-05-rca-known/README.md` (PilotStore).

The order matters: everything up to step 4 is free. Spend LLM money only on step 5, and say the
cost first (about 6¢ a question on Flex, 10–15¢ on the standard tier).

## What adjusts by itself, and what does not

Adjusts by itself, per brand and over time, with nothing to configure:

- **Level changes and the anomaly band** (`ASK_GATE_REGIMES`). Every question re-reads the
  metric's daily series, finds the latest level change, and measures "normal" only on the days
  since. A new level becomes normal on its own after about 30 days for a week-long question
  (24 for one day); until then the answer is told the level changed and it is too soon to say.
- **Which contributors matter** (`ASK_RCA_KEY_DRIVERS`). Movement against the rest, the 2%
  size floor, "one value is nearly everything", products inside the category that moved: all
  computed from the question's own data.
- **When the change happened** (`ASK_RCA_CHANGE_POINTS`).
- **Shopify brands share one schema**, so the product-level drill declared on the Shopify order
  metrics applies to every Shopify brand.

Does not adjust by itself:

- **Thresholds are constants.** With `ASK_RCA_DRIVER_PROFILE` the engine measures each candidate
  dimension on the brand's recent weeks before it scans (what to skip, what to scan first), but
  the 2% size floor, the 90% dominance line and the product hierarchy are still fixed (spec §14).
- **Business events** (a checkout launch, a price change, a campaign): the brand event list
  (spec §4.1) does not exist yet.
- **Ratios** (AOV, conversion) are outside the regime-aware gate and the change-point step.

## 1. Build the driver profile (no LLM, seconds)

```bash
cd artifacts/data-service
python driver_profile.py <brand_dir> --print            # look first
python driver_profile.py <brand_dir> --out <somewhere>/driver_profile.json
```

Without `--out` it writes `driver_profile.json` into the brand folder. Do that only when the
folder is yours to write; the eval copies under `C:/munim-brands-*` are shared.

## 2. Read it

| line | what to take from it |
|---|---|
| `orders:` / `net_sales:` level shifts | the dates the gate and RCA will treat as regime boundaries. A shift in the last 30 days means week-long questions still read "too new" |
| trend %/wk, "(clear)" | a clear trend means last week against the week before always shows a change; expect the gate to prefer a trend-following baseline |
| weekday strength | under about 0.05 the weekday explains nothing for this brand (PilotStore 0.015); over about 0.2 it does (the demo brand 0.27) and weekday timing lines are worth reading |
| verdict `informative` | dimensions where one value regularly explains a week's change beyond the rest: these should lead an investigation |
| verdict `one value is nearly everything` | never a finding. If an answer says "driven by <that value>", it is noise |
| verdict `its main value begins on <date>` / `starts inside the scored period` | a switch in how data is recorded (a new checkout, UTM capture starting). Comparisons across that date are not like for like (spec §13) |
| `hierarchy` | under about 0.95 the product → category drill will split some products across categories |
| `week …` lines | the biggest falls and rises in the current regime, with the category and product that moved most against the rest. These are your known answers |

## 3. Check the gate (no LLM)

Start a data service on the brand folder (`checks/rca-evidence-run.sh` shows the start/stop
pattern), then from `artifacts/api-server`, with the env `rca-evidence.sh` sets:

```bash
ASK_GATE_REGIMES=on node --import tsx ../../eval/ask-munim/checks/gate-evidence.mts --repo <checkout> \
  --table fact_order --metric orders --windows <the profile's weeks, start:end, comma-separated>
```

Expect: the profile's fall weeks FLAGGED, an ordinary week not, the band in the low tens of
percent, and `regime from <the profile's shift date>`. A band over about ±40% means the regime
was not applied: read the `regime` note (too new, or no shift found).

## 4. Check the RCA evidence (no LLM)

```bash
printf '%s\n' '<name>|on|on|fact_order|orders|<start>|<end>|<the profile's question>' \
  | MUNIM_BRAND_DIR=<brand_dir> OUT=<run>/evidence ASK_RCA_DRIVER_PROFILE=on \
    bash eval/ask-munim/checks/rca-evidence-run.sh
```

Read `<run>/evidence/<name>.txt`. It should show, in order: `LEVEL CHANGE` when the window holds one;
`ONE LEVEL DOWN` naming the product the profile named; no calendar attribute among the
hypotheses except weekday, marked "timing only"; and no dimension the profile called "nearly
everything" presented as a contributor.

If the evidence disagrees with the profile, fix that before spending anything: the answer model
can only narrate what the evidence holds.

## 5. Confirm on two or three questions (LLM, say the cost first)

Use the profile's `question` lines. Flex first; the script stops unspent if Gemini is busy. The
budget gates starts only: one RCA question has cost 8 to 26¢ on the standard tier.

```bash
MUNIM_BRAND_DIR=<brand_dir> RUN=<run> BANK=<questions.jsonl> ASK_GATE_REGIMES=on ASK_RCA_DRIVER_PROFILE=on \
  STEPS="B-improved <id> on on; A-today <id> off off" bash eval/ask-munim/checks/rca-narrated.sh <budget-cents>
```

Read the answer against the profile's week line: the date, the category, the product, and no
"driven by" a value that is nearly everything. Write the readout as the PilotStore one is written:
quote Ask's answer, say what is right, what is noise, what is missing.

## When the brand changes later

Nothing needs re-running for the gate or RCA to follow a new level or trend; they re-read the
data on every question. Re-run step 1 on each data refresh so the profile's known-answer weeks and
verdicts stay current, and repeat steps 3 to 5 when the profile shows a new level shift, a
dimension whose verdict changed, or a new "begins on" switch.
