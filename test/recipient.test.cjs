const test = require('node:test');
const assert = require('node:assert/strict');
const {parseRecipient} = require('../dist/user/recipient');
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
