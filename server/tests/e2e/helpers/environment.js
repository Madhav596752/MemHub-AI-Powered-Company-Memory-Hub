// Prepares the real environment for one E2E test file: reads + validates the E2E_* configuration, optionally starts the
// managed Python services, and probes every capability the file needs.
//
// The result is used at the top of each test file:
//   const env = await prepareEnvironment(['postgres', 'neo4j', ...])
//   test('...', { skip: env.skipReason }, ...)        // skipReason is null (run) or "BLOCKED: ..." (reported as BLOCKED)
import { readE2EConfig, staticGateReason } from './e2eConfig.js'
import { ALL_CAPS, probeCapabilities, reasonFor } from './probe.js'
import { PythonService } from './processes.js'

export async function prepareEnvironment(needs, { env = process.env } = {}) {
  const parsed = readE2EConfig(env)
  const { cfg } = parsed
  const services = { embedding: null, nlp: null }

  // 1. Cheap probes first, so a missing database never makes us load a 90 MB model for nothing.
  const cheapNeeds = needs.filter((n) => n !== 'chroma' && n !== 'nlp')
  let probed = await probeCapabilities(parsed, cheapNeeds)
  let skipReason = reasonFor(probed, cheapNeeds)

  // 2. Optional managed services (E2E_START_SERVICES=true): real embedding model + real ChromaDB (temp folder), real spaCy NLP.
  const serviceNeeds = needs.filter((n) => n === 'chroma' || n === 'nlp')
  if (!skipReason && serviceNeeds.length && cfg.managedServices) {
    try {
      if (needs.includes('chroma')) services.embedding = await new PythonService(cfg, 'embedding').start()
      if (needs.includes('nlp')) services.nlp = await new PythonService(cfg, 'nlp').start()
    } catch (err) {
      skipReason = `BLOCKED: could not start the managed Python services (E2E_START_SERVICES=true): ${String(err.message).split('\n')[0].slice(0, 200)}`
      await stopServices(services, { removeData: true })
    }
  }

  // 3. Probe the service capabilities (running either managed or user-provided).
  if (!skipReason && serviceNeeds.length) {
    const more = await probeCapabilities(parsed, serviceNeeds)
    probed = { ...probed, ...more }
    skipReason = reasonFor(probed, serviceNeeds)
    if (skipReason) await stopServices(services, { removeData: true })
  }
  // A static problem (E2E not enabled, unsafe config) always wins and is reported first.
  skipReason = staticGateReason(parsed, needs.filter((n) => ALL_CAPS.includes(n))) || skipReason

  return {
    parsed, cfg, probed, services, skipReason,
    stopServices: (opts) => stopServices(services, opts),
  }
}

export async function stopServices(services, { removeData = true } = {}) {
  if (services.nlp) await services.nlp.stop()
  if (services.embedding) await services.embedding.stop({ removeData })
}
