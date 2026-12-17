# SAT12 XSS security checklist

## Frontend

- [ ] Review every `innerHTML`, `outerHTML`, `insertAdjacentHTML`, and `document.write` use.
- [ ] Confirm dynamic values inserted into HTML templates are trusted constants or safely encoded for their exact HTML context.
- [ ] Prefer DOM APIs and `textContent` for user-generated and API-provided text.
- [ ] Review URL sinks (`href`, `src`, navigation) and allow only expected protocols and origins.
- [ ] Review event-handler attributes and dynamic script creation.
- [ ] Ensure rich-text sanitization uses a maintained allowlist sanitizer.

## Backend and API

- [ ] Validate type, length, and allowed values for every request field.
- [ ] Encode output for its final rendering context; do not rely on input filtering alone.
- [ ] Keep error responses free of reflected raw HTML.
- [ ] Check authentication and ownership for records returned or modified by an API.

## Deployment

- [ ] Confirm `public/_headers` is included in the Cloudflare Pages output directory.
- [ ] Inspect actual production response headers after deployment.
- [ ] Verify CSP does not break sign-in, question-bank requests, translations, or required assets.
- [ ] Run authorized reflected, stored, and DOM XSS regression tests.

## Status

Initial response-header protection has been added. The source-code review and regression tests are not yet complete. Do not mark this checklist complete until each item is verified.
