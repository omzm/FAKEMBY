'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('server.js 与 src/ 一致（改完源码要 npm run build）', () => {
  assert.strictEqual(fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8'), require('../build.js')());
});
test('面板脚本语法正确', () => {
  new Function(fs.readFileSync(path.join(__dirname, '..', 'src', 'panel', 'panel.js'), 'utf8'));
});
