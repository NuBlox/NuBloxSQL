import {execFileSync} from 'node:child_process';
import {basename,dirname,join} from 'node:path';

/** Windows npm.cmd is a shell wrapper. Invoke npm's JavaScript entry directly. */
export function runNpm(args,options) {
  if(process.platform!=='win32')return execFileSync('npm',args,options);
  const configured=process.env.npm_execpath;
  const entry=configured&&basename(configured).toLowerCase()==='npm-cli.js'
    ?configured:join(dirname(process.execPath),'node_modules','npm','bin','npm-cli.js');
  return execFileSync(process.execPath,[entry,...args],options);
}
