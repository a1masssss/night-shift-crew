# Night Shift Crew: build instructions

This repo is a hackathon entry (WeMakeDevs Night Shift). Read `docs/SPEC.md` before any change; it is the source of truth for what to build.

## Hard rules

- TypeScript, Node.js 22.18+, ES modules, `strict` on. Run `.ts` files directly with Node type stripping; no build step.
- Agent framework: Omega, pinned to 1.9.0. Import from `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`. Never install or import anything from the `@omega/*` npm scope; Omega's own docs use that name for a workspace alias, so rewrite it when copying examples.
- Tests: `node --test`. Tests use no network, no wall clock and no real model; inject fakes.
- Lint and format with Biome. `npm run check` must run lint, typecheck (`tsc --noEmit`) and tests, and must pass before every commit.
- The SonarQube Cloud quality gate on `main` must stay green. Keep functions small, avoid duplication, and cover new code with tests (coverage report: lcov at `coverage/lcov.info`).
- Never commit secrets. All credentials come from environment variables listed in `.env.example`.
- Never weaken, bypass or reconfigure the SonarQube quality gate, and never mark Sonar issues as accepted or false positive.
- One logical change per commit, imperative commit messages.
- Do not edit files under `runs/`; those are run logs written by the crew.
