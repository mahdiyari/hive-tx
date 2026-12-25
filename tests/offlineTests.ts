import { isDeepStrictEqual } from 'node:util'
import {
  Transaction,
  PrivateKey,
  PublicKey,
  Memo,
  RPCError,
  callREST,
  callRPC,
  callWithQuorum,
  config,
  streamBlockNumbers,
  utils,
  type AppliedOperation,
  type BroadcastResult,
  type TransactionType,
  type WitnessProps
} from 'hive-tx'
import { decode as decodeBase58, encode as encodeBase58 } from '../src/helpers/base58.js'

const testKey = PrivateKey.from('5JdeC9P7Pbd1uGdFVEsJ41EkEnADbbHGq6p1BwFxm6txNBsQnsw')
const transfer = { from: 'alice', to: 'bob', amount: '1.000 HIVE', memo: 'hi' }
const chainTime = '2030-01-01T00:00:00'

/** What a mock node sends back: a JSON-RPC result, a JSON-RPC error, or a raw HTTP response */
type Answer = { result: unknown } | { error: string } | Response
type Request = { id: number; method: string; params?: unknown }
type MockCall = { url: string; method: string; params?: unknown }

/** Tests of risky behavior against mock nodes: no network and no waiting */
export const offlineTests = async () => {
  console.log('Running offline tests...\n')

  let totalTests = 0
  let passedTests = 0

  const runTest = async (name: string, testFn: () => boolean | Promise<boolean>) => {
    totalTests++
    try {
      if (await testFn()) {
        console.log(`✅ ${name}`)
        passedTests++
      } else {
        console.log(`❌ ${name}`)
      }
    } catch (error) {
      console.log(`❌ ${name}:`, error)
    }
  }

  const throws = (fn: () => unknown, message = '') => {
    try {
      fn()
      return false
    } catch (e) {
      return e instanceof Error && e.message.includes(message)
    }
  }

  // Starts far behind the real clock, and jumps between tests, so no test sees a cached response
  let clock = 0

  /**
   * Runs `fn` with `answer` in place of the network; throwing in `answer` is a network failure.
   * Timers fire at once and move the clock. `count` is the number of earlier calls to that method.
   */
  const withNodes = async <T>(
    answer: (call: MockCall, count: number) => Answer | Promise<Answer>,
    fn: (calls: MockCall[]) => Promise<T>,
    nodes = ['http://a', 'http://b', 'http://c']
  ): Promise<T> => {
    const real = { fetch, setTimeout, now: Date.now, config: { ...config } }
    const calls: MockCall[] = []
    const reply = async (url: string, { id, method, params }: Request) => {
      const count = calls.filter((call) => call.method === method).length
      const call = { url, method, params }
      calls.push(call)
      const answered = await answer(call, count)
      if (answered instanceof Response) return answered
      return 'error' in answered
        ? { jsonrpc: '2.0', id, error: { code: -32000, message: answered.error } }
        : { jsonrpc: '2.0', id, result: answered.result }
    }
    clock += 1e6
    Date.now = () => clock
    globalThis.setTimeout = ((callback: () => void, ms = 0) => {
      clock += ms
      return real.setTimeout(callback, 0)
    }) as typeof setTimeout
    globalThis.fetch = async (input, init) => {
      // REST calls have no body
      const body: Request | Request[] = init?.body
        ? JSON.parse(String(init.body))
        : { id: 0, method: 'GET' }
      const replies = Array.isArray(body)
        ? await Promise.all(body.map((one) => reply(String(input), one)))
        : await reply(String(input), body)
      return replies instanceof Response ? replies : Response.json(replies)
    }
    Object.assign(config, { nodes, restNodes: nodes })
    try {
      return await fn(calls)
    } finally {
      globalThis.fetch = real.fetch
      globalThis.setTimeout = real.setTimeout
      Date.now = real.now
      Object.assign(config, real.config)
    }
  }

  const rawTransaction = (
    operations: TransactionType['operations'] = [['transfer', transfer]]
  ): TransactionType => ({
    ref_block_num: 1,
    ref_block_prefix: 2,
    expiration: '2030-01-01T00:01:00',
    operations,
    extensions: [],
    signatures: []
  })
  const signedTransfer = () => {
    const tx = new Transaction({ transaction: rawTransaction() })
    tx.sign(testKey)
    return tx
  }

  console.log('Testing broadcast...')

  const BROADCAST = 'condenser_api.broadcast_transaction'
  const PROPS = 'condenser_api.get_dynamic_global_properties'
  const props = {
    head_block_number: 100,
    head_block_id: '00000064'.padEnd(40, 'a'),
    last_irreversible_block_num: 100,
    time: chainTime
  }
  const duplicate = { error: 'Duplicate transaction check failed' }
  const outcome = (
    tx: Transaction,
    checkStatus?: boolean
  ): Promise<Partial<BroadcastResult> & { error?: Error }> =>
    tx.broadcast(checkStatus).catch((error: Error) => ({ error }))

  await runTest('broadcast() reports a second identical transaction as a duplicate', () =>
    withNodes(
      (_, count) => (count ? duplicate : { result: {} }),
      async () => {
        const first = signedTransfer()
        const second = signedTransfer()
        const sent = await outcome(first)
        const rejected = await outcome(second)
        // The object that was accepted can be sent again
        const again = await outcome(first)
        return (
          sent.tx_id === first.digest().txId &&
          rejected.error instanceof RPCError &&
          rejected.error.message === duplicate.error &&
          (await outcome(second)).error instanceof RPCError &&
          again.tx_id === sent.tx_id
        )
      }
    )
  )

  await runTest('broadcast() ignores a duplicate error after its own retry', () =>
    withNodes(
      (_, count) => {
        if (!count) throw new Error('reply lost')
        return duplicate
      },
      async (calls) => {
        const { tx_id, status } = await outcome(signedTransfer())
        return tx_id?.length === 40 && status === 'unknown' && calls[0].url !== calls[1].url
      }
    )
  )

  await runTest('A resend on the same object recovers from a lost broadcast reply', () =>
    withNodes(
      (_, count) => {
        if (!count) throw new Error('reply lost')
        return duplicate
      },
      async () => {
        config.retry = 0
        const tx = signedTransfer()
        const { error } = await outcome(tx)
        const resent = await tx.broadcast()
        return (
          !(error instanceof RPCError) &&
          error?.message.includes('is unknown') === true &&
          resent.tx_id === tx.digest().txId
        )
      }
    )
  )

  await runTest('Retries and confirmation use the original signed transaction', () =>
    withNodes(
      ({ method }, count) => {
        if (method === BROADCAST && !count) throw new Error('reply lost')
        if (method === PROPS) return { result: props }
        return { result: { status: 'within_irreversible_block' } }
      },
      async (calls) => {
        const tx = signedTransfer()
        const { txId } = tx.digest()
        const { expiration } = tx.transaction!
        const pending = tx.broadcast(true)
        tx.transaction!.signatures.length = 0
        tx.transaction = { ...rawTransaction(), expiration: '2029-12-31T23:59:00' }
        tx.sign(testKey)
        const result = await pending
        const sends = calls.filter(({ method }) => method === BROADCAST)
        return (
          sends.length === 2 &&
          isDeepStrictEqual(sends[0].params, sends[1].params) &&
          isDeepStrictEqual(result, { tx_id: txId, status: 'within_irreversible_block' }) &&
          isDeepStrictEqual(calls.at(-1)?.params, { transaction_id: txId, expiration })
        )
      }
    )
  )

  await runTest('broadcast() throws the chain error when the first node rejects', () =>
    withNodes(
      () => ({ error: 'missing required active authority' }),
      async (calls) => {
        const { error } = await outcome(signedTransfer())
        return (
          error instanceof RPCError && error.message.includes('authority') && calls.length === 1
        )
      }
    )
  )

  await runTest(
    'broadcast() reports an unknown outcome once a node may have accepted',
    async () => {
      const lost = () => {
        throw new Error('reply lost')
      }
      const expired = { error: 'transaction expiration exception' }
      const proxyFault = { error: 'Received an invalid response from the endpoint.' }
      const results = [
        await withNodes(
          (_, count) => (count ? expired : lost()),
          () => outcome(signedTransfer())
        ),
        await withNodes(
          (_, count) => (count ? expired : proxyFault),
          () => outcome(signedTransfer())
        ),
        await withNodes(lost, () => outcome(signedTransfer())),
        await withNodes(
          () => proxyFault,
          () => {
            config.retry = 0
            return outcome(signedTransfer())
          }
        )
      ]
      return (
        results.every(
          ({ error }) =>
            error &&
            !(error instanceof RPCError) &&
            error.message.includes(`${signedTransfer().digest().txId} is unknown`)
        ) &&
        results[0].error?.cause instanceof RPCError &&
        results[0].error.cause.message === expired.error &&
        results[0].error.message.endsWith(expired.error)
      )
    }
  )

  await runTest('broadcast(true) never throws once a node has accepted', async () => {
    const noProps = await withNodes(
      ({ method }) => (method === BROADCAST ? { result: {} } : { error: 'broken' }),
      () => outcome(signedTransfer(), true)
    )
    const noStatus = await withNodes(
      ({ method }) =>
        method === BROADCAST
          ? { result: {} }
          : method === PROPS
            ? { result: props }
            : { error: 'Could not find API transaction_status_api' },
      () => outcome(signedTransfer(), true)
    )
    return noProps.status === 'unknown' && noStatus.status === 'unknown'
  })

  await runTest('broadcast(true) returns a final status that arrives late', async () => {
    /** The status the chain reports until `seconds` after the broadcast, then `final` */
    const statusAfter = (seconds: number, final: string) => {
      let start: number
      return withNodes(
        ({ method }) => {
          if (method === BROADCAST) start = Date.now()
          if (method !== 'transaction_status_api.find_transaction') return { result: props }
          const done = Date.now() - start >= seconds * 1000
          return { result: { status: done ? final : 'within_mempool' } }
        },
        () => outcome(signedTransfer(), true)
      )
    }
    return (
      // The transaction expires after 60 seconds
      (await statusAfter(2, 'within_irreversible_block')).status === 'within_irreversible_block' &&
      (await statusAfter(58, 'within_irreversible_block')).status === 'within_irreversible_block' &&
      (await statusAfter(70, 'expired_irreversible')).status === 'expired_irreversible' &&
      (await statusAfter(999, 'expired_irreversible')).status === 'unknown'
    )
  })

  await runTest('broadcast() returns and checks the id of the transaction it sent', () =>
    withNodes(
      ({ method }) =>
        method === PROPS ? { result: props } : { result: { status: 'within_irreversible_block' } },
      async (calls) => {
        const tx = new Transaction({ transaction: rawTransaction([]) })
        await tx.addOperation('transfer', transfer)
        tx.addSignature('1f'.padEnd(130, '0'))
        const { tx_id } = await tx.broadcast(true)
        const { params } = calls[calls.length - 1]
        return (
          tx_id === tx.digest().txId &&
          isDeepStrictEqual(params, { transaction_id: tx_id, expiration: '2030-01-01T00:01:00' })
        )
      }
    )
  )

  await runTest('Overlapping addOperation() calls keep every operation', () => {
    const { promise: firstAdded, resolve: release } = Promise.withResolvers<void>()
    return withNodes(
      async (_, count) => {
        if (count) await firstAdded
        return { result: props }
      },
      async (calls) => {
        const tx = new Transaction()
        const first = tx.addOperation('transfer', transfer)
        clock += 3000 // the cached properties expire, so the second call fetches them again
        const second = tx.addOperation('transfer', { ...transfer, to: 'carol' })
        await first
        release()
        await second
        return calls.length === 2 && tx.transaction?.operations.length === 2
      }
    )
  })

  await runTest(
    'A signed transaction cannot change, and a failed sign() adds nothing',
    async () => {
      const tx = signedTransfer()
      const added = await tx.addOperation('transfer', transfer).catch((e) => e.message)
      const unsigned = new Transaction({ transaction: rawTransaction() })
      return (
        added.includes('signed transaction') &&
        tx.transaction!.operations.length === 1 &&
        throws(() => unsigned.sign([testKey, 'not a key' as unknown as PrivateKey])) &&
        unsigned.transaction!.signatures.length === 0
      )
    }
  )

  await runTest('sign() refuses text that nodes misread', () => {
    const signs = (memo: string) =>
      !throws(
        () =>
          new Transaction({
            transaction: rawTransaction([['transfer', { ...transfer, memo }]])
          }).sign(testKey),
        'cannot read'
      )
    return (
      [
        'tab\t line\n\r',
        '👍 爱 é \u2028',
        'C:\\bin\\foo \\u0001',
        '\\\\b',
        JSON.stringify('\u0001')
      ].every(signs) && !['\u0001', '\b', '\f', '\\\b', '👍'.slice(0, 1)].some(signs)
    )
  })

  console.log('Testing node failover...')

  const message = (promise: Promise<unknown>) =>
    promise.then(
      () => 'no error',
      (e) => (e instanceof Error ? e.message : 'not an Error')
    )
  const lostReply = () => {
    throw new Error('reply lost')
  }

  await runTest('callRPC() asks another node when the fault is the node itself', async () => {
    const faults = [
      'Unable to acquire database lock',
      'Could not find API rc_api',
      'Received an invalid response from the endpoint.',
      'Upstream response error',
      'Too many expensive requests from your network, retry later.',
      'Request Timeout',
      'Internal Error',
      'Unknown exception'
    ]
    for (const error of faults) {
      const result = await withNodes(
        (_, count) => (count ? { result: 1 } : { error }),
        () => callRPC('x.y')
      )
      if (result !== 1) return false
    }
    // Every node lacks the API: one round is enough
    return withNodes(
      () => ({ error: 'Could not find API nope' }),
      async (calls) => {
        const e = await callRPC('nope.y').catch((e) => e)
        return e instanceof RPCError && e.code === -32000 && calls.length === 3
      }
    )
  })

  const nodes = ['http://a', 'http://b', 'http://c']
  /** Of three nodes, the one that calls start on is down, and so is the one after it */
  const twoNodesDown = () => {
    let firstNode: string
    return (url: string) => {
      firstNode ??= url
      const position = nodes.indexOf(url) - nodes.indexOf(firstNode)
      return (position + nodes.length) % nodes.length < 2
    }
  }

  await runTest('A late failure does not move calls back to a node that is down', () => {
    const isDown = twoNodesDown()
    const { promise: released, resolve: release } = Promise.withResolvers<void>()
    return withNodes(
      async ({ url }, count) => {
        if (!isDown(url)) return { result: 1 }
        if (!count) await released
        return lostReply()
      },
      async (calls) => {
        const slow = message(callRPC('x.y', [], undefined, 1))
        await callRPC('x.y') // moves on to the healthy node
        release()
        const failed = (await slow) === 'reply lost'
        const before = calls.length
        await callRPC('x.y')
        return failed && calls.length === before + 1
      },
      nodes
    )
  })

  await runTest('Concurrent failures do not push calls off healthy nodes', () => {
    const isDown = twoNodesDown()
    return withNodes(
      ({ url }) => (isDown(url) ? lostReply() : { result: 1 }),
      async (calls) => {
        await Promise.all(Array.from({ length: 50 }, () => callRPC('x.y', [], undefined, 2)))
        const burst = calls.length
        // The next call goes straight to the node that works
        await callRPC('x.y')
        return burst === 150 && calls.length === burst + 1
      },
      nodes
    )
  })

  await runTest('config.nodes can get shorter, but not empty', async () => {
    const shrunk = await withNodes(
      ({ url }) => (url === 'http://c' ? { result: 1 } : lostReply()),
      async () => {
        await callRPC('x.y') // now on the last of three nodes
        config.nodes = ['http://c']
        return callRPC('x.y', [], undefined, 0)
      }
    )
    const empty = await withNodes(
      () => ({ result: 1 }),
      () => message(callRPC('x.y')),
      []
    )
    return shrunk === 1 && empty === 'config.nodes is empty or not an array'
  })

  await runTest('Retries outlast a brief outage of the only node', () => {
    let start = 0
    return withNodes(
      () => (clock - start < 5000 ? lostReply() : { result: 1 }),
      async () => {
        start = clock
        return (await callRPC('x.y')) === 1
      },
      ['http://a']
    )
  })

  const balances = () =>
    callREST('balance', '/accounts/{account-name}/balances', { 'account-name': 'alice' })
  const http = (status: number, body = '') => new Response(body, { status })

  await runTest('callREST() does not return HTTP errors as data', async () => {
    for (const status of [403, 429, 503]) {
      const result = await withNodes(
        (_, count) => (count ? Response.json(['ok']) : http(status, '{"message":"no"}')),
        balances
      )
      if (!isDeepStrictEqual(result, ['ok'])) return false
    }
    return withNodes(
      () => http(400, '{"message":"no such account"}'),
      async (calls) =>
        /^HTTP 400 .*no such account/.test(await message(balances())) && calls.length === 1
    )
  })

  await runTest('callREST() leaves out undefined params and works without query.size', () =>
    withNodes(
      () => Response.json([]),
      async (calls) => {
        const size = Object.getOwnPropertyDescriptor(URLSearchParams.prototype, 'size')!
        Reflect.deleteProperty(URLSearchParams.prototype, 'size')
        try {
          await callREST('balance', '/accounts/{account-name}/aggregated-history', {
            'account-name': 'alice',
            'coin-type': 'HBD',
            granularity: undefined
          })
          await balances()
        } finally {
          Object.defineProperty(URLSearchParams.prototype, 'size', size)
        }
        return (
          calls[0].url.endsWith('/accounts/alice/aggregated-history?coin-type=HBD') &&
          calls[1].url.endsWith('/accounts/alice/balances')
        )
      }
    )
  )

  await runTest('callREST() recovers from nodes that lack an API', async () => {
    let failures = 0
    // Only node a serves the API, and its first reply is lost
    const recovered = await withNodes(
      ({ url }) => {
        if (url.startsWith('http://b')) return http(404)
        if (url.startsWith('http://c')) return http(503)
        return failures++ ? Response.json(['ok']) : lostReply()
      },
      async () => [await balances(), await balances()]
    )
    // Every node answers 404: the endpoint is wrong
    const wrong = await withNodes(
      () => http(404),
      async (calls) => (await message(balances())).startsWith('HTTP 404') && calls.length === 3
    )
    // Only node a serves the API; the 503 of the others must not hide its answer
    const missing = await withNodes(
      ({ url }) => (url.startsWith('http://a') ? http(404, 'no such row') : http(503)),
      () => message(balances())
    )
    return (
      isDeepStrictEqual(recovered, [['ok'], ['ok']]) && wrong && missing.endsWith('no such row')
    )
  })

  await runTest('callWithQuorum() accepts falsy results and reports node errors', async () => {
    for (const result of [null, 0, false]) {
      const agreed = await withNodes(
        () => ({ result }),
        () => callWithQuorum('x.y')
      )
      if (agreed !== result) return false
    }
    const failed = await withNodes(
      () => ({ error: 'Invalid parameters' }),
      () => message(callWithQuorum('x.y'))
    )
    const differing = await withNodes(
      (_, count) => (count ? { result: count } : { error: 'Invalid parameters' }),
      () => message(callWithQuorum('x.y'))
    )
    // A lost reply is not asked for again from the same node
    const askedOnce = await withNodes(
      (_, count) => (count ? { result: 1 } : lostReply()),
      async (calls) => {
        await callWithQuorum('x.y')
        return new Set(calls.map(({ url }) => url)).size === calls.length
      }
    )
    return failed === 'Invalid parameters' && differing === 'No more nodes available.' && askedOnce
  })

  await runTest('Streams leave a node that is stuck on an old block', () => {
    let stuckNode: string
    // The stuck node answers the two streams together, so both give up on it at the same moment
    let pair = Promise.withResolvers<void>()
    return withNodes(
      async ({ url }, count) => {
        stuckNode ??= url
        if (count > 200) throw new Error('still on the stuck node')
        if (url === stuckNode) {
          const { promise, resolve } = pair
          if (count % 2) {
            resolve()
            pair = Promise.withResolvers<void>()
          }
          await promise
        }
        // The other nodes follow the chain, one block every 3 seconds
        const last_irreversible_block_num = url === stuckNode ? 100 : Math.floor(clock / 3000)
        return { result: { last_irreversible_block_num } }
      },
      async () => {
        const from = Math.floor(clock / 3000)
        const follow = async () => {
          const nums: number[] = []
          for await (const num of streamBlockNumbers({ from, to: from + 5 })) nums.push(num)
          return nums.length === 6 && nums.every((num, i) => num === from + i)
        }
        // With two nodes, streams that both skip one would land on the stuck node again
        return (await Promise.all([follow(), follow()])).every(Boolean)
      },
      ['http://a', 'http://b']
    )
  })

  console.log('Testing keys and memos...')

  await runTest('Keys and memos match other Hive libraries', () => {
    // Memo from the hive-js tests; key from the dhive tests
    const key = PrivateKey.fromSeed('')
    const memo =
      '#HU6pdQ4Hh8cFrDVooekRPVZu4BdrhAe9RxrWrei2CwfAApAPdM4PT5mSV9cV3tTuWKotYQF6suyM4JHFBZz4pcwyezPzuZ2na7uwhRcLqFoqCam1VU3eCLjVNqcgUNbH3'
    return (
      Memo.encode(key, key.createPublic(), '#爱', '1462976530069648') === memo &&
      Memo.decode(key, memo) === '#爱' &&
      PrivateKey.fromLogin('foo', 'barman').createPublic().toString() ===
        'STM87F7tN56tAUL2C6J9Gzi9HzgNpZdi6M2cLQo7TjDU5v178QsYA'
    )
  })

  await runTest('Memo.decode rejects a crafted length, a zero checksum, and a wrong key', () => {
    const [alice, bob] = [PrivateKey.fromSeed('alice!'), PrivateKey.fromSeed('bob!')]
    const memo = Memo.encode(alice, bob.createPublic(), '#hello')
    // from (33 bytes), to (33), nonce (8), checksum (4), length of the text, text
    const bytes = decodeBase58(memo.slice(1))
    const craft = (...parts: (Uint8Array | number[])[]) =>
      '#' + encodeBase58(new Uint8Array(parts.flatMap((part) => [...part])))
    const claimed16MB = craft(bytes.slice(0, 78), [0x80, 0x80, 0x80, 0x08], bytes.slice(79))
    const claimedNegative = craft(
      bytes.slice(0, 78),
      [0xff, 0xff, 0xff, 0xff, 0x0f],
      bytes.slice(79)
    )
    const zeroChecksum = craft(bytes.slice(0, 74), [0, 0, 0, 0], bytes.slice(78))
    return (
      Memo.decode(alice, memo) === '#hello' &&
      Memo.decode(bob, memo) === '#hello' &&
      throws(() => Memo.decode(bob, claimed16MB), 'Unexpected end of data') &&
      throws(() => Memo.decode(bob, claimedNegative), 'Unexpected end of data') &&
      throws(() => Memo.decode(testKey, zeroChecksum), 'Invalid key') &&
      throws(() => Memo.decode(testKey, memo), 'Invalid key')
    )
  })

  await runTest('sign() and verify() take only a 32-byte hash', () => {
    const publicKey = testKey.createPublic()
    const hash = new Uint8Array(32).fill(7)
    const signature = testKey.sign(hash)
    const longer = new Uint8Array(33).fill(7)
    return (
      publicKey.verify(hash, signature) &&
      throws(() => testKey.sign(longer), 'sha256') &&
      throws(() => publicKey.verify(longer, signature), 'sha256')
    )
  })

  await runTest('PublicKey.verify is false for a malformed signature', () => {
    const hash = new Uint8Array(32).fill(7)
    const signature = testKey.sign(hash).customToString()
    return ['junk', '', signature.slice(0, -2), signature + '00', 'zz'.repeat(65)].every(
      (bad) => !testKey.createPublic().verify(hash, bad)
    )
  })

  await runTest('config.address_prefix applies to new keys', async () => {
    const { address_prefix } = config
    config.address_prefix = 'TST'
    try {
      const { publicKeys, privateKeys, ...authorities } = utils.generateKeys('alice', 'P5Kexample')
      const account = { name: 'alice', ...authorities }
      const signature = utils.signMessage('hi', PrivateKey.from(privateKeys.posting))
      return (
        publicKeys.posting.startsWith('TST') &&
        utils.isValidPublicKey(publicKeys.posting) &&
        (await utils.getKeyRole(account, publicKeys.active)) === 'active' &&
        (await utils.verifyMessage(account, 'hi', signature)) &&
        testKey.createPublic('STM').toString().startsWith('STM')
      )
    } finally {
      config.address_prefix = address_prefix
    }
  })

  await runTest('Keys that are too long or have the wrong size are rejected', () => {
    // 32 and 65 zero bytes with a correct checksum
    const [short, uncompressed] = [32, 65].map((size) =>
      new PublicKey(new Uint8Array(size)).toString()
    )
    return (
      throws(() => PublicKey.fromString('STM' + '2'.repeat(61)), 'too long') &&
      throws(() => PrivateKey.fromString('5'.repeat(61)), 'too long') &&
      throws(() => PublicKey.fromString(short), '33 bytes') &&
      throws(() => PublicKey.fromString(uncompressed)) &&
      throws(() => new PrivateKey(new Uint8Array(32)), 'invalid private key')
    )
  })

  await runTest('fromSeed reads only whole hex pairs as hex', () => {
    const same = (seed: string, bytes: Uint8Array) =>
      PrivateKey.fromSeed(seed).toString() === PrivateKey.fromSeed(bytes).toString()
    return (
      same('abc', new TextEncoder().encode('abc')) && same('aBcD', new Uint8Array([0xab, 0xcd]))
    )
  })

  await runTest('utils.makeBitMaskFilter', () =>
    isDeepStrictEqual(utils.makeBitMaskFilter([0, 1, 64]), ['3', '1'])
  )

  console.log('Testing serialization...')

  /** The digest of one operation, or the error that serializing it throws */
  const digestOf = (name: string, body: object) => {
    const operations = [[name, body]] as unknown as TransactionType['operations']
    try {
      return new Transaction({ transaction: rawTransaction(operations) }).digest().txId
    } catch (e) {
      return e instanceof Error ? e.message : ''
    }
  }
  const isDigest = (text: string) => /^[0-9a-f]{40}$/.test(text)

  await runTest('Missing and out-of-range values are not signed as 0 or empty', () => {
    const vote = { voter: 'alice', author: 'bob', permlink: 'post' }
    const order = {
      owner: 'alice',
      amount_to_sell: '1.000 HIVE',
      min_to_receive: '1.000 HBD',
      fill_or_kill: false,
      expiration: chainTime
    }
    const witness = { account: 'alice', witness: 'bob' }
    const comment = {
      parent_author: '',
      parent_permlink: 'hive',
      author: 'alice',
      permlink: 'post',
      title: '',
      body: 'hi'
    }
    const update = { account: 'alice', extensions: [] }
    const refused = [
      digestOf('transfer', { ...transfer, memo: undefined }),
      digestOf('vote', vote),
      digestOf('vote', { ...vote, weight: 60000 }),
      digestOf('vote', { ...vote, weight: NaN }),
      digestOf('vote', { ...vote, weight: '' }),
      digestOf('limit_order_create', { ...order, orderid: 1794864276000 }),
      digestOf('limit_order_create', { ...order, orderid: -1 }),
      digestOf('account_witness_vote', witness),
      digestOf('custom', { required_auths: ['alice'], id: 1 }),
      digestOf('custom_json', { required_posting_auths: ['alice'], id: 'x', json: '{}' })
    ]
    return (
      refused.every((text) => /Missing value|Expected a number/.test(text)) &&
      refused[0].includes('transfer: memo: Missing value') &&
      // Loose values that nodes read the same way still work
      digestOf('transfer', { ...transfer, memo: 5 }) ===
        digestOf('transfer', { ...transfer, memo: '5' }) &&
      digestOf('vote', { ...vote, weight: '10000' }) ===
        digestOf('vote', { ...vote, weight: 10000 }) &&
      digestOf('vote', { ...vote, weight: 4.35 * 100 }) ===
        digestOf('vote', { ...vote, weight: 434 }) &&
      isDigest(digestOf('vote', { ...vote, weight: -10000 })) &&
      isDigest(digestOf('limit_order_create', { ...order, orderid: 0xffffffff })) &&
      digestOf('transfer', { ...transfer, amount: '+1.000 HIVE' }) ===
        digestOf('transfer', transfer) &&
      digestOf('transfer', { ...transfer, amount: '.500 HIVE' }) ===
        digestOf('transfer', { ...transfer, amount: '0.500 HIVE' }) &&
      // Nodes default missing metadata to ''
      isDigest(digestOf('comment', comment)) &&
      digestOf('comment', comment) === digestOf('comment', { ...comment, json_metadata: '' }) &&
      isDigest(digestOf('account_update2', update)) &&
      digestOf('account_update2', update) ===
        digestOf('account_update2', { ...update, json_metadata: '', posting_json_metadata: '' })
    )
  })

  await runTest('buildWitnessSetProperties skips unset values and refuses wrong ones', () => {
    const key = testKey.createPublic()
    const build = (props: Omit<utils.WitnessProps, 'key'>) =>
      utils.buildWitnessSetProperties('alice', { key, ...props })[1].props
    const unset = build({ hbd_interest_rate: undefined, url: undefined })
    return (
      isDeepStrictEqual(
        unset.map(([name]) => name),
        ['key']
      ) &&
      isDeepStrictEqual(build({ hbd_interest_rate: 0 })[0], ['hbd_interest_rate', '0000']) &&
      throws(() => build({ hbd_interest_rate: 70000 }), 'Expected a number') &&
      throws(() => build({ maximum_block_size: 2 ** 32 + 1 }), 'Expected a number') &&
      ['1,250.000 HIVE', '1,250 HIVE', '3 HIVE', '3.0 HIVE', '0.0004 HIVE', '3.000000 HIVE'].every(
        (account_creation_fee) => throws(() => build({ account_creation_fee }), 'Invalid asset')
      ) &&
      throws(() => build({ hbd_exchange_rate: { base: '0.0004 HBD', quote: '1.000 HIVE' } }))
    )
  })

  await runTest('64-bit values at the limits serialize without wrapping', () => {
    const fee = (account_creation_fee: string) =>
      utils.buildWitnessSetProperties('alice', {
        key: testKey.createPublic(),
        account_creation_fee
      })[1].props[0][1]
    const proposal = (proposal_id: string) =>
      digestOf('update_proposal', {
        proposal_id,
        creator: 'alice',
        daily_pay: '1.000 HBD',
        subject: 'hello',
        permlink: 'post'
      })
    return (
      fee('9223372036854775.807 HIVE').startsWith('ffffffffffffff7f') &&
      fee('-9223372036854775.808 HIVE').startsWith('0000000000000080') &&
      throws(() => fee('9223372036854775.808 HIVE'), 'out of range') &&
      throws(() => fee('-9223372036854775.809 HIVE'), 'out of range') &&
      throws(() => fee('18446744073709551.617 HIVE'), 'out of range') &&
      isDigest(proposal('0')) &&
      isDigest(proposal('18446744073709551615')) &&
      proposal('-1').includes('out of range') &&
      proposal('18446744073709551616').includes('out of range')
    )
  })

  await runTest('Auth lists and proposal ids are sorted and unique', async () => {
    const custom = (auths: string[]) => [
      digestOf('custom', { required_auths: auths, id: 1, data: '00' }),
      digestOf('custom_json', {
        required_auths: auths,
        required_posting_auths: auths,
        id: 'x',
        json: '{}'
      })
    ]
    const sorted = custom(['alice', 'bob'])
    const tx = new Transaction({ transaction: rawTransaction([]) })
    const proposal_ids = [10, 9, 1, 9]
    await tx.addOperation('update_proposal_votes', {
      voter: 'alice',
      proposal_ids,
      approve: true,
      extensions: []
    })
    return (
      sorted.every(isDigest) &&
      isDeepStrictEqual(custom(['bob', 'alice', 'bob']), sorted) &&
      JSON.stringify(tx.transaction?.operations).includes('"proposal_ids":[1,9,10]') &&
      proposal_ids.length === 4
    )
  })

  console.log('Testing app authorities...')

  await runTest('A change right after a revoke does not restore the revoked app', () => {
    const { owner, active, posting, memo_key } = utils.generateKeys('alice', 'P5Kexample')
    const account: utils.AuthorityAccount = {
      name: 'alice',
      owner,
      active,
      posting: {
        ...posting,
        account_auths: [
          ['bad.app', 1],
          ['old.app', 1]
        ]
      },
      memo_key
    }
    const apps = (op: Awaited<ReturnType<typeof utils.grantAccountAuthority>>) =>
      op[1].posting?.account_auths.map(([name]) => name).join()
    return withNodes(
      () => ({ result: [account] }),
      async () => {
        await utils.hasAccountAuthority('alice', 'bad.app') // caches the account
        const revoke = await utils.revokeAccountAuthority('alice', 'bad.app')
        const { posting: revoked } = revoke[1]
        if (!revoked) return false
        account.posting = revoked // the chain applies it
        const grant = await utils.grantAccountAuthority('alice', 'new.app')
        const nextRevoke = await utils.revokeAccountAuthority('alice', 'old.app')
        // The documented way to make several changes in one operation
        const first = await utils.revokeAccountAuthority(account, 'old.app')
        const { posting: changed } = first[1]
        if (!changed) return false
        const second = await utils.grantAccountAuthority(
          { ...account, posting: changed },
          'new.app'
        )
        return (
          apps(grant) === 'new.app,old.app' && apps(nextRevoke) === '' && apps(second) === 'new.app'
        )
      }
    )
  })

  console.log('Testing utils and types...')

  await runTest('Conversions refuse an amount in another currency', () =>
    withNodes(
      ({ method }) => ({
        result:
          method === PROPS
            ? { total_vesting_fund_hive: '1.000 HIVE', total_vesting_shares: '2000.000000 VESTS' }
            : { base: '0.250 HBD', quote: '1.000 HIVE' }
      }),
      async () => {
        const refused = await Promise.all([
          message(utils.hiveToHbd('10.000 HBD')),
          message(utils.hbdToHive('10.000 HIVE')),
          message(utils.vestsToHP('10.000 HIVE')),
          message(utils.hpToVests({ amount: '10000000', precision: 6, nai: '@@000000037' }))
        ])
        return (
          refused.every((text) => text.startsWith('Expected an amount in')) &&
          throws(() => utils.parseAsset(' HIVE'), 'Invalid asset') &&
          (await utils.hiveToHbd('10.000 HIVE')) === 2.5 &&
          (await utils.hiveToHbd('10.000 TESTS')) === 2.5 &&
          (await utils.hbdToHive(2.5)) === 10 &&
          (await utils.vestsToHP('2000.000000 VESTS')) === 1 &&
          (await utils.hpToVests('1.000 HIVE')) === 2000
        )
      }
    )
  )

  await runTest('utils.operations knows the current operation names', () => {
    const { dhf_funding, dhf_conversion, delegate_rc } = utils.operations
    return isDeepStrictEqual([dhf_funding, dhf_conversion, delegate_rc], [67, 74, 37])
  })

  await runTest('Operations and witness props are typed as they are used', () => {
    // Mostly checked by tsc: these lines did not compile before
    const streamed: AppliedOperation['op'] = ['transfer', transfer]
    const amount = streamed[0] === 'transfer' ? streamed[1].amount.split(' ')[1] : ''
    const roles = rawTransaction().operations.map((op) => utils.getRequiredRole(op))
    const witnessProps: WitnessProps = { key: testKey.createPublic() }
    return (
      amount === 'HIVE' &&
      roles[0] === 'active' &&
      utils.buildWitnessSetProperties('alice', witnessProps)[1].props.length === 1
    )
  })

  console.log(`\nOffline tests completed: ${passedTests}/${totalTests} passed\n`)
  if (passedTests !== totalTests) {
    throw new Error(`${totalTests - passedTests} offline test(s) failed`)
  }
}
