# Community Review Panels for Milestone Evidence (#343)

`CommunityReviewPanelManager` in `packages/sdk/src/community-review-panels.ts` coordinates bounded, accountable community review panels for campaign milestone evidence.

## Key Invariants

- **Conflict Disclosure & Recusal**: Reviewers must submit a conflict-of-interest disclosure before reviewing; disclosed conflicts recuse the reviewer.
- **Immutable Reviews & Moderation**: Submitted reviews are immutable; moderation appends annotations (`flagged` or `excluded_from_tally`) without mutating or deleting original content.
- **Quorum & Abstention**: Abstentions count toward participation quorum while decisive recommendations determine the advisory outcome.
- **Advisory-Only Guard**: Panels always report `advisoryOnly: true` and `canTriggerFundRelease: false`, and explicitly reject fund-release triggers.

## Schema

See `docs/schemas/community-review-panel-v1.schema.json`.
