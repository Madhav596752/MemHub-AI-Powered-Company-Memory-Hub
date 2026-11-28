// Seeds the dedicated GitHub E2E test repository (see tests/e2e/helpers/githubSeed.js for the safety rules).
//
//   E2E_ENABLE=true E2E_GITHUB_TOKEN=<PAT> E2E_GITHUB_REPO=<you>/memhub-e2e-fixture npm run e2e:seed
//   ... npm run e2e:seed -- --create        # also create the (private) repository under your own account
//
// Only E2E_* variables are read. The repository name must contain "test" or "e2e".
import { readE2EConfig } from '../tests/e2e/helpers/e2eConfig.js'
import { SeedRefusal, seedRepository } from '../tests/e2e/helpers/githubSeed.js'

const { enabled, unsafe, cfg } = readE2EConfig(process.env)
const create = process.argv.includes('--create')

if (!enabled) {
  console.error('Refusing to run: set E2E_ENABLE=true.')
  process.exit(2)
}
if (unsafe.length) {
  console.error(`Refusing to run: ${unsafe.join('; ')}`)
  process.exit(2)
}
if (!cfg.github.repo) {
  console.error('Set E2E_GITHUB_REPO=owner/name (the name must contain "test" or "e2e").')
  process.exit(2)
}

try {
  const result = await seedRepository({
    repoFullName: cfg.github.repo,
    apiUrl: cfg.github.apiUrl,
    token: cfg.github.seedToken,
    create,
    log: (m) => console.log(m),
  })
  console.log(`Seeded ${result.repo}: issue #${result.issueNumber}, PR #${result.prNumber ?? 'n/a'}`)
  console.log(result.created.length ? result.created.map((l) => `  - ${l}`).join('\n') : '  (nothing to change: already seeded)')
} catch (err) {
  console.error(err instanceof SeedRefusal ? `Refused: ${err.message}` : `Failed: ${err?.message}`) // never prints the token
  process.exit(err instanceof SeedRefusal ? 2 : 1)
}
