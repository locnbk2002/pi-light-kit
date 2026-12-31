# UI Fix Workflow

For fixing visual and interaction issues.

## Optional Helpers

Load `ak-frontend-design` for design guidance and implementation patterns only when the fix
needs it.

## Workflow

Analyze screenshots or videos with native vision, read the project's routed design
guidance when present, and identify the exact discrepancy. Fix it following existing component
patterns. Capture the affected container and compare it with the accepted design; if it is
still wrong, fix again. Check interaction, console and network behavior with
the pi-light `browser` tool or project-native browser tests, then
run compilation and the affected UI tests. Update routed design guidance only when the accepted
design contract changed.
