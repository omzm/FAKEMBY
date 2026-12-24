'use strict';
/* 把 src/ 合成单文件 server.js（在线更新只下载固定的几个文件，发布物保持单文件）。 */
const fs = require('fs');
const path = require('path');
const read = (...p) => fs.readFileSync(path.join(__dirname, 'src', ...p), 'utf8');

function build() {
  const html = read('panel', 'index.html')
    .replace('/*@CSS@*/', () => read('panel', 'panel.css'))
    .replace('/*@JS@*/', () => read('panel', 'panel.js'));
  const dir = path.join(__dirname, 'src', 'server');
  return fs.readdirSync(dir).filter(f => f.endsWith('.js')).sort().map(f => read('server', f)).join('')
    .replace('/*@PANEL@*/', () => 'const PANEL_HTML = ' + JSON.stringify(html) + ';');
}
module.exports = build;
if (require.main === module) fs.writeFileSync(path.join(__dirname, 'server.js'), build());
