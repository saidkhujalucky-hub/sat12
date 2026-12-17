# SAT12 Security

This folder contains the SAT12 security documentation and XSS review materials.

## Current protection

Cloudflare Pages response headers are configured in `public/_headers`. Cloudflare Pages applies that file from the published asset directory; a headers file nested in this folder would not be applied automatically.

The current policy adds Content-Security-Policy, X-Content-Type-Options, Referrer-Policy, X-Frame-Options, and Permissions-Policy.

## Important

The CSP is a first-pass policy. Verify the deployed site, authentication, question loading, translations, and any external resources in a browser before treating it as production-ready. Do not weaken the policy with `unsafe-eval` to silence errors.

## XSS review priorities

- Avoid assigning untrusted strings to `innerHTML` and `insertAdjacentHTML`.
- Use `textContent`, `createElement`, and `replaceChildren` for user-controlled text.
- Sanitize rich HTML with a maintained allowlist sanitizer if HTML rendering is genuinely required.
- Validate data on the server; client-side validation is not a security boundary.
- Keep session tokens out of URLs and avoid exposing them to third-party scripts.
- Test stored, reflected, and DOM-based XSS in an authorized test environment.
