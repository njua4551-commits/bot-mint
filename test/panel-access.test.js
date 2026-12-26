const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const {protectPanel} = require('../panel-access');

test('loopback, origen, token y acceso de un solo uso a eventos', async t => {
  const app = express();
  assert.throws(() => protectPanel(app,'0.0.0.0',8787));
  const server = app.listen(0,'127.0.0.1');
  t.after(() => server.close());
  await require('node:events').once(server,'listening');
  const port = server.address().port;
  const token = protectPanel(app,'127.0.0.1',port);
  app.use('/api', (req,res) => res.sendStatus(204));
  const base = `http://127.0.0.1:${port}/api`;
  const headers = {Authorization:`Bearer ${token}`};
  assert.equal((await fetch(base+'/status')).status,401);
  assert.equal((await fetch(base+'/status',{headers})).status,204);
  assert.equal((await fetch(base+'/status',{headers:{...headers,'Sec-Fetch-Site':'cross-site'}})).status,403);
  assert.equal((await fetch(base+'/stream-ticket',{method:'POST'})).status,401);
  assert.equal((await fetch(base+'/status',{headers:{...headers,Origin:'https://example.org'}})).status,403);
  const {ticket} = await (await fetch(base+'/stream-ticket',{method:'POST',headers})).json();
  const url = base+'/stream?ticket='+ticket;
  assert.equal((await fetch(url)).status,204);
  assert.equal((await fetch(url)).status,401);
});
