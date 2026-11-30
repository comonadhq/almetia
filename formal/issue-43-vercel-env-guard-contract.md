# Issue 43 Vercel sensitive env guard contract

- [criterion:I43-PLACEHOLDER] Pulled Vercel env validation fails non-zero when any variable holds `[SENSITIVE]`, names only the offending variable, prints zero secret values, and passes on plain values.
- [criterion:I43-WORKFLOW] Production deploy jobs for web, app, and docs run the Vercel env check after `vercel pull` and before `vercel build`.
