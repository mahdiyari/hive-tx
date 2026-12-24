import { isDeepStrictEqual } from 'node:util'
import {
  Transaction,
  PrivateKey,
  RPCError,
  callREST,
  callRPC,
  callWithQuorum,
  config,
  streamBlockNumbers,
  type BroadcastResult,
  type TransactionType
} from 'hive-tx'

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

  console.log(`\nOffline tests completed: ${passedTests}/${totalTests} passed\n`)
  if (passedTests !== totalTests) {
    throw new Error(`${totalTests - passedTests} offline test(s) failed`)
  }
}
