import { test } from "node:test";
import assert from "node:assert/strict";
import { findInboundTraceEvidence, findTraceEvidence, projectTraceTimeline } from "../src/trace-query.js";
import { emitStructuredLog } from "../src/telemetry.js";
import type { Sql } from "../src/db.js";

test("inbound lookup requires the exact trace and parent and an authorized origin", async () => {
  const operation = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", trace = "1".repeat(32), parent = "2".repeat(16);
  const localSpan = "3".repeat(16);
  const calls: unknown[][] = [];
  const sql = { async query(_text: string, values: unknown[]) {
    calls.push(values);
    return { rows: values[0] === "authorized" && values[3] === localSpan ? [{ task_id: operation, generation: "origin:0" }] : [], rowCount: 1 };
  } } as unknown as Sql;
  const logs = [{ event: "http_request_complete", app_trace_id: trace, app_parent_span_id: parent,
    app_span_id: localSpan, operation_id: operation },
  { event: "http_request_complete", app_trace_id: trace, app_parent_span_id: "4".repeat(16),
    app_span_id: "5".repeat(16), operation_id: operation }];
  const scope = { userId: "authorized", projectId: "project" };
  assert.equal((await findInboundTraceEvidence(sql, scope, logs, trace, parent)).length, 1);
  assert.deepEqual(calls[0], ["authorized", "project", trace, localSpan, operation]);
  assert.deepEqual(calls[1], ["authorized", "project", trace, localSpan, null, null, null, null]);
  assert.equal((await findInboundTraceEvidence(sql, { ...scope, userId: "other" }, logs, trace, parent)).length, 0);
  assert.equal((await findInboundTraceEvidence(sql, scope, logs, trace, "6".repeat(16))).length, 0);
});

test("bounded keyset pages retain an origin on the second page and expose continuation", async () => {
  const operation = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", trace = "1".repeat(32), parent = "2".repeat(16), span = "3".repeat(16);
  const rows = Array.from({length: 105}, (_, i) => ({ task_id: operation, generation: i === 104 ? "origin:0" : `fact:${String(i).padStart(3,"0")}`,
    source_ref: "source", parent_span_id: span }));
  const db = { async query(_sql: string, values: any[]) {
    const last = values[5], start = last === null ? 0 : rows.findIndex((r) => r.generation === last) + 1;
    return { rows: rows.slice(start, start + 101), rowCount: Math.min(101, rows.length-start) };
  } } as unknown as Sql;
  const logs = [{ event: "http_request_complete", app_trace_id: trace, app_parent_span_id: parent, app_span_id: span, operation_id: operation }];
  const evidence = await findInboundTraceEvidence(db, {userId:"u",projectId:"p"}, logs, trace, parent);
  assert.equal(evidence.length, 1); assert.equal(evidence[0].rows.length, 105); assert.equal(evidence[0].truncated, false);
  const limited = { async query(_sql: string, values: any[]) { const index = values[5] === null ? 0 : Number(values[5]) + 1;
    return { rows: Array.from({length: 101}, (_, i) => ({ task_id: operation, generation: String(index+i), source_ref: "x", parent_span_id: span })) }; } } as unknown as Sql;
  const result = await findTraceEvidence(limited, {userId:"u",projectId:"p"}, trace, span);
  assert.equal(result.rows.length, 1000); assert.equal(result.truncated, true); assert.equal(result.nextCursor?.generation, "999");
});

