# Demo CRM business context

## Fiscal calendar & reporting
- Fiscal year follows the calendar year (January 1 – December 31).
- Reporting weeks start on Monday, and all relative date periods use the project timezone.
- Current open time buckets (current week or month) are partial totals so far.

## Core definitions
- **Won revenue**: Closed-won deal value (`is_won = true`), recognized on `closed_at`.
- **Open pipeline**: Active deals not yet closed (`is_closed = false`) across stages `appointment`, `qualified`, `proposal`, and `negotiation`.
- **Win rate**: Share of closed deals (`is_closed = true`) that ended `closed_won`, recognized on `closed_at`.
- **Stalled deals**: Open deals with no stage change (`updated_at`) in 30 or more days.

## Segments & caveats
- Sales teams are grouped into **Enterprise**, **Mid-market**, and **SMB** (`team` on `models.deals`).
- The monthly revenue rollup model is pre-aggregated by calendar month without owner or segment columns; use `models.deals` when breaking down by `owner`, `team`, `stage`, `industry`, or `country`.
