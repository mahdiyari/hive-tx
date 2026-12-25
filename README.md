# hive-tx

![hive-tx: Lightweight TypeScript SDK for Hive](docs/assets/cover.png)

[![npm version](https://badge.fury.io/js/hive-tx.svg)](https://www.npmjs.com/package/hive-tx)
[![npm downloads](https://img.shields.io/npm/dm/hive-tx.svg)](https://www.npmjs.com/package/hive-tx)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://github.com/mahdiyari/hive-tx/blob/master/LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-7-blue.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-green.svg)](https://nodejs.org/)
[![Bundlejs](https://deno.bundlejs.com/badge?q=hive-tx@latest)](https://bundlejs.com/?q=hive-tx@latest)

Lightweight TypeScript SDK for the Hive blockchain. No runtime dependencies. Works in Node.js, browsers, workers, and serverless runtimes.

- Build, sign, and broadcast transactions, typed per operation
- JSON-RPC with automatic node failover, batch requests, and quorum calls that cross-check nodes
- Typed REST APIs: balance, hafah, hafbe, hivemind, and more
- Gap-free streams of blocks, block numbers, and operations (virtual included)
- Helpers for voting power, mana, RC, Hive Power, vote value, APR, account value, and reputation
- Builders for follow, mute, reblog, community, RC delegation, and comment options with beneficiaries; permlinks; account keys
- App authority checks and grants, and login signature verification (Hive Keychain, Hivesigner)
- Keys, signatures, and encrypted memos (by public key or account name)

## Install

Node.js 22 or later. ESM and CommonJS builds are included.

```bash
npm install hive-tx
```

## Example

```js
import { Transaction, PrivateKey, streamOperations } from 'hive-tx'

const tx = new Transaction()
await tx.addOperation('vote', { voter: 'alice', author: 'bob', permlink: 'hello', weight: 10000 })
tx.sign(PrivateKey.from('5J...posting-key'))
const { tx_id } = await tx.broadcast()

for await (const { block, op } of streamOperations()) {
  if (op[0] === 'transfer') console.log(block, op[1])
}
```

## Documentation

**[hive-tx documentation](https://mahdiyari.github.io/hive-tx/)**: guides, examples, and API reference.

## Browser

Serve `dist/index.mjs` from the npm package beside your HTML file. From a checkout, run `npm ci && npm run build` to create it.

```html
<script type="module">
  import { Transaction, PrivateKey } from './index.mjs'
</script>
```

Once v8 is published on npm, you can also import from `https://cdn.jsdelivr.net/npm/hive-tx@8/dist/index.mjs`.

## License

MIT

## Support

#dev-chat at [Hive's Discord server](https://myhive.li/discord)
