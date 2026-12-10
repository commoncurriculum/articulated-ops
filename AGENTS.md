# AGENTS.md

- Type check, lint and format check: `pnpm lint`. Tests: `pnpm test`. Format: `pnpm fmt`.
- This library knows ProseMirror and articulated only, never an app's schema or concepts. App conventions come in as options.
- No mocks, stubs or fakes in tests: they run real ProseMirror schemas, transforms and articulated `IdList`s.
- What the code must do goes in a test. A comment only states what the code can't show, in one sentence.
