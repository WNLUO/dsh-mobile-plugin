// 2026-12-13：公用中转保底线路的 Ed25519 验签公钥，与线路清单下载同一把钥匙。
// 权威格式是 raw 32 字节 base64（App 的 lines-key.ts 同名常量）；验签侧同时兼容 44 字节 SPKI DER。
// 四边契约见 docs/public-relay.md；这个文件是公钥的唯一来源，别在别处另写一份。
// CommonJS：本目录的 package.json 把 .js 定为 commonjs，manifest.cjs 直接 require，不依赖 require(esm)。
'use strict';

/** raw 32 字节 Ed25519 公钥的 base64。 */
const PUBLIC_RELAY_PUBLIC_KEY = 'AePLlleE3RPPbOUqjDj6627h/60ezWyLZsK3K3cT1JQ=';

module.exports = { PUBLIC_RELAY_PUBLIC_KEY };
