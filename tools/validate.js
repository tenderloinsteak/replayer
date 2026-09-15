#!/usr/bin/env node
'use strict';

/*
 * 검증 러너: src/*.js(브라우저 전역 스타일)를 읽어 하나의 컨텍스트로 합쳐 실행.
 * 사용법: node tools/validate.js [반복횟수=200]
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'src');
const libs = ['rng.js', 'orderbook.js', 'generator.js', 'stats.js', 'scenarios.js']
  .map((f) => fs.readFileSync(path.join(SRC, f), 'utf8'))
  .join('\n;\n');
const harness = fs.readFileSync(path.join(__dirname, 'harness.js'), 'utf8');

vm.runInThisContext(libs + '\n;\n' + harness + '\nmain(process.argv[2]);', {
  filename: 'replayer-bundle.js',
});
