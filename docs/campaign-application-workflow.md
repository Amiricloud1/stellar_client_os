# Campaign Application and Due-Diligence Workflow (Issue #337)

`CampaignApplicationWorkflow` in `packages/sdk/src/campaign-application.ts` separates campaign eligibility review from public fundraise publication.

## Workflow Stages

`submitted` -> `in_review` -> `approved` | `rejected` -> (`appealed` -> `approved` | `rejected`) -> `published`

## Key Guarantees

- **Configurable Requirements**: Templates define required and optional evidence items (`ApplicationRequirement`). Approval is blocked until all required evidence references are attached.
- **Reviewer Assignment & Conflict Prevention**: Applicants cannot be assigned to review their own applications, and only assigned reviewers may record decisions with non-empty rationales.
- **Appeal Transition**: Rejected applications may be appealed by the applicant with additional evidence and resolved by an assigned reviewer.
- **Publication Gate (API & UI)**: `publishCampaign` only accepts `approved` applications. Both `listActiveFundraiseCampaigns()` and the pure UI selector `selectPublicCampaignCards()` strictly exclude `submitted`, `in_review`, `rejected`, `appealed`, and unpublished `approved` applications.

## Public Schema

See [campaign-application-v1.schema.json](./schemas/campaign-application-v1.schema.json).
