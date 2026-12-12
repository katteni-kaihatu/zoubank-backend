const test = require('node:test');
const assert = require('node:assert/strict');
const {parseRecipient} = require('../dist/user/recipient');
const {resolveMisskeyIdentity} = require('../dist/user/misskey-recipient');
const authId = '82d3b871-1b3a-4b4f-9301-a034b7f3e640';
const accountId = 'clutquy1h0000ksgzx044gwav';
const origin = 'http://127.0.0.1:53450';

test('recognizes pasted branch-number pairs without changing branch spelling', () => {
  for (const text of ['本店 / 1234567',' 本店／１２３４５６７ ', '本店\n1234567', '本店\t1234567']) {
    assert.deepEqual(parseRecipient(text),{kind:'address',branchName:'本店',accountNumber:'1234567'});
  }
  assert.equal(parseRecipient('Ａ支店 / 1234567').branchName,'Ａ支店');
});
test('distinguishes Auth UUIDs, wallet IDs and legacy Resonite IDs', () => {
  assert.deepEqual(parseRecipient(authId.toUpperCase()),{kind:'kokoauth',id:authId});
  assert.deepEqual(parseRecipient(`koko_${authId}`),{kind:'kokoauth',id:authId});
  assert.deepEqual(parseRecipient(`KOKO_${authId.toUpperCase()}`),{kind:'kokoauth',id:authId});
  assert.deepEqual(parseRecipient(accountId),{kind:'account',id:accountId});
  assert.deepEqual(parseRecipient('U-example'),{kind:'resonite',id:'U-example'});
  assert.deepEqual(parseRecipient(`account:${authId}`),{kind:'account',id:authId});
});
test('accepts stable and old bank receive links, without fetching URLs', () => {
  assert.deepEqual(parseRecipient(`${origin}/send?account=${accountId}`,origin),{kind:'account',id:accountId});
  assert.deepEqual(parseRecipient(`https://zoubank.resonite.love/send?sendTo=${authId}`),{kind:'kokoauth',id:authId});
  assert.deepEqual(parseRecipient('https://zoubank.resonite.love/send?branchName=%E6%9C%AC%E5%BA%97&accountNumber=1234567&amount=10&memo=hello'),{kind:'address',branchName:'本店',accountNumber:'1234567'});
});

test('recognizes domain-qualified Misskey usernames without relaxing branch-name validation', () => {
  for (const input of ['@Kokoa@MISSKEY.GRID-SPACE.IO', 'kokoa@misskey.grid-space.io'])
    assert.deepEqual(parseRecipient(input),{kind:'misskey',username:'kokoa',host:'misskey.grid-space.io'});
  assert.throws(()=>parseRecipient('@ここあ支店 / 1234567'),{status:400});
  assert.deepEqual(parseRecipient('https://zoubank.resonite.love/send?sendTo=%40kokoa%40misskey.grid-space.io'),{kind:'misskey',username:'kokoa',host:'misskey.grid-space.io'});
  for (const input of ['@kokoa', '@kokoa@', '@kokoa@https://misskey.grid-space.io', '@kokoa@misskey.grid-space.io/path', '@kokoa@127.1', '@kokoa@localhost:99999', '@kokoa@-invalid.example', '@kokoa@host..example', '@kokoa@host.example.', '@a@b@c'])
    assert.throws(()=>parseRecipient(input),{status:400},input);
});

test('looks up local usernames on trusted servers, then the verified Auth identity', async () => {
  for (const host of ['misskey.grid-space.io','misskey.resonite.love']) {
    const calls=[];
    const request=async (url,options)=>{
      calls.push([new URL(url),options]);
      return Response.json(calls.length===1?{id:'verifiedID',username:'Kokoa',host:null}:{success:true,data:{id:authId,resoniteUserId:'U-owner'}});
    };
    assert.deepEqual(await resolveMisskeyIdentity(parseRecipient(`@kokoa@${host}`),request,{}),{id:authId,resoniteUserId:'U-owner'});
    assert.equal(calls[0][0].origin,`https://${host}`);
    assert.deepEqual(JSON.parse(calls[0][1].body),{username:'kokoa',host:null});
    assert.equal(calls[1][0].origin,'https://auth.resonite.love');
    assert.equal(calls[1][0].searchParams.get('misskeyId'),'verifiedID');
    assert.equal(calls[1][0].searchParams.get('misskeyHost'),`https://${host}`);
    for(const [,options] of calls){assert.equal(options.redirect,'error');assert(options.signal instanceof AbortSignal);}
  }
});

