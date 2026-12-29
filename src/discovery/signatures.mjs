// The list of known agent programs: the one that comes with AgentMesh, and the owner's own additions. harnesses.yaml describes the format.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

const word = z.string().min(1).max(200), words = z.union([word, z.array(word).max(40)]).transform(value => [value].flat()).optional();
const pattern = word.transform((source, ctx) => { try { return new RegExp(source, 'i'); } catch (error) { ctx.addIssue({ code: 'custom', message: `is not a regular expression (${error.message})` }); return z.NEVER; } }).optional();
const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, 'use 1-32 lowercase letters, digits or hyphens');
const connect = z.union([z.strictObject({ command: word, check: z.array(word).min(1), settings: words, add: z.array(word).min(1), label: word.optional() }), z.strictObject({ file: word, extra: z.record(z.string(), z.any()).default({}), label: word.optional() })]);
const signature = z.strictObject({ id: name, label: z.string().min(1).max(40), prefix: name.optional(), group: name.optional(), single: name.optional(), program: words, package: words, module: words, path: pattern, mac: word.optional(), args: pattern,
  not: words, run: words, possible: z.string().max(100).optional(), port: z.number().int().min(1).max(65535).optional(), files: words, host: words, connect: connect.optional() })
  .refine(h => h.program || h.package || h.module || h.path || h.mac || h.port || h.files, 'needs at least one of program, package, module, path, mac, port or files');
const file = z.strictObject({ harnesses: z.array(signature).max(200) });

const escaped = text => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&'), any = (list, make) => new RegExp(list.map(make).join('|'), 'i');

/** Turns an entry of the file into what the search compares with. */
export function compile({ id, label, prefix = id, group = id, single = null, program, package: packages, module, path, mac, args, not = [], run = [], possible = null, port = null, files = null, host = [], connect: how = null }) {
  const app = [path?.source, mac && `[\\\\/]${escaped(mac)}\\.app[\\\\/]Contents[\\\\/]MacOS[\\\\/]`].filter(Boolean);
  return { id, label, prefix, group, one: single, possible, port, files, host, connect: how, args, not, run, app: app.length ? new RegExp(app.join('|'), 'i') : null, exe: program ? any(program, p => `^${escaped(p).replaceAll('*', '.*')}$`) : null,
    script: packages || module ? any([...(packages ?? []).map(p => `[\\\\/]${escaped(p).replaceAll('/', '[\\\\/]')}[\\\\/]`), ...(module ?? []).map(m => `^${escaped(m)}$`)], x => x) : null };
}

/** Reads a signature file. Throws with the place of the first mistake. */
export function readSignatures(text, from) {
  const { data, error } = file.safeParse(parse(text));
  if (error) throw new Error(`${from}: ${error.issues.slice(0, 3).map(i => `${i.path.join('.') || 'file'}: ${i.message}`).join('; ')}`);
  return data.harnesses.map(compile);
}

export const BUILT_IN = readSignatures(readFileSync(new URL('./harnesses.yaml', import.meta.url), 'utf8'), 'harnesses.yaml');

/** The owner's additions first. A broken file of theirs is reported, and the list that comes with AgentMesh is used. */
export function signatures(home) {
  const path = home && join(home, 'harnesses.yaml');
  let own = [];
  try { own = path ? readSignatures(readFileSync(path, 'utf8'), path) : []; } catch (error) { if (error.code !== 'ENOENT') console.error(`agentmesh: your own list of agent programs is not used: ${error.message}`); }
  return [...own, ...BUILT_IN.filter(h => !own.some(o => o.id === h.id))];
}

export const expandHome = path => path.replace(/^~(?=$|[\\/])/, () => homedir());
