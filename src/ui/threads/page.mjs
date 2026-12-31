// Build a self-contained page without external assets or a client framework.
// The caller chooses exactly one controller. Only localhost has an owner controller.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const read = name => readFileSync(new URL(name, import.meta.url), 'utf8').replaceAll('\r\n','\n');
const icon = name => '<svg class="ic" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
const safeLiteral = x => JSON.stringify(x).replaceAll('<','\\u003c');
const local = '<a href="/board#/">' + icon('hash') + 'Rooms</a>' +
  '<a href="/board#/actions">' + icon('search') + 'Who did it?</a>';
const viewerTools = '<button id="findings" type="button">' + icon('activity') + 'Mesh activity' + icon('chevron-right') + '</button>' +
  '<button id="about" type="button">' + icon('info') + 'Help</button>';
const preferences = '<button type="button" id="settings" class="tool" aria-label="Settings" title="Settings">' + icon('settings') + '</button>';
export function threadAssets({ display = null } = {}) {
  const { font, marks, icons } = JSON.parse(read('assets.json'));
  const mode = display?.mode ?? 'local';
  if (!['local','remote','private'].includes(mode)) throw new Error('Unknown dashboard');
  const remote = mode === 'remote';
  const html = read('template.html').replace('<!--icons-->', () => icons)
    .replace('<!--openMesh-->', '<button type="button" id="toMesh">Live map</button>')
    .replace('<!--hostHome-->', () => mode === 'local' ? read('home.html') : '')
    .replace('<!--hostTools-->', mode === 'local' ? '<button type="button" id="agentsHome" aria-pressed="false">' + icon('activity') + 'Now</button>' : '')
    .replace('<!--hostAsk-->', mode === 'local' ? preferences + '<button id="new" type="button" class="solid" aria-label="Ask an agent">' + icon('plus') + 'Ask<span> an agent</span></button>' : '')
    .replace('<!--hostNav-->', () => mode === 'local' ? local : (display.navigation || '') + viewerTools)
    .replace('<!--screenTools-->', () => !remote ? '' : '<span id="remaining" aria-label="Time remaining"></span><button class="plain" id="lock" type="button" aria-label="Lock screen">' + icon('lock') + '<span>Lock</span></button>');
  const css = [font,read('style.css'),read('dashboard.css'),read('mesh.css'),...(mode==='local'?[read('navigation.css'),read('evidence.css'),read('home.css')]:[])].join('\n');
  const js = [
    "(()=>{\n'use strict';", 'const isRemoteViewer = ' + (remote || display?.ephemeral === true) + ';',
    'const marks = ' + safeLiteral(marks) + ', licenses = ' + safeLiteral(read('CREDITS.txt')) + ';',
    'const viewerHome = ' + (mode !== 'local') + ';',
    ...['model','threads','traffic','mesh','live','controls'].map(x=>read(x+'.js')),
    mode === 'local' ? ['evidence','ask','home','local'].map(x=>read(x+'.js')).join('\n') : display.controller,
    'navState(!compact.matches);currentHost.start();\n})();'
  ].join('\n');
  if (/<\/script/i.test(js) || /<\/style/i.test(css)) throw new Error('Invalid dashboard resources');
  const head = '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">\n<meta name="color-scheme" content="light">\n<meta name="referrer" content="no-referrer">\n<link rel="icon" href="data:,">\n<title>'+(remote?'Remote viewer · ':'')+'AgentMesh</title>\n';
  return { head, html, css, js };
}
// The room board runs on loopback only. Assemble its navigation, traffic inspector
// and discussion view from the same assets as the read-only conversations page.
export function ownerPage(source) {
  if (!source.includes('<!--shared-sprites-->')) return source;
  const { font, icons, marks } = JSON.parse(read('assets.json'));
  const tpl = read('template.html');
  const section = (from, until) => {
    const i = tpl.indexOf(from), j = tpl.indexOf(until, i);
    if (i < 0 || j < i) throw Error('Missing dashboard component');
    return tpl.slice(i,j);
  };
  const js = ['const isRemoteViewer=false, marks='+safeLiteral(marks)+';',read('model.js'),read('traffic.js'),read('owner-traffic.js')].join('\n');
  const checks = [read('work.js'),read('actions.js')].join('\n');
  const styles = [font,read('style.css'),read('dashboard.css'),read('owner.css'),read('navigation.css'),read('work.css'),read('actions.css')].join('\n');
  if (/<\/script/i.test(js+checks) || /<\/style/i.test(styles)) throw Error('Invalid board resources');
  return source.replace('/*shared-styles*/', () => styles)
    .replace('<!--shared-sprites-->', () => section('<svg aria-hidden=', '<div class="shell"').replace('<!--icons-->', () => icons))
    .replace('<!--shared-traffic-->', () => section('<section class="traffic"', '<div class="jump"'))
    .replace('<!--shared-dialog-->', () => section('<dialog id="big"', '<div role="status"'))
    .replace('<!--credits-->', () => read('CREDITS.txt').replaceAll('&','&amp;').replaceAll('<','&lt;'))
    .replace('/*checks-controller*/', () => checks)
    .replace('/*traffic-controller*/', () => js);
}
export function loadPage(source) {
  const html = source.replaceAll('\r\n', '\n'); // Browsers hash the text after this same normalization.
  const hashes = tag => [...html.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map(m => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`).join(' ');
  // Only this page's own script and styles run, and text from agents can never become markup.
  return { html, csp: `default-src 'none'; script-src ${hashes('script')}; style-src ${hashes('style')}; connect-src 'self'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'` };
}

export function threadPage(options) {
  const { head, html, css, js } = threadAssets(options);
  return head + '<style>' + css + '</style>\n</head>\n<body>\n' + html + '<script>' + js + '</script>\n</body>\n</html>\n';
}