test('does not query arbitrary or production loopback hosts; local origin requires both development flags', async () => {
  let calls=0; const request=async()=>{calls++;throw new Error('must not query');};
  for (const [address,env] of [
    ['@kokoa@evil.example',{}], ['@tester@localhost:3210',{}],
    ['@tester@localhost:3210',{LOCAL_DEV_MODE:'1',NODE_ENV:'production'}],
    ['@tester@localhost:3210',{NODE_ENV:'development'}],
  ]) await assert.rejects(resolveMisskeyIdentity(parseRecipient(address),request,env),{status:400});
  assert.equal(calls,0);
  const seen=[];
  const local=async (url)=>{seen.push(new URL(url));return Response.json(seen.length===1?{id:'localID',username:'tester',host:null}:{success:true,data:{id:authId}});};
  assert.equal((await resolveMisskeyIdentity(parseRecipient('@tester@localhost:3210'),local,{LOCAL_DEV_MODE:'1',NODE_ENV:'development',AUTH_PUBLIC_KEY_URL:'http://127.0.0.1:53440/api/publickey'})).id,authId);
  assert.equal(seen[0].origin,'http://localhost:3210'); assert.equal(seen[1].origin,'http://127.0.0.1:53440');
});

test('rejects missing, remote, suspended and mismatched Misskey users before asking Auth', async () => {
  for(const response of [new Response('{}',{status:404}),Response.json({id:'id',username:'kokoa',host:'other.example'}),Response.json({id:'id',username:'other',host:null}),Response.json({id:'id',username:'kokoa',host:null,isSuspended:true})]) {
    let calls=0;
    await assert.rejects(resolveMisskeyIdentity(parseRecipient('@kokoa@misskey.grid-space.io'),async()=>{calls++;return response;},{}),{status:404});
    assert.equal(calls,1);
  }
});

test('distinguishes unlinked identities from transient failures and never forwards upstream messages', async () => {
  const target=parseRecipient('@kokoa@misskey.grid-space.io');
  for(const [body,status] of [[{success:false},404],[{success:true,data:{id:authId,registrationPending:true}},404],[{success:true,data:{id:'invalid'}},503],[{success:'true'},503]]) {
    let calls=0;
    await assert.rejects(resolveMisskeyIdentity(target,async()=>Response.json(++calls===1?{id:'id',username:'kokoa',host:null}:body),{}),{status});
  }
  await assert.rejects(resolveMisskeyIdentity(target,async()=>{throw new Error('private upstream detail');},{}),error=>error.status===503&&!error.message.includes('private'));
});
test('rejects ambiguous, untrusted and incomplete pasted recipients', () => {
  const invalid = ['', '1234567', '本店 / 123456', '本店 / 12345678', 'U-', 'test\u202e-id', 'test\u0000-id',
    `https://evil.example/send?account=${accountId}`,
    `https://user@zoubank.resonite.love/send?account=${accountId}`,
    `https://zoubank.resonite.love/other?account=${accountId}`,
    `https://zoubank.resonite.love/send?account=${accountId}&account=${accountId}`,
    `https://zoubank.resonite.love/send?account=${accountId}&sendTo=${accountId}`,
    'https://zoubank.resonite.love/send?branchName=本店',
    `https://zoubank.resonite.love/send?account=${accountId}#hidden`,
    'koko_', 'koko_not-a-uuid', `koko_koko_${authId}`,
  ];
  for (const text of invalid) assert.throws(()=>parseRecipient(text,origin),{status:400},text);
});
