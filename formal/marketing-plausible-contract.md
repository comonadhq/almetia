# Marketing Plausible

## Criteria

- [criterion:WEB-PLAUSIBLE-1] The public marketing site loads `https://plausible.io/js/script.js` with `data-domain` when `NEXT_PUBLIC_PLAUSIBLE_DOMAIN` is set, and loads no Plausible script when that variable is unset or invalid. A client route change still counts a pageview because the hosted script listens to `history.pushState`.
