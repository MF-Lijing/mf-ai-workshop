import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { ROOT, resolveFromRoot } from './lib/env.mjs';

const live = process.argv.includes('--live');
const send = live ? ['--send'] : [];
const poll = process.argv.includes('--poll');
const steps = [
  live ? ['pull_report','--no-push'] : ['roster_sync'],
  ['mail_watch'],
  ['mail_classify', ...(live ? ['--apply-unsubscribes'] : [])],
  ['mail_manage', ...(live ? ['--apply'] : [])],
  ['mail_reply', ...send],
  ['mail_digest', ...send],
  ['dispatch_digest','--channel','email', ...send],
].filter(([name])=>!poll || ['mail_watch','mail_classify','mail_reply'].includes(name));
// A delayed daily run and the polling job must never send from the same snapshot.
const lock=resolveFromRoot('data/mail-cycle.lock');
if (fs.existsSync(lock)) {
  const pid=Number(fs.readFileSync(lock,'utf8'));
  try { process.kill(pid,0); process.exit(0); }
  catch (error) { if(error.code!=='ESRCH') throw error; }
  fs.unlinkSync(lock);
}
fs.writeFileSync(lock,String(process.pid),{flag:'wx'});
process.on('exit',()=>fs.unlinkSync(lock));
for (const [name,...args] of steps) {
  const result = spawnSync(process.execPath,[`tools/${name}.mjs`,...args],{
    cwd:ROOT, windowsHide:true, timeout:600000, encoding:'utf8',
    env:{...process.env, PATH:`D:\\Python311;${process.env.PATH}`},
  });
  const line = `${new Date().toISOString()} ${live?'live':'preview'} ${name} ${result.status ?? result.error?.code}`;
  fs.appendFileSync(resolveFromRoot('data/mail-daily.log'),line+'\n');
  console.log(line);
  if(result.status!==0) {
    console.error(result.stderr?.slice(-350));
    process.exit(1);
  }
}
