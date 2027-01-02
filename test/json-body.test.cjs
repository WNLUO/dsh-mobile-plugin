'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { readJsonBody } = require('../lib/shared/http-util.js');

test('readJsonBody 在任意字节处分片都能还原中文和 emoji', async () => {
  const body = { text: '中文🚀' };
  const bytes = Buffer.from(JSON.stringify(body));
  for (let i = 1; i < bytes.length; i++) {
    const req = Readable.from([bytes.subarray(0, i), bytes.subarray(i)]);
    assert.deepEqual(await readJsonBody(req, bytes.length), body, `分片位置 ${i}`);
  }
});

test('readJsonBody 能拼接字符串分片并还原中文和 emoji', async () => {
  const req = Readable.from(['{"text":"中', '文🚀', '"}']);
  assert.deepEqual(await readJsonBody(req), { text: '中文🚀' });
});

test('readJsonBody 按 UTF-8 字节累计请求大小，超出一字节就拒绝', async () => {
  const bytes = Buffer.from('{"text":"中文"}');
  const req = Readable.from([bytes.subarray(0, -1), bytes.subarray(-1)]);
  assert.equal(await readJsonBody(req, bytes.length - 1), null);
});
