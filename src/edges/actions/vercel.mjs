// Optional, read-only example adapter. Authentication stays with the
// installed CLI. Neither remote metadata nor a browser can supply commands.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { runSchema } from '../../core/actions.mjs';
import { repository } from './git.mjs';

const deployId = /^dpl_[a-zA-Z0-9]{8,64}$/;
const project = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
const statuses = {
  READY:'succeeded', ERROR:'failed', CANCELED:'canceled', BLOCKED:'failed',
  QUEUED:'pending', INITIALIZING:'pending', BUILDING:'pending'
};
export function deployment(row,scope) {
  if (!row || typeof row!=='object') return;
  const { name:subject,meta,source }=row, run=row.uid??row.id;
  if(!deployId.test(run)||!project.test(subject))return;
  const parsed=runSchema.safeParse({
    source:'vercel', action:'deploy', scope, run, subject, at:row.createdAt??row.created,
    trigger:/^[a-z][a-z0-9.-]{0,30}$/.test(source??'')?source:undefined,
    environment:row.target??'preview',state:Object.hasOwn(statuses,row.state)?statuses[row.state]:'unknown',
    ...(source==='git'&&meta?.githubOrg&&meta?.githubRepo&&{
      repo:repository('https://github.com/'+meta.githubOrg+'/'+meta.githubRepo),
      ref:meta.githubCommitRef, revision:meta.githubCommitSha,
      pushed:Number(meta.repoPushedAt)||undefined
    })
  });
  if (parsed.success) return parsed.data;
}

// A read of the deployment, even from the same login, is never a write.
export function createdDeployment(tool,result) {
  if (!['vercel.create_deployment','mcp__vercel__create_deployment','mcp__codex_apps__vercel_create_deployment'].includes(tool) || result?.isError) return [];
  try {
    const data=result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text);
    const row=(data.result??data).deployment;
    if (row && deployId.test(row.id)&&project.test(row.name))
      return [{ source:'vercel',action:'deploy',subject:row.name,run:row.id }];
  } catch {}
  return [];
}

async function entry() {
  const folders=(process.env.PATH??'').split(delimiter).filter(x=>isAbsolute(x));
  for(const dir of folders) {
    try {
      const bin=await realpath(process.platform==='win32'?join(dir,'node_modules/vercel/dist/vc.js'):join(dir,'vercel'));
      if(!/[\\/]vercel[\\/]dist[\\/]vc\.js$/.test(bin))continue;
      const pkg=JSON.parse(await readFile(join(bin,'../../package.json'),'utf8'));
      if (pkg.name==='vercel')return bin;
    } catch {}
  }
  throw Error('Vercel CLI unavailable');
}

export async function deployments(scope) {
  if(!/^[a-z0-9][a-z0-9-]{0,62}$/.test(scope))throw Error('Invalid team scope');
  const bin=await entry(), cwd=await mkdtemp(join(tmpdir(),'agentmesh-actions-'));
  try {
    const {stdout}=await promisify(execFile)(process.execPath,
      [bin,'api','/v6/deployments?limit=50','--scope',scope,'--raw'],{
        cwd,timeout:25000,windowsHide:true,maxBuffer:8*1024*1024,encoding:'utf8',
        env:{...process.env,CI:'1',NO_COLOR:'1',VERCEL_TELEMETRY_DISABLED:'1'}
      });
    const {deployments:rows,pagination}=JSON.parse(stdout);
    if(!Array.isArray(rows))throw Error('Unexpected response');
    const runs=rows.map(row=>deployment(row,scope)).filter(Boolean);
    return {runs,limited:!!pagination?.next||runs.length!==rows.length};
  } finally { await rm(cwd,{recursive:true,force:true}); }
}
