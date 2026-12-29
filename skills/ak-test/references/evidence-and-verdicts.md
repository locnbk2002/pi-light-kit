# Evidence tags and verdicts

The one definition of the words a report uses for how a claim is known and
whether the work holds. Other skills link here instead of redefining them.

## Evidence tags

| Tag | Meaning |
|---|---|
| `measured` | observed by a run in this session |
| `inferred` | derived from evidence but not run |
| `guessed` | no evidence |

- A statement about what a file says cites `file:line` and carries no tag.
- A statement about behaviour concluded from reading, without a run, is
  `inferred`, however clear the code looks.

## Verdicts

Give each acceptance item, or the work as a whole, exactly one verdict and show
its evidence beside it: the tag, or `file:line` for what a file says.

| Verdict | Use when | `arbiter_verdict` |
|---|---|---|
| `VERIFIED` | the evidence shows it holds | `pass` |
| `NOT VERIFIED` | the evidence shows it does not hold | `fail` |
| `INCONCLUSIVE` | the evidence settles neither | `blocked` |

- `INCONCLUSIVE` is never a pass and names what limited it. An item nobody
  checked is `INCONCLUSIVE`, not `NOT VERIFIED`; its limiter is the missing check.
- Reading code does not replace a check that had to run. A behaviour item whose
  required check did not run, including one skipped by a flag or a waiver, is
  `INCONCLUSIVE` even with `inferred` evidence, unless a run already showed that
  it does not hold, which is `NOT VERIFIED`.
- A `guessed` claim supports neither `VERIFIED` nor `NOT VERIFIED`.
- The last column is the machine value in an `ak orchestrate` receipt. Reports
  for people show the verdict; machine fields keep their own values.

These words do not replace the measurement verdicts in
[explain-the-number.md](explain-the-number.md), the status of a single review
finding, or go/no-go advice.
