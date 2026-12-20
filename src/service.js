import {assessProof,finalizeReview,gradingSources} from './index.js';
import {evaluateProof,readEvaluatorConfig,EvaluatorError} from './provider.js';

// Room for a 50,000-character answer of three-byte UTF-8 symbols (150,000 bytes) and the rest of the request.
export const MAX_REQUEST_BYTES=200000;
function tokenEqual(given,expected) {
  let different=given.length ^ expected.length;
  for (let i=0;i<Math.max(given.length,expected.length);i++) different|=(given.charCodeAt(i)||0) ^ (expected.charCodeAt(i)||0);
  return different === 0;
}
export async function readJson(request,{timeoutMs=10000}={}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 60000) throw new RangeError('Request timeout must be an integer from 10 to 60000 milliseconds.');
  // Cleanup is best-effort: a slow or failed cancellation must not delay the
  // validation response or replace it with an implementation-specific error.
  const discardBody=()=>{void request.body?.cancel().catch(()=>{});};
  if ((request.headers.get('content-type') || '').split(';',1)[0].trim().toLowerCase() !== 'application/json') {discardBody();throw Object.assign(new Error('Use application/json.'),{status:415});}
  if (Number(request.headers.get('content-length') || 0) > MAX_REQUEST_BYTES) {discardBody();throw Object.assign(new Error('Request too large.'),{status:413});}
  const reader=request.body?.getReader();
  if (!reader) throw new TypeError('A JSON request body is required.');
  const decoder=new TextDecoder('utf-8',{fatal:true}); let bytes=0,text='';
  // A byte limit alone never completes a request whose sender stops uploading.
  // Race the whole read against one deadline, even if stream cleanup hangs.
  let timer,abort;
  const interrupted=new Promise((resolve,reject)=>{
    abort=()=>reject(Object.assign(new Error('Request body was interrupted.'),{status:400}));
    timer=setTimeout(()=>reject(Object.assign(new Error('Request body deadline exceeded.'),{status:408})),timeoutMs);
    if (request.signal.aborted) abort();
    else request.signal.addEventListener('abort',abort,{once:true});
  });
  const read=async()=>{
    while (true) {
      // Stream errors can contain transport details or private submitted text.
      const {done,value}=await reader.read().catch(()=>{throw new TypeError('Request body could not be read.');});if(done)break;
      bytes+=value.byteLength;
      if (bytes > MAX_REQUEST_BYTES) throw Object.assign(new Error('Request too large.'),{status:413});
      try {text+=decoder.decode(value,{stream:true});}
      catch {throw new TypeError('Malformed UTF-8 JSON request.');}
    }
    let input;
    // Engine-specific JSON.parse diagnostics can quote a private proof. Never return those diagnostics.
    try {input=JSON.parse(text+decoder.decode());}
    catch {throw new TypeError('Malformed UTF-8 JSON request.');}
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('A JSON object is required.');
    return input;
  };
  try {
    return await Promise.race([interrupted,read()]);
  } catch(error) {
    void reader.cancel().catch(()=>{});
    throw error;
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort',abort);
    reader.releaseLock();
  }
}
/** One handler instance maintains a small concurrency bound; public deployments require a secret. */
export function createRequestHandler({env={},publicDeployment=true,fetchImpl=globalThis.fetch}={}) {
  let activeEvaluations=0;
  return async request=>{
    const headers={'Content-Type':'application/json; charset=utf-8','X-Content-Type-Options':'nosniff','Cache-Control':'no-store'};
    const reply=(data,status=200)=>new Response(JSON.stringify(data),{status,headers});
    const origin=request.headers.get('origin');
    const allowed=env.ALLOWED_ORIGIN || (publicDeployment?'':'http://localhost:4173');
    if (origin && origin !== allowed) return reply({error:'Origin not allowed.'},403);
    if (origin) {headers['Access-Control-Allow-Origin']=allowed;headers.Vary='Origin';}
    if (request.method === 'OPTIONS') return new Response(null,{status:204,headers:{...headers,'Access-Control-Allow-Methods':'GET, POST, OPTIONS','Access-Control-Allow-Headers':'Content-Type, Authorization'}});
    const path=new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/health') {
      let configured=false;try {readEvaluatorConfig(env);configured=true;} catch {}
      return reply({service:'avenquellis-proof-grader',mode:configured?'model-assisted-review':'human-review-workflow',evaluatorConfigured:configured,finalGradesRequireHumanReview:true,sources:gradingSources});
    }
    if (request.method !== 'POST' || !['/assess','/review','/evaluate'].includes(path)) return reply({error:'Not found.'},404);
    const token=env.EVALUATOR_ACCESS_TOKEN;
    if (publicDeployment && (typeof token !== 'string' || token.length < 32)) return reply({error:'Public API requires a server-side EVALUATOR_ACCESS_TOKEN of at least 32 characters.'},503);
    if (token && !tokenEqual(request.headers.get('authorization') || '',`Bearer ${token}`)) return reply({error:'Unauthorized.'},401);
    try {
      const input=await readJson(request);
      if (path === '/assess') return reply(assessProof(input));
      if (path === '/review') return reply(finalizeReview(input));
      if (activeEvaluations >= 2) return reply({error:'Evaluator is busy. Try again later.'},429);
      activeEvaluations++;
      try {return reply(await evaluateProof(input,{env,fetchImpl,signal:request.signal}));} finally {activeEvaluations--;}
    } catch (error) {
      const status=error.status || (error instanceof EvaluatorError && ['configuration','not_configured'].includes(error.code)?503:400);
      return reply({error:error.message,...(error.code?{code:error.code}:{})},status);
    }
  };
}
