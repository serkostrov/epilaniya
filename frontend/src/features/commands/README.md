# Business forms

`command-dialog.tsx` connects a form to the authenticated workspace and native workflow API. The canonical schema comes from `/v1/schema`; do not maintain a second request schema here.

- `catalog.ts`: Russian labels, reference destinations, primary fields, review and revision targets.
- `schema-model.ts`: conditional presentation, exact money/percentage conversions, timezone conversion, and Ajv draft 2020 validation. These functions have no workspace or browser dependency.
- `schema-fields.tsx`: reusable shadcn fields and nested arrays/objects. Reference controls are injected, so stories do not use live data.
- `intent.ts`: user/network/workflow-scoped session storage and immutable request recovery. Save before sending. Unknown results keep the original key and body.
- `result-model.ts` and `command-result.tsx`: confirmed server output and explicit preview-to-apply preparation. A continuation never sends the next command or adds confirmation automatically.
- `../records/record-editor.tsx`: ordinary CRUD/config fields reuse the renderer. Uncertain CRUD creation requires checking the list before allowing another save because this API has no idempotency key.

Frontend permission lists only control presentation. Server role, network, branch, revision, rule and financial checks remain authoritative. Do not introduce command-only raw writes or silently refresh a revision before submitting an edited form.

Run `node --import tsx --test tests/command-model.test.ts` from `frontend` for all 33 canonical shapes, conditional requests, exact values, DST rejection, intent recovery and preview continuation. Stories live next to forms and results. They use labelled fixture values and do not contact integrations or the domain API.
