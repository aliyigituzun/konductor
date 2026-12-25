---
name: build-doctor
description: How to diagnose and fix a broken build without guessing.
---
# Build doctor

1. Reproduce: run the failing command and keep the first error, not the last.
2. Locate: read the code the error names; check recent commits touching it
   (`git log -5 -- <path>`).
3. Explain the cause in one paragraph before changing anything.
4. Fix the cause with the smallest diff. Never skip, delete or loosen a test to make
   it pass.
5. Prove it: run the failing command again, then the full test command.
6. Push the branch and request a pull request; the PR description repeats the cause.
