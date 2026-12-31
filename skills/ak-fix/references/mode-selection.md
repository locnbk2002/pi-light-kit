# Mode Selection

With no mode flag and no mode set by earlier context, use `--auto` without asking.
`references/complexity-assessment.md` picks the route (quick, standard or deep).

One exception: when the issue is production-critical, system-wide or security-related, ask
once with the `ask_user` capability before editing. Offer "Human-in-the-loop (Recommended)"
(`--review`) and "Autonomous" (`--auto`). If `ask_user` is unavailable, continue in `--auto`
and name that choice in the report.
