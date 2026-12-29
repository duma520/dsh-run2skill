// One-command check for the real machine after a restart: did baseline capture
// start succeeding, and did the pipeline finally produce a Skill?
//
// Run it after DSH has been fully restarted (a page refresh or a plugin reload
// does not reload lib/index.js) and after the session has taken at least five
// Turns, which is the batch threshold.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const store = JSON.parse(readFileSync(join(homedir(), '.dsh', 'storages', 'run2skill_v2.json'), 'utf8'))
const batches = Object.values(store.tables.session_batches ?? {})
const intents = Object.values(store.tables.experience_intents ?? {})
const lineages = Object.values(store.tables.proposal_lineages ?? {})

const baselineComplete = batches.filter(batch => batch.batchManifestBaseline?.complete === true).length
const byState = {}
for (const batch of batches) byState[batch.state] = (byState[batch.state] ?? 0) + 1
const intentStatus = {}
for (const intent of intents) intentStatus[intent.status] = (intentStatus[intent.status] ?? 0) + 1

const report = {
  batches: batches.length,
  baselineComplete,
  batchState: byState,
  intents: intents.length,
  intentStatus,
  proposalLineages: lineages.length,
  skillsProduced: lineages.length > 0,
}

console.log(JSON.stringify(report, null, 2))
if (baselineComplete === 0 && batches.length > 0) {
  console.log('\nSTILL BLOCKED: no batch carries a complete baseline yet.')
  console.log('Check the plugin log for plugin.baseline_skipped / plugin.baseline_unavailable:')
  console.log(`  ${join(homedir(), '.dsh', 'dsh-run2skill', 'logs', 'run2skill.log')}`)
} else if (baselineComplete > 0 && lineages.length === 0) {
  console.log('\nBASELINE WORKS: batches now carry a complete baseline.')
  console.log('No Skill yet — the chain stops later; check ownership reasonCode on the pending intents.')
} else if (lineages.length > 0) {
  console.log('\nWORKING: the pipeline produced at least one Skill proposal.')
}
