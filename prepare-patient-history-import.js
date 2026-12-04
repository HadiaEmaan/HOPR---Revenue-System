'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parsePatientWorkbook } = require('./patient-history-import');

async function main() {
  const inputPath = path.resolve(process.argv[2] || 'Patient Record.xlsx');
  const outputPath = path.resolve(process.argv[3] || path.join('data', 'patient-history-import.json'));
  if (!fs.existsSync(inputPath)) throw new Error('Spreadsheet file not found.');

  const payload = await parsePatientWorkbook(fs.readFileSync(inputPath), path.basename(inputPath));
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const serialized = JSON.stringify(payload);
  fs.writeFileSync(outputPath, serialized, { encoding: 'utf8', flag: 'w' });

  console.log(JSON.stringify({
    outputPath,
    outputBytes: Buffer.byteLength(serialized),
    ...payload.summary
  }));
}

main().catch(error => {
  console.error(`Import preparation failed: ${error.message}`);
  process.exitCode = 1;
});