test("projection uses real claim identities once, without inventing attempts from current state", async () => {
  const task = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", opA = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const transport = "1".repeat(32), span = "2".repeat(16), parent = "3".repeat(16);
  const input = { event: "http_request_complete", app_trace_id: transport, app_parent_span_id: parent,
    app_span_id: span, operation_id: opA, occurred_at_ms: 1 };
  const db = { async query() { return { rows: [
    { task_id: opA, generation: "origin:0", source_ref: opA, created_at: new Date(1) },
    { task_id: task, generation: "fact:0", source_ref: "a", created_at: new Date(2), task_status: "succeeded",
      kind: "fact_flush", current_generation: "fact:0", result_code: "COMPLETED", result_fact_count: 1, run_attempts: 5, first_started_at: new Date(2) },
  ], rowCount: 2 }; } } as unknown as Sql;
  const claim = { event: "task_claimed", operation_id: task, attempt_id: "actual-attempt", attempt: 3,
    app_trace_id: "4".repeat(32), app_span_id: "4".repeat(16), occurred_at_ms: 3 };
  const restore = { event: "task_trace_restored", operation_id: task, attempt_id: "actual-attempt",
    app_trace_id: "5".repeat(32), app_span_id: "5".repeat(16), occurred_at_ms: 4,
    snapshot_generation: "fact:0", snapshot_refs: ["a"], snapshot_ref_count: 1, source_status: "complete", link_count: 1 };
  const result = await projectTraceTimeline(db, { userId: "u", projectId: "p" }, { environment: "test", userId: "u",
    transportTraceId: transport, sources: [{ traceId: "a".repeat(32), inputRef: "a", parentSpanId: parent }],
    logs: [input, claim, claim, restore] });
  const claims = result.filter((event) => event.type === "claim");
  assert.equal(claims.length, 1); assert.equal(claims[0].attempt, 3);
  assert.equal(claims[0].traceId, "4".repeat(32)); assert.equal(claims[0].appSpanId, "4".repeat(16));
  const restored = result.find((event) => event.outcome === "trace_restored")!;
  assert.equal(restored.traceId, "5".repeat(32)); assert.equal(restored.appSpanId, "5".repeat(16));
  assert.equal(restored.attemptId, claims[0].attemptId);
  for (const event of result.filter((event) => event.outcome === "source_link")) assert.equal(event.status, undefined);
  assert.ok(!result.some((event) => event.outcome === "status_observed"));
  assert.equal(result.filter((event) => event.type === "receipt").length, 0);
  assert.ok(result.some((event) => event.type === "gap" && event.reason === "missing_claim_log" && event.observedClaims === undefined));
});

test("attempt sources follow verified execution generation and members, with missing snapshots explicit", async () => {
  const task="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", oa="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", ob="cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const transport="1".repeat(32), spans=["2".repeat(16),"3".repeat(16)], parents=["4".repeat(16),"5".repeat(16)];
  const db={async query(_q:string,v:any[]) {
    const a=v[3]===spans[0], op=a?oa:ob;
    if (v.length===5) return {rows:v[4]===op?[{ok:1}]:[]};
    return {rows:[{task_id:op,generation:"origin:0",source_ref:op,created_at:new Date(1)},
      {task_id:task,generation:"fact:0",source_ref:a?"a:1":"b:1",created_at:new Date(2),run_attempts:2},
      ...(!a?[{task_id:task,generation:"fact:1",source_ref:"b:2",created_at:new Date(3),run_attempts:2}]:[])]};
  }} as unknown as Sql;
  const logs:any[]=[...spans.map((s,i)=>({event:"http_request_complete",app_trace_id:transport,app_parent_span_id:parents[i],app_span_id:s,operation_id:i?ob:oa,occurred_at_ms:1}))];
  for(const [i,gen,refs] of [[1,"fact:0",["a:1","b:1"]],[2,"fact:1",["b:2"]]] as const) {
    logs.push({event:"task_claimed",operation_id:task,attempt_id:`try-${i}`,attempt:i,app_trace_id:transport,app_span_id:spans[0],occurred_at_ms:i*10});
    logs.push({event:"task_trace_restored",operation_id:task,attempt_id:`try-${i}`,snapshot_generation:gen,snapshot_refs:refs,snapshot_ref_count:refs.length,source_status:"complete",link_count:2,app_trace_id:transport,app_span_id:spans[1],occurred_at_ms:i*10+1});
  }
  const result=await projectTraceTimeline(db,{userId:"u",projectId:"p"},{environment:"test",userId:"alias",transportTraceId:transport,
    sources:[{traceId:"a".repeat(32),inputRef:"A",parentSpanId:parents[0]},{traceId:"b".repeat(32),inputRef:"B",parentSpanId:parents[1]}],logs});
  const claims=result.filter(x=>x.type==="claim");
  assert.deepEqual(claims.map(x=>x.sources.map((s:any)=>s.inputRef)),[["A","B"],["B"]]);
  assert.deepEqual(claims.map(x=>x.executionGeneration),["fact:0","fact:1"]);
  assert.ok(!result.some(x=>x.reason==="missing_claim_log"));
  logs.push({event:"fact_flush_committed",operation_id:task,attempt_id:"try-1",committed_generation:"fact:1",
    app_trace_id:transport,app_span_id:spans[1],occurred_at_ms:19,outcome:"completed"});
  const changed=await projectTraceTimeline(db,{userId:"u",projectId:"p"},{environment:"test",userId:"alias",transportTraceId:transport,
    sources:[{traceId:"a".repeat(32),inputRef:"A",parentSpanId:parents[0]}],logs});
  assert.ok(changed.some(x=>x.reason==="committed_generation_changed" && x.attemptId==="try-1"));
  assert.ok(!changed.some(x=>x.type==="receipt" && x.attemptId==="try-1"));
  const missing=await projectTraceTimeline(db,{userId:"u",projectId:"p"},{environment:"test",userId:"alias",transportTraceId:transport,
    sources:[{traceId:"a".repeat(32),inputRef:"A",parentSpanId:parents[0]}],logs:logs.filter(x=>x.attempt_id!=="try-1"||x.event!=="task_trace_restored")});
  assert.ok(missing.some(x=>x.reason==="missing_execution_snapshot" && x.attemptId===undefined));
  assert.ok(!missing.some(x=>x.type==="claim" && x.attemptId==="try-2"));
});

