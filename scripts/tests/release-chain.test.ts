import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir, access, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

const requiredSecrets = { ACCESS_TOKEN: 'fixture-access-token', OPENAI_API_KEY: 'fixture-openai-key' };
const optionalSecrets = {
  OPENAI_BASE_URL: 'https://fixture-openai.example',
  EMBEDDING_API_KEY: '  fixture-$ACCESS_TOKEN-embedding\n',
  EMBEDDING_BASE_URL: 'https://fixture-embedding.example',
  MEMOIA_CONFIG: '{"llm_openai_default_header":{"X-Fixture":"$OPENAI_API_KEY"}}',
  ADMIN_URL: 'https://fixture-admin.example',
  ADMIN_TOKEN: 'fixture-admin-token',
};

for (const scenario of ['invalid-write-enablement','invalid-maintenance-enablement','invalid-online-redaction','invalid-online-observability','success','script-settings-mismatch','script-settings-read-failed','script-settings-patch-failed','deployments-read-failed-after-patch','documented-consumer-owner','conflicting-consumer-owner','missing-consumer-owner','consumer-owner-drift','online-artifact','tampered-artifact','expired-before-upload','missing-consumer','consumer-drift','cron-drift','wrong-hyperdrive','hyperdrive-cache-enabled','missing-access-token','missing-openai-key','missing-internal-dispatch-secret','missing-self-config','self-with-entrypoint','configured-vpc-services','configured-openai-relay-var','configured-openai-transport','missing-test-required-secret','invalid-config-json','invalid-config-array','invalid-config-null','optional-secrets','wrong-secret-type','duplicate-secret','missing-version-secret','wrong-version-binding','wrong-version-var','unexpected-version-relay','unexpected-version-vpc-service','unexpected-version-transport','post-cutover-relay-drift','wrong-version-self','post-cutover-self-drift','wrong-version-placement','public-entry','preview-entry','configured-public-route','wrong-active-version','rollback-success','rollback-legacy-relay-with-self','rollback-legacy-without-self','rollback-invalid-current','rollback-invalid-version','rollback-wrong-hyperdrive','rollback-wrong-queue','rollback-missing-secret','rollback-missing-config']) test(`release chain: ${scenario}`,{timeout:60000},async()=>{
  const root=resolve(import.meta.dirname,'../..'), worker=resolve(root,'src/worker'), dir=await mkdtemp(resolve(tmpdir(),'memoia-chain-'));
  const online=scenario==='online-artifact' || scenario==='tampered-artifact' || scenario.startsWith('invalid-online-'), stage=online?'online':'test';
  const rollback=scenario.startsWith('rollback-');
  const testRouting=!online&&!rollback;
  const relayId='cccccccc-cccc-cccc-cccc-cccccccccccc';
  const region='aws:ap-northeast-1';
  let uploadMetadata: {bindings?: any[], placement?: {mode?: string,region?: string}} = {};
  let secretsFile: {payload: unknown, mode: number, directoryMode: number} | undefined;
  let versionSecrets: {name:string,type:string}[] = rollback
    ? Object.keys(requiredSecrets).filter(name => scenario !== 'rollback-missing-secret' || name !== 'ACCESS_TOKEN').map(name => ({name,type:'secret_text'}))
    : [];
  const account='a'.repeat(32), hyper='b'.repeat(32), name=online?'memoia-online':'memoia-test', version='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const queueName = online ? 'memoia-maintenance-online' : 'memoia-maintenance-test';
  const base=`/accounts/${account}`, script=`${base}/workers/scripts/${name}`; let writes:string[]=[]; let active='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'; const calls:string[]=[]; let leaked=false;
  const defaultObservability={enabled:true,head_sampling_rate:1,redact_query_string:true,issues:{enabled:true},logs:{enabled:true,head_sampling_rate:1,persist:true,invocation_logs:true},traces:{enabled:true,head_sampling_rate:1,persist:true}};
  const testObservability={...defaultObservability,redact_query_string:false};
  let observability=defaultObservability;
  let patchedSettings: {observability: typeof defaultObservability} | undefined;
  let readActiveVersion: string | undefined;
  const consumer={consumer_id:'consumer',...(scenario==='missing-consumer-owner'?{}:scenario==='documented-consumer-owner'?{script_name:name}:{script:name}),...(scenario==='conflicting-consumer-owner'?{script_name:'other-worker'}:{}),type:'worker',settings:{batch_size:1,max_concurrency:scenario==='consumer-drift'?2:4,max_retries:3,max_wait_time_ms:5000,retry_delay:0}};
  const server=createServer(async(req,res)=>{
    const path=new URL(req.url!,'http://localhost').pathname, method=req.method!;calls.push(`${method} ${path}`);if(method!=='GET')writes.push(`${method} ${path}`);let result:any;
    if(scenario.startsWith('invalid-')) {res.writeHead(400);res.end();return;}
    if(path===`${script}/settings`)result={bindings:[{name:'HYPERDRIVE',type:'hyperdrive',id:scenario==='wrong-hyperdrive'?'c'.repeat(32):hyper},{name:'MAINTENANCE_QUEUE',type:'queue',queue_name:queueName}],compatibility_date:'2026-10-30',compatibility_flags:['nodejs_compat']};
    else if(path===`${script}/script-settings` && method==='PATCH'){
      const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(chunk);
      patchedSettings=JSON.parse(Buffer.concat(chunks).toString());
      if(scenario==='script-settings-patch-failed' || scenario==='deployments-read-failed-after-patch') {res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({success:false,errors:[{code:10000,message:'fixture settings write failure'}]}));return;}
      observability=patchedSettings!.observability;
      result={observability};
    }
    else if(path===`${script}/script-settings` && method==='GET'){
      readActiveVersion=active;
      if(scenario==='script-settings-read-failed') {res.writeHead(503);res.end();return;}
      result={observability:scenario==='script-settings-mismatch'?{...observability,redact_query_string:true,logs:{...observability.logs,persist:false},traces:undefined}:observability};
    }
    else if(path===`${script}/subdomain`)result={enabled:scenario==='public-entry',previews_enabled:scenario==='preview-entry'};
    else if(path===`${base}/hyperdrive/configs/${hyper}`)result={id:hyper,caching:{disabled:scenario!=='hyperdrive-cache-enabled'}};
    else if(path===`${base}/queues`)result=[{queue_id:'queue-id',queue_name:queueName}];
    else if(path===`${base}/queues/queue-id`)result={queue_id:'queue-id',queue_name:queueName,consumers:scenario==='missing-consumer'?[]:[scenario==='consumer-owner-drift' && active===version?{...consumer,script:'other-worker'}:consumer],consumers_total_count:scenario==='missing-consumer'?0:1};
    else if(path===`${script}/schedules`)result={schedules:[{cron:'* * * * *'},{cron:'0 0 * * *'},...(scenario==='cron-drift'?[]:[{cron:'*/5 * * * *'}])]};
    else if(path===`${base}/workers/services/${name}`)result={default_environment:{environment:'production',script:{tag:'fixture',last_deployed_from:'wrangler'}}};
    else if(path===`${script}/secrets`)result=[];
    else if(path===`${script}/versions` && method==='POST'){
      const chunks: Buffer[] = [];
      for await(const chunk of req) chunks.push(chunk);
      const upload = Buffer.concat(chunks);
      leaked = upload.includes(Buffer.from('fixture-unrelated-secret'));
      const form = await new Response(upload,{headers:{'content-type':req.headers['content-type']!}}).formData();
      uploadMetadata = JSON.parse(String(form.get('metadata')));
      versionSecrets = (uploadMetadata.bindings ?? []).filter(binding => binding.type === 'secret_text')
        .map(({name,type}) => ({name,type}));
      if (scenario === 'wrong-secret-type') versionSecrets.find(binding => binding.name === 'ADMIN_TOKEN')!.type = 'plain_text';
      if (scenario === 'duplicate-secret') versionSecrets.push({name:'ADMIN_TOKEN',type:'secret_text'});
      if (scenario === 'missing-version-secret') versionSecrets = versionSecrets.filter(binding => binding.name !== 'ADMIN_TOKEN');
      if (scenario === 'optional-secrets') {
        const directories = (await readdir(dir)).filter(name => /^memoia-release-(?!env-)/.test(name));
        if (directories.length === 1) {
          const secretDirectory = resolve(dir,directories[0]);
          const secretPath = resolve(secretDirectory,'secrets.json');
          const secretStat = await stat(secretPath).catch(() => undefined);
          if (secretStat) secretsFile = {
            payload: JSON.parse(await readFile(secretPath,'utf8')),
            mode: secretStat.mode & 0o777,
            directoryMode: (await stat(secretDirectory)).mode & 0o777,
          };
        }
      }
      result={id:version,etag:'fixture',metadata:{has_preview:false},startup_time_ms:1,resources:{script:{etag:'fixture'}}};
    }
    else if(path===`${script}/versions` && method==='GET')result={items:[{id:version,metadata:{created_on:'2026-01-01T00:00:00Z'},annotations:{}}]};
    else if(path.startsWith(`${script}/versions/`)) {
      const legacyRelayBindings = scenario === 'rollback-legacy-relay-with-self'
        ? [
            {name:'OPENAI_RELAY',type:'vpc_service',service_id:relayId},
            {name:'OPENAI_TRANSPORT',type:'plain_text',text:'vpc'},
            {name:'SELF',type:'service',service:name},
            {name:'INTERNAL_DISPATCH_SECRET',type:'secret_text'},
          ]
        : [];
      const unexpectedRelayBindings =
        scenario === 'unexpected-version-relay'
          ? [{name:'OPENAI_RELAY',type:'plain_text',text:'unexpected'}]
          : scenario === 'post-cutover-relay-drift' && active === version
            ? [{name:'OPENAI_RELAY',type:'vpc_service',service_id:relayId}]
            : scenario === 'unexpected-version-vpc-service'
              ? [{name:'OTHER_VPC',type:'vpc_service',service_id:relayId}]
              : scenario === 'unexpected-version-transport'
                ? [{name:'OPENAI_TRANSPORT',type:'plain_text',text:'vpc'}]
                : [];
      result={id:path.split('/').pop(),metadata:{created_on:'2026-01-01T00:00:00Z'},annotations:{},resources:{bindings:[{name:'HYPERDRIVE',type:'hyperdrive',id:['wrong-version-binding','rollback-wrong-hyperdrive'].includes(scenario)?'c'.repeat(32):hyper},{name:'MAINTENANCE_QUEUE',type:'queue',queue_name:scenario==='rollback-wrong-queue'?'other-queue':queueName},{name:'MEMOIA_WRITES_ENABLED',type:'plain_text',text:scenario==='rollback-invalid-version'?'flase':scenario==='wrong-version-var'||rollback?'true':'false'},{name:'MAINTENANCE_ENABLED',type:'plain_text',text:'false'},...versionSecrets,...legacyRelayBindings,...unexpectedRelayBindings,...(uploadMetadata.bindings??[]).filter(b=>b.name==='SELF').map(b=>(scenario==='wrong-version-self'||(scenario==='post-cutover-self-drift'&&active===version))?{...b,service:'other-worker'}:b)],...(uploadMetadata.placement?{script:{placement:{mode:uploadMetadata.placement.mode,target:[{id:12,type:'region',region:scenario==='wrong-version-placement'?'aws:us-east-1':uploadMetadata.placement.region}]}}}:{}),script_runtime:{containers:[]}}};
    }
    else if(path===`${script}/deployments` && method==='GET'){
      if(scenario==='deployments-read-failed-after-patch' && patchedSettings) {res.writeHead(503);res.end();return;}
      result={deployments:[{id:'deployment',versions:[{version_id:active,percentage:100}]}]};
    }
    else if(path===`${script}/deployments` && method==='POST'){for await(const _ of req){} if(scenario!=='wrong-active-version') active=version;result={id:'deployment',versions:[{version_id:version,percentage:100}]};}
    else {res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({success:false,errors:[{code:10000,message:'unexpected fixture request'}]}));return;}
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({success:true,result,errors:[],messages:[]}));
  });
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  try{
    const origin=`http://127.0.0.1:${(server.address() as any).port}`;const config=resolve(dir,'wrangler.json');
    const override = scenario==='invalid-online-observability' ? {...defaultObservability,logs:undefined}
      : (scenario==='invalid-online-redaction'||testRouting) ? testObservability : undefined;
    const isTestStage = !online;
    const selfServices = isTestStage && scenario !== 'missing-self-config'
      ? { services: [{ binding: 'SELF', service: name, ...(scenario === 'self-with-entrypoint' ? { entrypoint: 'WorkerEntrypoint' } : {}) }] }
      : {};
    const declaredRequired = isTestStage && scenario !== 'missing-test-required-secret'
      ? ['ACCESS_TOKEN', 'OPENAI_API_KEY', 'INTERNAL_DISPATCH_SECRET']
      : ['ACCESS_TOKEN', 'OPENAI_API_KEY'];
    const legacyVpcConfig = scenario === 'configured-vpc-services'
      ? { vpc_services: [{ binding: 'OPENAI_RELAY', service_id: relayId }] }
      : {};
    const configText=JSON.stringify({main:resolve(worker,'src/index.ts'),...(scenario==='configured-public-route'?{routes:[{pattern:'memoia.example.com/*',zone_name:'example.com'}]}:{}),compatibility_date:'2026-10-30',compatibility_flags:['nodejs_compat'],workers_dev:false,preview_urls:false,observability:rollback?undefined:defaultObservability,rules:[{type:'Text',globs:['**/*.md'],fallthrough:true}],env:{[stage]:{name,observability:override,secrets:{required:declaredRequired},vars:{MEMOIA_WRITES_ENABLED:['invalid-write-enablement','rollback-invalid-current'].includes(scenario)?'flase':'false',MAINTENANCE_ENABLED:scenario==='invalid-maintenance-enablement'?'TRUE':'false',...(scenario==='configured-openai-relay-var'?{OPENAI_RELAY:'unexpected'}:{}),...(scenario==='configured-openai-transport'?{OPENAI_TRANSPORT:'vpc'}:{})},...(isTestStage?{placement:{region},...legacyVpcConfig,...selfServices}:{}),...(scenario==='rollback-missing-config'?{}:{hyperdrive:[{binding:'HYPERDRIVE',id:hyper}]}),queues:{producers:[{binding:'MAINTENANCE_QUEUE',queue:queueName}],consumers:[{queue:queueName,max_batch_size:1,max_concurrency:4,max_retries:3}]},triggers:{crons:['* * * * *','*/5 * * * *','0 0 * * *']}}}});await writeFile(config,configText);
    let releaseArgs=rollback?['rollback',stage,version]:['deploy',stage];
    if(online && !scenario.startsWith('invalid-online-')){
      const artifact=resolve(dir,'artifact'),bundle=resolve(artifact,'bundle'),empty=resolve(dir,'empty.env');await mkdir(artifact);await writeFile(empty,'',{mode:0o600});
      const built=spawnSync(resolve(worker,'node_modules/.bin/wrangler'),['deploy','--dry-run','--env','online','--config',config,'--outdir',bundle,'--no-x-provision','--env-file',empty],{cwd:worker,env:{PATH:process.env.PATH,HOME:process.env.HOME,CI:'true'},encoding:'utf8',timeout:30000});assert.equal(built.status,0,built.stderr);
      const hash=(x:Buffer|string)=>createHash('sha256').update(x).digest('hex');const files:Record<string,string>={};for(const file of (await readdir(bundle)).sort())files[file]=hash(await readFile(resolve(bundle,file)));
      const source=spawnSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).stdout.trim();const manifest=JSON.stringify({source,stage,wrangler:'4.155.0',config:hash(configText),files})+'\n';await writeFile(resolve(artifact,'manifest.json'),manifest);
      releaseArgs=['deploy',stage,artifact,hash(manifest),source];if(scenario==='tampered-artifact')await writeFile(resolve(bundle,'index.js'),'tampered');
    }
    const sentinel=resolve(dir,'unexpected-output.jsonl');await writeFile(resolve(dir,'.env'),`WRANGLER_OUTPUT_FILE_PATH=${sentinel}\n`);
    const fakeClock=scenario==='expired-before-upload'?'let n=0; const now=()=>++n<=8?0:900001;':'const now=Date.now;';
    const wrapper=resolve(dir,'runner.ts');await writeFile(wrapper,`import {release} from ${JSON.stringify(resolve(root,'deploy/release.ts'))}; ${fakeClock} release({now,args:${JSON.stringify(releaseArgs)},configPath:${JSON.stringify(config)},wranglerCwd:${JSON.stringify(dir)},apiBase:${JSON.stringify(origin)},wranglerEnv:{CLOUDFLARE_API_BASE_URL:${JSON.stringify(origin)},WRANGLER_SEND_METRICS:'false',WRANGLER_HIDE_BANNER:'true'}}).catch(e=>{console.error(e);process.exitCode=1});`);
    const testDispatchSecret = testRouting ? { INTERNAL_DISPATCH_SECRET: 'fixture-internal-dispatch-secret' } : {};
    const env: NodeJS.ProcessEnv = {
      PATH:process.env.PATH, HOME:process.env.HOME, TMPDIR:dir, CI:'true',
      CLOUDFLARE_API_TOKEN:'fixture-token', CLOUDFLARE_ACCOUNT_ID:account, UNRELATED_SECRET:'fixture-unrelated-secret',
      ...(!rollback ? {...requiredSecrets, ...testDispatchSecret, ADMIN_TOKEN:'  '} : {}),
      ...(['optional-secrets','wrong-secret-type','duplicate-secret','missing-version-secret'].includes(scenario) ? optionalSecrets : {}),
    };
    if (scenario === 'missing-access-token') delete env.ACCESS_TOKEN;
    if (scenario === 'missing-openai-key') env.OPENAI_API_KEY = '  ';
    if (scenario === 'missing-internal-dispatch-secret') env.INTERNAL_DISPATCH_SECRET = '  ';
    const invalidConfig: Record<string,string> = {
      'invalid-config-json':'{fixture-invalid-json}',
      'invalid-config-array':'["fixture-array-value"]',
      'invalid-config-null':'null',
    };
    if (scenario in invalidConfig) env.MEMOIA_CONFIG = invalidConfig[scenario];
    const result=await new Promise<{code:number|null,output:string}>((ok,fail)=>{const p=spawn(resolve(worker,'node_modules/.bin/tsx'),[wrapper],{cwd:root,env});let output='';p.stdout.on('data',x=>output+=x);p.stderr.on('data',x=>output+=x);p.on('error',fail);p.on('close',code=>ok({code,output}));});
    const deployWrites=[`POST ${script}/versions`,`POST ${script}/deployments`,`PATCH ${script}/script-settings`];
    assert.ok(!(await readdir(dir)).some(name => name.startsWith('memoia-release-')), 'release temporary directories were not removed');
    assert.doesNotMatch(result.output,/fixture-access-token|fixture-openai-key|fixture-internal-dispatch-secret|fixture-unrelated-secret|fixture-admin-token/);
    if (scenario === 'missing-access-token' || scenario === 'missing-openai-key' || scenario === 'missing-internal-dispatch-secret' || scenario in invalidConfig) {
      assert.notEqual(result.code,0);
      if (scenario in invalidConfig) {
        assert.match(result.output,/MEMOIA_CONFIG must be a JSON object/);
        assert.ok(!result.output.includes(invalidConfig[scenario]));
      } else {
        assert.match(result.output,scenario === 'missing-access-token'
          ? /Missing required Worker secrets: ACCESS_TOKEN\n/
          : scenario === 'missing-openai-key'
            ? /Missing required Worker secrets: OPENAI_API_KEY\n/
            : /Missing required Worker secrets: INTERNAL_DISPATCH_SECRET\n/);
      }
      assert.deepEqual(calls,[]);
    }
    else if (scenario === 'missing-self-config' || scenario === 'self-with-entrypoint') {
      assert.notEqual(result.code,0);
      assert.match(result.output,/SELF service binding/);
      assert.deepEqual(calls,[]);assert.deepEqual(writes,[]);
    }
    else if (scenario === 'configured-vpc-services' || scenario === 'configured-openai-relay-var' || scenario === 'configured-openai-transport') {
      assert.notEqual(result.code,0);
      assert.match(result.output,/without vpc_services, OPENAI_RELAY, or OPENAI_TRANSPORT/);
      assert.deepEqual(calls,[]);assert.deepEqual(writes,[]);
    }
    else if (scenario === 'missing-test-required-secret') {
      assert.notEqual(result.code,0);
      assert.match(result.output,/Required Worker secrets must be declared/);
      assert.deepEqual(calls,[]);assert.deepEqual(writes,[]);
    }
    else if(scenario.startsWith('invalid-')) {
      assert.notEqual(result.code,0);
      assert.match(result.output,scenario==='invalid-online-redaction'?/Online requires observability\.redact_query_string=true/
        :scenario==='invalid-online-observability'?/Missing or invalid observability\.logs\.enabled/
        :/(?:MEMOIA_WRITES_ENABLED|MAINTENANCE_ENABLED) must be true or false/);
      assert.deepEqual(calls,[]);assert.deepEqual(writes,[]);
    }
    else if(['success','documented-consumer-owner','online-artifact','optional-secrets'].includes(scenario)) {
      assert.equal(result.code,0,`${calls.join('\n')}\n${result.output}`);
      assert.equal(active,version);
      assert.equal(readActiveVersion,version);
      assert.deepEqual(patchedSettings?.observability,online?defaultObservability:testObservability);
      assert.equal(leaked,false);
      await assert.rejects(access(sentinel));
      assert.deepEqual(writes,deployWrites);
      const expectedSecrets = {
        ...requiredSecrets,
        ...testDispatchSecret,
        ...(scenario === 'optional-secrets' ? optionalSecrets : {}),
      };
      const uploadedSecrets = (uploadMetadata.bindings ?? []).filter(binding => binding.type === 'secret_text');
      assert.deepEqual(Object.fromEntries(uploadedSecrets.map(({name,text}) => [name,text])), expectedSecrets);
      if (scenario === 'optional-secrets') {
        assert.deepEqual(secretsFile, { payload: expectedSecrets, mode: 0o600, directoryMode: 0o700 });
      }
    }
    else if(scenario==='deployments-read-failed-after-patch') {
      assert.notEqual(result.code,0);
      assert.equal(active,version);
      assert.equal(readActiveVersion,undefined);
      assert.deepEqual(writes,deployWrites);
      assert.deepEqual(calls.filter(call => call.includes(`${script}/`)).slice(-2),[
        `PATCH ${script}/script-settings`,`GET ${script}/deployments`,
      ]);
      assert.match(result.output,new RegExp(`Candidate Worker version ${version}\\. Active Worker version is unverified`));
      assert.match(result.output,/Cloudflare GET .*\/deployments failed \(503\)/);
      assert.match(result.output,/Wrangler failed \(1\)/);
      assert.match(result.output,/fixture settings write failure/);
      assert.match(result.output,/Check the active version with GET .*\/deployments first\. Then GET .*\/script-settings.*non-versioned.*restore.*read them back/);
      assert.doesNotMatch(result.output,/Active Worker version verified|after activating Worker version/);
    }
    else if(scenario.startsWith('script-settings-')) {
      assert.notEqual(result.code,0);
      assert.equal(readActiveVersion,version);
      assert.match(result.output,new RegExp(`Active Worker version ${version}`));
      assert.match(result.output,/script-settings are non-versioned.*Rolling back.*will not restore.*Explicitly repair.*read them back/);
      if(scenario==='script-settings-read-failed') assert.match(result.output,/Could not read back script-settings observability.*actual unavailable/);
      else assert.match(result.output,/observability\.redact_query_string \(expected false, actual true\)/);
      if(scenario==='script-settings-mismatch') {
        assert.match(result.output,/observability\.logs\.persist \(expected true, actual false\)/);
        assert.match(result.output,/observability\.traces\.enabled \(expected true, actual missing\)/);
      }
      assert.deepEqual(writes,deployWrites);
    }
    else if(scenario==='rollback-success' || scenario==='rollback-legacy-relay-with-self' || scenario==='rollback-legacy-without-self' || scenario==='rollback-invalid-current') {assert.equal(result.code,0,`${calls.join('\n')}\n${result.output}`);assert.equal(active,version);assert.equal(readActiveVersion,undefined);assert.deepEqual(writes,[`POST ${script}/deployments`]);}
    else if(scenario==='rollback-invalid-version') {assert.notEqual(result.code,0);assert.match(result.output,/Uploaded version binding mismatch: MEMOIA_WRITES_ENABLED/);assert.deepEqual(writes,[]);}
    else if(scenario==='rollback-missing-secret') {assert.notEqual(result.code,0);assert.match(result.output,/Uploaded version binding mismatch: ACCESS_TOKEN/);assert.deepEqual(writes,[]);}
    else if(scenario==='wrong-active-version') {assert.notEqual(result.code,0);assert.match(result.output,/Active version differs/);assert.equal(readActiveVersion,undefined);assert.deepEqual(writes,deployWrites);}
    else if(scenario==='consumer-owner-drift') {assert.notEqual(result.code,0);assert.match(result.output,/Queue consumer changed during publication/);assert.deepEqual(writes,deployWrites);}
    else if(scenario==='wrong-version-binding' || scenario==='wrong-version-var' || scenario==='wrong-version-self') {assert.notEqual(result.code,0);assert.match(result.output,/Uploaded version binding mismatch/);assert.deepEqual(writes,[`POST ${script}/versions`]);}
    else if(['unexpected-version-relay','unexpected-version-vpc-service','unexpected-version-transport'].includes(scenario)) {assert.notEqual(result.code,0);assert.match(result.output,/must not contain removed relay bindings/);assert.deepEqual(writes,[`POST ${script}/versions`]);}
    else if(scenario==='post-cutover-relay-drift') {assert.notEqual(result.code,0);assert.match(result.output,/must not contain removed relay bindings/);assert.deepEqual(writes,deployWrites);}
    else if(scenario==='post-cutover-self-drift') {assert.notEqual(result.code,0);assert.match(result.output,/Uploaded version binding mismatch: SELF/);assert.deepEqual(writes,deployWrites);}
    else if(['wrong-secret-type','duplicate-secret','missing-version-secret'].includes(scenario)) {assert.notEqual(result.code,0);assert.match(result.output,/Uploaded version binding mismatch: ADMIN_TOKEN/);assert.deepEqual(writes,[`POST ${script}/versions`]);}
    else if(scenario==='wrong-version-placement') {assert.notEqual(result.code,0);assert.match(result.output,/Uploaded version placement differs/);assert.deepEqual(writes,[`POST ${script}/versions`]);}
    else {assert.notEqual(result.code,0);assert.deepEqual(writes,[]);if(scenario==='expired-before-upload')assert.match(result.output,/deadline exceeded/);}
  }finally{server.close();await rm(dir,{recursive:true,force:true});}
});
