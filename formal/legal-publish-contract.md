# Legal publication contract

## Criteria

- [criterion:LEGAL-PUB-1] `apps/web/src/app/privacy/page.tsx` and `apps/web/src/app/terms/page.tsx` remove the Pilot Draft notice and Legal Pilot Draft eyebrow after owner approval while keeping every required Space, Stripe, zero-analytics, Web Clipper, export, and account-deletion disclosure.
- [criterion:B11-PRIVACY-1] `apps/web/src/app/privacy/page.tsx` keeps the Browser Extensions (Web Clipper) privacy disclosures, narrow `activeTab` permissions statement, Chrome Web Store and Mozilla AMO references, and `support@comonad.co.uk` contact.
- [criterion:B18-UX-BACKUP-1] `apps/web/src/app/legal.test.tsx` verifies `/privacy` and `/terms` omit Pilot Draft notices and preserve trial, pricing, lapsed read-only, export, and deletion rights.
