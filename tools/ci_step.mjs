// Runs one command of a CI job and says how it ended as GitHub workflow commands, so that the
// outcome can be read from the run's annotations without opening the log.
//
//   node tools/ci_step.mjs "<title>" "<command line>"
//
// The command's output goes to the log unchanged. Afterwards one notice carries its last lines
// (most tools end with a summary), unless the command wrote annotations of its own. If it failed
// without saying why in an annotation, one error carries the lines that name failures, or else
// the last lines. The exit code is the command's.

import { spawn } from 'node:child_process';

const [title, command] = process.argv.slice(2);
if (!title || !command) {
  console.error('usage: node tools/ci_step.mjs "<title>" "<command line>"');
  process.exit(2);
}

/** One line of a workflow command: its data may not contain raw line ends or per cent signs. */
const oneLine = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const property = (s) => oneLine(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

const child = spawn(command, { shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
let kept = '';
const pass = (stream) => (chunk) => {
  stream.write(chunk);
  kept = (kept + chunk.toString()).slice(-200000);
};
child.stdout.on('data', pass(process.stdout));
child.stderr.on('data', pass(process.stderr));
child.on('error', (e) => {
  console.log(`::error title=${property(title)}::${oneLine(`could not be started: ${e.message}`)}`);
  process.exit(1);
});
child.on('close', (code, signal) => {
  const lines = kept.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim());
  const own = lines.filter((l) => /^::(notice|error|warning)[ :]/.test(l));
  const text = lines.filter((l) => !l.startsWith('::'));
  const ok = code === 0;
  const end = ok ? 'passed' : `FAILED (${signal ? `signal ${signal}` : `exit code ${code}`})`;
  if (!own.some((l) => l.startsWith('::notice'))) console.log(`::notice title=${property(title)}::${oneLine(`${end}: ${text.slice(-9).join(' | ').slice(-900)}`)}`);
  if (!ok && !own.some((l) => l.startsWith('::error'))) {
    const naming = text.filter((l) => /^not ok|FAIL|Error|error:|^\s+at /.test(l));
    console.log(`::error title=${property(title)}::${oneLine(`${end}\n${(naming.length ? naming.slice(0, 14) : text.slice(-14)).join('\n').slice(0, 2400)}`)}`);
  }
  process.exit(code ?? 1);
});
