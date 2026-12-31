'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('node:fs').readFileSync(require.resolve('../panel/app.js'), 'utf8');

test('avisos: deduplica aperturas, prioriza pendientes y separa simulación de confirmación', () => {
  const nodes = {}, calls = [];
  const ctx = vm.createContext({
    document: { hidden: true },
    $: id => nodes[id] ??= {},
    Notification: class {
      static permission = 'granted';
      constructor(title, {body}) { calls.push(body); throw Error('sin soporte'); }
    }
  });
  vm.runInContext(source.slice(source.indexOf('const mintNotices ='), source.indexOf('let scanTimer;')), ctx);
  const scan = {chainId:10143,matches:[{address:'private',block:1,remaining:2}]};
  ctx.$('mintLevel').value='all';
  ctx.noticeOpenings(scan,2);
  ctx.noticeOpenings(scan,2);
  assert.equal(calls.length,1);
  assert.match(calls[0],/último lote/);
  ctx.noticeResult({preview:true, simulated:[{}],success:true});
  assert.match(calls.at(-1),/Simulación/);
  ctx.noticeResult({success:true,results:[{}],pending:[{hash:'private'}]});
  assert.match(calls.at(-1),/pendiente/);
  ctx.noticeResult({results:[{}],recovered:true});
  assert.match(calls.at(-1),/anterior/);
  for(let i=0;i<24;i++)ctx.noticeResult({error:`private${i}`});
  assert.equal(nodes.mintAlerts.textContent.split('\n').length,10);
  assert.doesNotMatch(calls.join(''),/private/);
  const before = calls.length;
  nodes.mintLevel.value='critical';
  ctx.noticeResult({preview:true, simulated:[{}]});
  assert.equal(calls.length,before);
  ctx.noticeResult({pending:[{}]});
  assert.equal(calls.length,before+1);
});
