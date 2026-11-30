// The content of the dedicated GitHub test repository (written by scripts/seed-e2e-github-repo.js) and the
// facts the E2E tests expect to find after a synchronization.

// Hidden marker in the fixture README. The seeder refuses to modify a non-empty repository that does not have it,
// and the E2E probe refuses to run against a repository that was never seeded.
export const SEED_MARKER = 'memhub-e2e-seed:v1'

export const ISSUE_TITLE = '[E2E-SEED] Checkout fails with gateway timeout'
export const PR_TITLE = '[E2E-SEED] Fix checkout gateway timeout'
export const PR_BRANCH = 'e2e-seed-fix-checkout-timeout'

export const README_TEXT = `# Orion Billing E2E Fixture

<!-- ${SEED_MARKER} -->

This repository is a throw-away fixture for the MemHub end-to-end tests. It is safe to delete.

The Orion Billing service is owned by the Payments Guild and is deployed every Thursday.
Orion Billing uses PostgreSQL for invoices and Redis for caching. The Payments Guild is led by Priya Raman.
`

export const RUNBOOK_TEXT = `# Orion Billing Runbook

## Deployments
Orion Billing is deployed every Thursday by the Payments Guild. A rollback is done with the command \`orion rollback --last\`.

## Incident contacts
The on-call engineer of the Payments Guild is the first contact for any Orion Billing incident.
`

export const ISSUE_BODY = 'Customers see a gateway timeout during checkout when the Orion Billing payment gateway is slow. The retry budget of 2 is too small.'
export const ISSUE_COMMENT = 'Reproduced on staging: the third retry never happens because the retry budget is exhausted after 2 attempts.'

export function prBody(issueNumber) {
  return `Fixes #${issueNumber}\n\nRaises the Orion Billing gateway retry budget from 2 to 4 so slow gateway responses no longer time out the checkout.`
}

export const FIX_FILE_PATH = 'docs/changes/checkout-timeout-fix.md'
export const FIX_FILE_TEXT = '# Checkout timeout fix\n\nThe Orion Billing gateway retry budget is now 4 instead of 2.\n'

// Questions asked through POST /api/ask. `expect` are SOFT, case-insensitive checks on the LLM's wording
// (the LLM is real and not deterministic); the hard assertions are on sources, provenance and isolation.
export const QUESTIONS = {
  ownership: { text: 'Which team owns the Orion Billing service and on which day is it deployed?', expect: /payments guild/i },
  fix: { text: 'Which pull request fixed the checkout gateway timeout issue?', expect: /pull request|pr\s*#?\d+|#\d+/i },
}