test("maintenance settlement distinguishes no write, prior publication and unverified new publication", async () => {
  const task="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", op="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const trace="1".repeat(32), span="2".repeat(16), parent="3".repeat(16), sourceRef="1:cccccccc-cccc-4ccc-8ccc-cccccccccccc:dddddddd-dddd-4ddd-8ddd-dddddddddddd:1";
  const db={async query(_sql:string,v:any[]){return {rows:v.length===5?[{ok:1}]:[
    {task_id:op,generation:"origin:0",source_ref:op,created_at:new Date(1)},
    {task_id:task,generation:"maint:0",source_ref:sourceRef,created_at:new Date(2),run_attempts:1}]};}} as unknown as Sql;
  for(const publication of ["no_changes","previously_published","published"]){
    const common={operation_id:task,attempt_id:"once",app_trace_id:trace,app_span_id:span};
    const logs=[{event:"http_request_complete",operation_id:op,app_trace_id:trace,app_parent_span_id:parent,app_span_id:span,occurred_at_ms:1},
      {...common,event:"task_claimed",attempt:1,occurred_at_ms:2},
      {...common,event:"task_trace_restored",snapshot_generation:"maint:0",snapshot_refs:[sourceRef],snapshot_ref_count:1,source_status:"complete",link_count:0,occurred_at_ms:3},
      {...common,event:"maintenance_commit",publication_status:publication,occurred_at_ms:4}];
    const events=await projectTraceTimeline(db,{userId:"u",projectId:"p"},{environment:"test",userId:"alias",transportTraceId:trace,
      sources:[{traceId:"a".repeat(32),inputRef:"A",parentSpanId:parent}],logs});
    assert.equal(events.find(x=>x.outcome==="settled")?.publicationStatus,publication);
    assert.equal(events.some(x=>x.reason==="missing_committed_members"),publication==="published");
    assert.equal(events.some(x=>x.type==="receipt"),false);
  }
});

