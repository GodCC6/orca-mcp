import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';

const childProgram = `
  const { writeFileSync } = require('node:fs');
  const [parent, delay] = process.argv.slice(1);
  process.on('SIGTERM', () => {});
  writeFileSync('started.json', JSON.stringify({ parent: Number(parent), child: process.pid }));
  setTimeout(() => writeFileSync('child-finished', 'done'), Number(delay));
`;
const child = spawn(process.execPath, ['--input-type=commonjs', '-e', childProgram, String(process.pid), process.argv[2]], {
  stdio: 'ignore',
});
const [code] = await once(child, 'exit');
if (code === 0) writeFileSync('finished', 'done');
