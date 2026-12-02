---
name: React Query mutation retry check
description: Regression check for mutation promises settling after failed requests.
---

# React Query mutation retry check

The installed `@tanstack/react-query` version is pinned by `pnpm-lock.yaml`.
At the current version, a mutation with a truthy `retry` setting can make its
first failed request leave `mutateAsync` pending instead of retrying or
rejecting. A pending mutation leaves its user action loading forever.

Application mutations therefore use `retry: false` and expose a user-driven
Retry action only where replay is safe. Read queries may still use bounded
automatic retries; this check concerns mutations only.

## Upgrade gate

Before or alongside any `@tanstack/react-query` version change, run:

```sh
pnpm --filter @workspace/web exec vitest run src/features/ask/mutation-retry.test.tsx
```

The tests must prove that a failed resume rejects after one request and that a
failed start rejects after its one explicit replay. Also manually verify that
any newly introduced mutation either keeps `retry: false` or has a test proving
that its chosen retry configuration settles on the upgraded version. Do not
restore truthy mutation retries based only on an upstream changelog.