test("incomplete attempts never disclose cross-generation details or task-wide counts", async (t) => {
  const task="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", oa="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", ob="cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const trace="1".repeat(32), spans=["2".repeat(16),"3".repeat(16)], parents=["4".repeat(16),"5".repeat(16)];
  const sources=parents.map((parentSpanId,i)=>({traceId:(i?"b":"a").repeat(32),inputRef:i?"B":"A",parentSpanId}));
  const db={async query(_sql:string,v:any[]){const a=v[3]===spans[0], op=a?oa:ob; return {rows:v.length===5?[{ok:1}]:[
    {task_id:op,generation:"origin:0",source_ref:op,created_at:new Date(1)},
    {task_id:task,generation:"fact:0",source_ref:a?"a:1":"b:1",created_at:new Date(2),run_attempts:2},
    ...(!a?[{task_id:task,generation:"fact:1",source_ref:"b:2",created_at:new Date(3),run_attempts:2}]:[])]};}} as unknown as Sql;
  const inputs=spans.map((span,i)=>({event:"http_request_complete",operation_id:i?ob:oa,app_trace_id:trace,app_span_id:span,app_parent_span_id:parents[i],occurred_at_ms:1}));
  const claim=(n:number)=>({event:"task_claimed",operation_id:task,attempt_id:`try-${n}`,attempt:n,app_trace_id:trace,app_span_id:spans[n-1],occurred_at_ms:n*10});
  const snapshot=(n:number,refs:string[],state="complete")=>({event:"task_trace_restored",operation_id:task,attempt_id:`try-${n}`,snapshot_generation:`fact:${n-1}`,
    snapshot_refs:refs,snapshot_ref_count:refs.length,source_status:state,link_count:refs.length,app_trace_id:trace,app_span_id:spans[n-1],occurred_at_ms:n*10+1});
  const settled=(n:number)=>({event:"task_attempt_settled",operation_id:task,attempt_id:`try-${n}`,attempt:n,outcome:"retry_wait",app_trace_id:trace,app_span_id:spans[n-1],occurred_at_ms:n*10+2});
  const base:any[]=[...inputs,claim(1),snapshot(1,["a:1","b:1"]),settled(1),claim(2),snapshot(2,["b:2"]),settled(2)];
  const run=(logs:any[], selected=sources)=>projectTraceTimeline(db,{userId:"u",projectId:"p"},{environment:"test",userId:"alias",transportTraceId:trace,sources:selected,logs});
  for(const reason of ["source_read_failed","input_changed","missing_execution_snapshot"]){
    const logs=base.filter(x=>!(x.event==="task_trace_restored"&&x.attempt_id==="try-2"));
    if(reason!=="missing_execution_snapshot") logs.push({...snapshot(2,[]),snapshot_generation:undefined,snapshot_refs:undefined,reason,source_status:"incomplete"} as any);
    const both=await run(logs); const a=await run(logs,[sources[0]]); const b=await run(logs,[sources[1]]);
    for(const result of [both,a,b]) {
      assert.ok(result.some(x=>x.type==="gap"&&x.reason===reason));
      assert.ok(!result.some(x=>x.attemptId==="try-2"));
      for(const gap of result.filter(x=>x.type==="gap"&&x.reason===reason))
        assert.deepEqual(Object.keys(gap).sort(),["environment","project","reason","traceId","type","userId"]);
      assert.ok(result.every(x=>x.step===undefined));
    }
  }
  const incomplete=base.map(x=>x.event==="task_trace_restored"&&x.attempt_id==="try-2"?{...x,snapshot_refs:[],snapshot_ref_count:0,source_status:"incomplete"}:x);
  assert.ok((await run(incomplete,[sources[0]])).some(x=>x.reason==="missing_source"&&x.taskId===undefined));
  const excluded=base.map(x=>x.event==="task_trace_restored"&&x.attempt_id==="try-2"?{...x,snapshot_refs:[],snapshot_ref_count:0}:x);
  assert.ok(!(await run(excluded,[sources[0]])).some(x=>x.attemptId==="try-2"));
  assert.ok((await run(excluded,[sources[0]])).some(x=>x.reason==="missing_source"&&x.taskId===undefined));
  const missingClaim=base.filter(x=>!(x.event==="task_claimed"&&x.attempt_id==="try-1"));
  const bCounts=(await run(missingClaim,[sources[1]])).find(x=>x.reason==="missing_claim_log");
  assert.equal(bCounts?.observedClaims,1); assert.equal(bCounts?.recordedAttempts,2);
  const aCounts=(await run(missingClaim,[sources[0]])).find(x=>x.reason==="missing_claim_log");
  assert.equal(aCounts?.observedClaims,undefined); assert.equal(aCounts?.recordedAttempts,undefined); assert.equal(aCounts?.taskId,undefined);
  const missingBClaim=base.filter(x=>!(x.event==="task_claimed"&&x.attempt_id==="try-2"));
  assert.ok(!(await run(missingBClaim,[sources[0]])).some(x=>x.reason==="missing_claim_log"));
  const missingWhole=base.filter(x=>!("attempt_id" in x && x.attempt_id==="try-2"));
  const gap=(await run(missingWhole,[sources[1]])).find(x=>x.reason==="missing_claim_log");
  assert.equal(gap?.recordedAttempts,undefined); assert.equal(gap?.taskId,undefined);
  const equalTime=[...inputs,settled(1),snapshot(1,["a:1","b:1"]),claim(1)]
    .map(item=>"attempt_id" in item?{...item,occurred_at_ms:100}:item);
  const ordered=await run(equalTime,[sources[1]]);
  assert.deepEqual(ordered.filter(x=>x.attemptId==="try-1").map(x=>x.type==="claim"?"claim":x.outcome),
    ["claim","trace_restored","retry_wait"]);
  const original=snapshot(1,["a:1","b:1"]);
  const fragments=[{...original,part_index:1,part_count:2,snapshot_refs:["a:1"]},{...original,part_index:2,part_count:2,snapshot_refs:["b:1"]}];
  const split=base.flatMap(x=>x===base[3]?fragments:[x]);
  assert.ok((await run(split,[sources[0]])).some(x=>x.type==="claim"&&x.attemptId==="try-1"));
  const tailMissing=split.filter(x=>!("part_index" in x&&x.part_index===2));
  const tail=await run(tailMissing,[sources[0]]);
  assert.ok(!tail.some(x=>x.attemptId==="try-1")); assert.ok(tail.some(x=>x.reason==="missing_execution_snapshot"));
  const wrongCount=base.map(x=>x.event==="task_trace_restored"&&x.attempt_id==="try-1"?{...x,snapshot_ref_count:3}:x);
  assert.ok(!(await run(wrongCount,[sources[0]])).some(x=>x.attemptId==="try-1"));
  const captured:any[]=[]; t.mock.method(console,"info",(line:string)=>captured.push(JSON.parse(line)));
  const many=["a:1",...Array.from({length:398},(_,i)=>`fixture-${String(i).padStart(4,"0")}-${"x".repeat(55)}`),"b:1"];
  emitStructuredLog({...snapshot(1,many),snapshot_ref_count:many.length});
  assert.ok(captured.length>1); assert.ok(captured.every(part=>part.attempt_id==="try-1"));
  const actualSplit=base.flatMap(x=>x===base[3]?captured:[x]);
  assert.ok((await run(actualSplit,[sources[0]])).some(x=>x.type==="claim"&&x.attemptId==="try-1"));
  const lostTail=actualSplit.filter(x=>!(x.event==="task_trace_restored"&&x.attempt_id==="try-1"&&x.part_index===captured.length));
  assert.ok(!(await run(lostTail,[sources[0]])).some(x=>x.attemptId==="try-1"));
  captured.length=0;
  const tooMany=Array.from({length:2100},(_,i)=>`member-${i}`);
  emitStructuredLog({...snapshot(1,tooMany),snapshot_ref_count:tooMany.length});
  assert.equal(captured.length,1); assert.equal(captured[0].truncated_for_log_budget,true);
  assert.ok(!(await run(base.flatMap(x=>x===base[3]?captured:[x]),[sources[0]])).some(x=>x.attemptId==="try-1"));
});
