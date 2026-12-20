import test from 'node:test';
import assert from 'node:assert/strict';
import {createHttpEvaluator} from '../src/provider.js';

const question={id:'q',statement:'Prove the claim.',maxMarks:1,rubric:[{id:'proof',description:'Justify it.',points:1}]};
const config={timeoutMs:50,endpoint:'http://localhost/v1/chat/completions',model:'test',tokenParameter:'max_tokens',maxTokens:256};
const run=fetchImpl=>createHttpEvaluator({config,reviewerIndex:0,fetchImpl})({question,submission:'A proof.'});

test('HTTP errors and oversized streams reject without waiting for cancellation', {timeout:1000}, async()=>{
  for (const kind of ['http','length','stream']) {
    let cancelled=false;
    const body=new ReadableStream({
      start(controller){if(kind==='stream')controller.enqueue(new Uint8Array(65537));},
      cancel(){cancelled=true;return new Promise(()=>{});},
    });
    const response=new Response(body,{status:kind==='http'?429:200,headers:kind==='length'?{'Content-Length':'65537'}:{}});
    await assert.rejects(run(async()=>response),{code:kind==='http'?'provider_http_error':'response_too_large'});
    assert.equal(cancelled,true);
  }
});

test('the configured deadline bounds an uncooperative fetch and response body', {timeout:1000}, async()=>{
  await assert.rejects(run(()=>new Promise(()=>{})),{code:'timeout'});
  let cancelled=false;
  await assert.rejects(run(async()=>new Response(new ReadableStream({
    cancel(){cancelled=true;return new Promise(()=>{});},
  }))),{code:'timeout'});
  assert.equal(cancelled,true);
});

test('malformed UTF-8 cannot become an accepted replacement character in a review', async()=>{
  const critique={criterionScores:{proof:0},rationale:'MARKER',evidence:[],gaps:['No evidence.']};
  const text=JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify(critique)}}]});
  const position=text.indexOf('MARKER');
  const body=Buffer.concat([Buffer.from(text.slice(0,position)),Buffer.from([0xff]),Buffer.from(text.slice(position+6))]);
  await assert.rejects(run(async()=>new Response(body)),{code:'invalid_output'});
});

test('a disconnected client releases both reviewer calls and the service slot without exposing its abort reason', {timeout:2000}, async()=>{
  const {createRequestHandler}=await import('../src/service.js');
  const requests=[];
  let ready;
  const bothOccupied=new Promise(resolve=>{ready=resolve;});
  const handler=createRequestHandler({
    publicDeployment:false,
    env:{EVALUATOR_BASE_URL:'http://localhost/v1',EVALUATOR_MODEL:'test',EVALUATOR_TIMEOUT_MS:'5000'},
    fetchImpl:async(_url,{signal})=>{
      requests.push(signal);
      if (requests.length===4) ready();
      if (requests.length>4) return new Response(null,{status:503});
      return new Promise(()=>{}); // A transport that does not settle when aborted.
    },
  });
  const send=signal=>handler(new Request('https://grader.invalid/evaluate',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({question,answer:'A proof.'}),signal,
  }));
  const client=new AbortController(), other=new AbortController();
  const first=send(client.signal);
  const second=send(other.signal);
  try {
    await bothOccupied;
    assert.equal((await send()).status,429);
    client.abort(new Error('private proof detail'));
    const response=await first;
    assert.equal(response.status,400);
    assert.deepEqual(await response.json(),{error:'Evaluation was cancelled.',code:'cancelled'});
    assert.equal(requests.filter(signal=>signal.aborted).length,2);
    for(const signal of requests) assert.doesNotMatch(String(signal.reason),/private proof detail/);
    assert.equal((await send()).status,200);
    assert.equal(requests.length,6);
  } finally {
    client.abort();
    other.abort();
    await Promise.all([first,second]);
  }
});

test('a cancelled HTTP review stops a stalled response stream', {timeout:1000}, async()=>{
  const client=new AbortController();
  let cancelled=false,ready;
  const reading=new Promise(resolve=>{ready=resolve;});
  const fetchImpl=async()=>new Response(new ReadableStream({
    pull(){ready();},
    cancel(){cancelled=true;return new Promise(()=>{});},
  },{highWaterMark:0}));
  const evaluator=createHttpEvaluator({config:{...config,timeoutMs:5000},reviewerIndex:0,fetchImpl,signal:client.signal});
  const evaluation=evaluator({question,submission:'A proof.'});
  await reading;
  client.abort();
  await assert.rejects(evaluation,{code:'cancelled'});
  assert.equal(cancelled,true);
});

test('disconnecting from the Node server cancels both HTTP reviewers', {timeout:4000}, async t => {
  const {createServer} = await import('../src/server.js');
  const {once} = await import('node:events');
  const {request} = await import('node:http');
  let started, stopped, reviews=0, cancelled=0;
  const ready=new Promise(resolve=>{started=resolve;});
  const done=new Promise(resolve=>{stopped=resolve;});
  const server=createServer({
    env:{EVALUATOR_BASE_URL:'http://localhost/v1',EVALUATOR_MODEL:'test',EVALUATOR_TIMEOUT_MS:'10000'},
    fetchImpl:async(_url,{signal})=>{
      signal.addEventListener('abort',()=>{if (++cancelled===2) stopped();},{once:true});
      if (++reviews===2) started();
      return new Promise(()=>{});
    },
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections(); server.close();});
  const client=request({host:'127.0.0.1',port:server.address().port,path:'/evaluate',
    method:'POST',headers:{'Content-Type':'application/json'}});
  client.on('error',()=>{}); // Closing our end before a reply triggers ECONNRESET.
  client.end(JSON.stringify({question,answer:'A proof.'}));
  await ready;
  client.destroy();
  await done;
  assert.equal(cancelled,2);
});
