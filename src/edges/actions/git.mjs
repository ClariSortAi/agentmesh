// Read the local tracking branch reflogs directly. No Git hooks, shell, fetch,
// author, account, credentials or remote URL are needed in the resulting data.
import { readFile, readdir, lstat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { readPart } from '../../sensors/collectors/shared.mjs';
import { pushSchema } from '../../core/actions.mjs';

export function repository(raw) {
  const m = /^(?:(?:https?|ssh):\/\/(?:git@)?|git@)([a-z0-9.-]+)[:/]([\w.-]+(?:\/[\w.-]+)+)\/?$/i.exec(raw.trim());
  if (!m) return;
  const host=m[1].toLowerCase(), path=m[2].replace(/\.git$/i,'');
  if (path.split('/').some(x=>x==='..'||x==='.')) return;
  return host+'/'+(host==='github.com'?path.toLowerCase():path);
}
async function commonDir(path) {
  let git = join(path,'.git');
  const item = await lstat(git);
  if (item.isFile()) {
    const match = /^gitdir: (.+)$/m.exec(await readFile(git,'utf8'));
    if (!match) throw Error('Invalid Git directory');
    git = resolve(path,match[1].trim());
    try { git=resolve(git,(await readFile(join(git,'commondir'),'utf8')).trim()); }
    catch(e) { if(e.code!=='ENOENT')throw e; }
  } else if (!item.isDirectory()) throw Error('Invalid Git directory');
  return git;
}
async function* branchLogs(dir,depth=0) {
  if (depth>12) return;
  for (const ent of await readdir(dir,{withFileTypes:true})) {
    const file=join(dir,ent.name);
    if (ent.isDirectory()) yield* branchLogs(file, depth+1);
    else if (ent.isFile() && ent.name!=='HEAD') yield file;
  }
}

export async function gitPushes(path) {
  const git=await commonDir(path), config=await readFile(join(git,'config'),'utf8');
  const origin=config.split(/^\s*\[/m).find(s=>/^remote "origin"\]/i.test(s));
  const destinations=origin?.split(/\r?\n/).flatMap(line=>{
    const match=/^\s*(?:url|pushurl)\s*=\s*(.+?)\s*$/i.exec(line);
    return match ? [repository(match[1])] : [];
  });
  const repo=destinations?.[0];
  if (!repo || destinations.some(d=>d!==repo)) throw Error('No unambiguous origin');
  const base=join(git,'logs','refs','remotes','origin'), pushes=[];
  let count=0, limited=false;
  try {
    for await (const file of branchLogs(base)) {
      if (++count>500) { limited=true; break; }
      const ref=relative(base,file).split(sep).join('/');
      const {data,whole}=await readPart(file,128*1024);
      if(!whole)limited=true;
      for (const line of data.toString().split(/\r?\n/).slice(whole?0:1)) {
        const m=/^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) [^\t]+ (\d{10}) [+-]\d{4}\tupdate by push$/.exec(line);
        if(!m || m[1]===m[2]) continue;
        const parsed=pushSchema.safeParse({at:Number(m[3])*1000,repo,ref,revision:m[2],before:m[1]});
        if(parsed.success)pushes.push(parsed.data);
      }
    }
  } catch(e) { if(e.code!=='ENOENT')throw e; }
  return { pushes, limited };
}

// Only consume a successful Git status line under the actual destination.
// Ignore fetches, dry runs, failures, and prose mentioning a commit.
export function pushed(command, output) {
  if (typeof command!=='string'||typeof output!=='string'||command.length>256000) return [];
  if (!/(?:^|[\r\n;&|({])\s*(?:(?:then|do)\s+)?(?:&\s*)?git(?:\.exe)?\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?push(?:\s|$)/i.test(command)
      || /(?:^|\s)(?:--dry-run|-n)(?:\s|$)/i.test(command)) return [];
  const changes=[];
  let repo;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('To ')) { repo=repository(line.slice(3)); continue; }
    const m=/^ [ +] +([a-f0-9]{7,64})\.{2,3}([a-f0-9]{7,64})\s+\S+ -> (?:refs\/heads\/)?([\w./-]+)(?: \(forced update\))?$/.exec(line);
    if(repo && m)changes.push({action:'push',repo,before:m[1],revision:m[2],ref:m[3]});
    else if(!/^ [ *+!=-] /.test(line))repo=undefined;
  }
  return changes;
}
