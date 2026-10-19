/**
 * Bulk-import PANs into pan_blacklist_records from a plain file (csv/txt, one PAN per row).
 *
 * Usage: node scripts/import-pan-blacklist.js <file> [--reason "text"] [--dry-run]
 * Existing PANs are left untouched (INSERT IGNORE), so re-running is safe.
 */
const fs = require('fs')
const path = require('path')
const { loadEnv } = require('../loadEnv')
loadEnv()
const db = require('../db')
const { PAN_REGEX, ensurePanBlacklistTable } = require('../services/panBlacklistService')

function readPans(file) {
  return fs.readFileSync(file, 'utf8').split(/[\s,;]+/).map((v) => v.trim().toUpperCase()).filter(Boolean)
}

async function main() {
  const args = process.argv.slice(2)
  const file = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--reason')
  const reasonIdx = args.indexOf('--reason')
  const reason = reasonIdx >= 0 ? args[reasonIdx + 1] : 'Bulk blacklist import'
  const dryRun = args.includes('--dry-run')
  if (!file) throw new Error('Usage: node scripts/import-pan-blacklist.js <file> [--reason "text"] [--dry-run]')

  const all = readPans(path.resolve(file)).filter((v) => v !== 'PAN')
  const valid = [...new Set(all.filter((v) => PAN_REGEX.test(v)))]
  const invalid = [...new Set(all.filter((v) => !PAN_REGEX.test(v)))]
  console.log(`rows=${all.length} valid_unique=${valid.length} invalid=${invalid.length}`, invalid)
  if (dryRun) return

  await ensurePanBlacklistTable(db)
  let inserted = 0
  for (let i = 0; i < valid.length; i += 500) {
    const chunk = valid.slice(i, i + 500)
    const result = await db.execute(
      `INSERT IGNORE INTO pan_blacklist_records (pan, reason, is_blacklisted, created_by, updated_by) VALUES ${chunk.map(() => '(?, ?, 1, ?, ?)').join(',')}`,
      chunk.flatMap((pan) => [pan, reason, 'Import', 'Import'])
    )
    inserted += result.affectedRows || 0
  }
  console.log(`inserted=${inserted} already_present=${valid.length - inserted}`)
}

main().then(() => process.exit(0)).catch((e) => { console.error(e.message); process.exit(1) })
