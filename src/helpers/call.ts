import { config } from '../config.js'
import { APIMethods, APIPaths, CallResponse } from '../types.js'
import { sleep } from './sleep.js'

/** Index of the node in use in each list; all calls share it, so they stay on the node that worked */
const current = { nodes: 0, restNodes: 0 }

export class RPCError extends Error {
  name = 'RPCError'
  data?: any
  code: number
  stack: undefined = undefined
  constructor(rpcError: { message: string; code: number; data?: any }) {
    super(rpcError.message)
    this.code = rpcError.code
    if ('data' in rpcError) {
      this.data = rpcError.data
    }
  }
}

// shortcut: hived, Drone, and jussi mark these only by their text; extend it if a proxy adds one
const NODE_FAULT =
  /database lock|could not find api|unable to (send|map) request to endpoint|received an invalid response|unable to parse endpoint data|upstream (backend|response)|too many expensive requests|re(quest|sponse) timeout|internal (server )?error|unknown (exception|error)/i

/** True if the error is about the node that answered, not about the request */
export const isNodeFault = (e: RPCError): boolean => NODE_FAULT.test(e.message)

/** A REST node answered with an HTTP error */
class HTTPError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

/** True if any other node would answer the same */
const isFinal = (e: unknown) =>
  e instanceof RPCError ? !isNodeFault(e) : e instanceof HTTPError && e.status === 400

/** True if this node lacks the API, or the request is wrong; it is wrong if every node says so */
const isUnsupported = (e: unknown) =>
  e instanceof RPCError
    ? /could not find api|unable to map request/i.test(e.message)
    : e instanceof HTTPError && e.status === 404

const post = async (url: string, body: string, timeout: number): Promise<unknown> => {
  const res = await fetch(url, {
    method: 'POST',
    body,
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(timeout)
  })
  return res.json()
}

/** Returns the result of a JSON-RPC response, or throws its error */
const readResult = (response: CallResponse | undefined, id: number) => {
  if (!response || response.id !== id || response.jsonrpc !== '2.0') {
    throw new Error('JSONRPC id mismatch')
  }
  if ('result' in response) {
    return response.result
  }
  if ('error' in response) {
    const e = response.error
    if ('message' in e && 'code' in e) {
      throw new RPCError(e)
    }
  }
  throw new Error(`Invalid JSON-RPC response: ${JSON.stringify(response)}`)
}

/** Serialize once so every node receives the same request, even if the caller mutates params. */
export const jsonRPCCall = <T>(method: string, params: unknown, timeout = config.timeout) => {
  const id = Math.floor(Math.random() * 100_000_000)
  const body = JSON.stringify({ jsonrpc: '2.0', method, params, id })
  return async (url: string): Promise<T> => {
    const response = await post(url, body, timeout)
    return readResult(response as CallResponse, id)
  }
}

/** Calls `method` once per entry of `paramsList` in one HTTP request; results keep that order */
const jsonRPCBatch = async (
  url: string,
  method: string,
  paramsList: unknown[],
  timeout: number
) => {
  const body = paramsList.map((params, id) => ({ jsonrpc: '2.0', method, params, id }))
  const responses = await post(url, JSON.stringify(body), timeout)
  if (!Array.isArray(responses)) {
    throw new Error('JSONRPC batch request not supported')
  }
  return body.map(({ id }) =>
    readResult(
      responses.find((r) => r?.id === id),
      id
    )
  )
}

/** Pause after every node has failed, so that a brief outage does not use up the retries */
const ROUND_PAUSE = 1000

/** Sends `request` to the current node, moving to the next node on network or node failure */
export const withFailover = async <T>(
  list: 'nodes' | 'restNodes',
  request: (node: string) => Promise<T>,
  retry: number
): Promise<T> => {
  const nodes = config[list]
  if (!Array.isArray(nodes) || !nodes.length) {
    throw new Error(`config.${list} is empty or not an array`)
  }
  // The list may have been replaced by a shorter one
  let index = (current[list] %= nodes.length)
  let unsupported = 0
  let unsupportedError: unknown
  for (let tries = 1; ; tries++) {
    try {
      return await request(nodes[index])
    } catch (e) {
      if (isFinal(e)) throw e
      if (isUnsupported(e)) {
        unsupported++
        unsupportedError = e
      } else {
        unsupported = 0
      }
      if (unsupported === nodes.length || tries > retry) {
        // It says more about the request than another node's outage
        throw unsupportedError ?? e
      }
      const next = (index + 1) % nodes.length
      // Unless another call that failed on the same node has already moved on
      if (current[list] === index) current[list] = next
      index = next
      if (tries % nodes.length === 0) await sleep(ROUND_PAUSE)
    }
  }
}

export const currentRPCNode = () => current.nodes

/**
 * Makes later calls start at the node after `from`, for faults that only the caller can see.
 * Does nothing if another call or stream has already moved on.
 */
export const skipRPCNode = (from: number) => {
  if (current.nodes === from) current.nodes++
}

/**
 * Makes API calls to Hive blockchain nodes with automatic retry and failover support.
 * Automatically switches between multiple nodes.
 *
 * The method supports JSON-RPC 2.0 protocol used by Hive API nodes.
 * If the current node fails, it will automatically try the next node in the list.
 *
 * @param method - The API method name (e.g., 'condenser_api.get_accounts')
 * @param params - Parameters for the API method as array or object
 * @param timeout - Request timeout in milliseconds (default: config.timeout)
 * @param retry - Number of retry attempts before throwing an error (default: config.retry)
 * @returns Promise resolving to the API response
 * @throws Error if all retry attempts fail or on RPCError
 *
 * @example
 * ```typescript
 * import { callRPC } from 'hive-tx'
 *
 * // Get account information
 * const accounts = await callRPC('condenser_api.get_accounts', [['alice']])
 *
 * // Custom timeout and retry settings
 * const data = await callRPC('condenser_api.get_content', ['alice', 'test-post'], 10_000, 8)
 * ```
 */
export const callRPC = async <T = any>(
  method: string,
  params: any[] | object = [],
  timeout = config.timeout,
  retry = config.retry
): Promise<T> => {
  return withFailover('nodes', jsonRPCCall<T>(method, params, timeout), retry)
}

/**
 * Like `callRPC`, but calls `method` once per entry of `paramsList` in a single JSON-RPC batch request.
 * Results keep the order of `paramsList`. Throws `RPCError` if any call in the batch fails.
 *
 * @example
 * ```typescript
 * import { callRPCBatch } from 'hive-tx'
 *
 * const [first, second] = await callRPCBatch('condenser_api.get_block', [[1], [2]])
 * ```
 */
export const callRPCBatch = async <T = any>(
  method: string,
  paramsList: unknown[],
  timeout = config.timeout,
  retry = config.retry
): Promise<T[]> => {
  return withFailover('nodes', (node) => jsonRPCBatch(node, method, paramsList, timeout), retry)
}

const apiMethods: Record<APIMethods, string> = {
  balance: '/balance-api',
  hafah: '/hafah-api',
  hafbe: '/hafbe-api',
  hivemind: '/hivemind-api',
  hivesense: '/hivesense-api',
  reputation: '/reputation-api',
  'nft-tracker': '/nft-tracker-api',
  hafsql: '/hafsql',
  status: '/status-api'
}

type GetResponse<T> = T extends {
  responses: { '200'?: { content: { 'application/json': infer R } } }
}
  ? R
  : undefined
type SafeGet<T> = T extends { get: infer G } ? G : undefined
type SafePathParams<T> =
  SafeGet<T> extends {
    parameters: { path: infer P }
  }
    ? P
    : undefined
type SafeQueryParams<T> =
  SafeGet<T> extends {
    parameters: { query: infer Q }
  }
    ? Q
    : SafeGet<T> extends {
          parameters: {
            query?: infer Q
          }
        }
      ? Q
      : undefined
type ParamsForEndpoint<T> = SafePathParams<T> & SafeQueryParams<T> extends undefined
  ? SafePathParams<T>
  : SafePathParams<T> & SafeQueryParams<T>

/**
 * Makes REST API calls to Hive blockchain REST endpoints with automatic retry and failover support.
 * Automatically switches between multiple REST nodes and handles path/query parameter processing.
 *
 * This function provides type-safe access to various Hive REST APIs including balance, hafah, hafbe,
 * hivemind, hivesense, reputation, nft-tracker, hafsql, and status APIs.
 *
 * @template Api - The REST API method type (e.g., 'balance', 'hafah', 'hivemind', etc.)
 * @template P - The endpoint path type for the specified API
 *
 * @param api - The REST API method name to call
 * @param endpoint - The specific endpoint path within the API
 * @param params - Optional parameters for path and query string replacement
 * @param timeout - Request timeout in milliseconds (default: config.timeout)
 * @param retry - Number of retry attempts before throwing an error (default: config.retry)
 *
 * @returns Promise resolving to the API response data with proper typing
 * @throws Error if all retry attempts fail
 *
 * @example
 * ```typescript
 * import { callREST } from 'hive-tx'
 *
 * // Get account balance
 * const balance = await callREST('balance', '/accounts/{account-name}/balances', { "account-name": 'alice' })
 *
 * const data = await callREST('balance', '/accounts/{account-name}/aggregated-history', {
 *  'account-name': 'mahdiyari',
 *  'coin-type': 'HBD'
 * })
 *
 * // Custom timeout and retry settings
 * const data = await callREST('status', '/status', undefined, 10_000, 3)
 * ```
 */
export async function callREST<Api extends APIMethods, P extends keyof APIPaths[Api]>(
  api: Api,
  endpoint: P,
  params?: ParamsForEndpoint<APIPaths[Api][P]>,
  timeout = config.timeout,
  retry = config.retry
): Promise<GetResponse<SafeGet<APIPaths[Api][P]>>> {
  let path = endpoint as string
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined) continue
    if (path.includes(`{${key}}`)) {
      path = path.replace(`{${key}}`, encodeURIComponent(String(value)))
    } else if (Array.isArray(value)) {
      value.forEach((v) => query.append(key, String(v)))
    } else {
      query.set(key, String(value))
    }
  }
  const search = query.toString()
  return withFailover(
    'restNodes',
    async (node) => {
      const url = node + apiMethods[api] + path + (search && `?${search}`)
      const response = await fetch(url, { signal: AbortSignal.timeout(timeout) })
      if (!response.ok) {
        const reason = (await response.text()).slice(0, 200)
        throw new HTTPError(`HTTP ${response.status} from ${url}: ${reason}`, response.status)
      }
      // Trust the node's OpenAPI schema for the response shape
      return (await response.json()) as GetResponse<SafeGet<APIPaths[Api][P]>>
    },
    retry
  )
}

/**
 * Make a JSONRPC call with quorum. The method will cross-check the result
 * with `quorum` number of nodes before returning the result.
 * @param method - The API method name (e.g., 'condenser_api.get_accounts')
 * @param params - Parameters for the API method as array or object
 * @param quorum - Default: 2 (recommended)
 */
export const callWithQuorum = async <T = any>(
  method: string,
  params: any[] | object = [],
  quorum = 2
): Promise<T> => {
  if (!Array.isArray(config.nodes)) {
    throw new Error('config.nodes is not an Array')
  }
  if (quorum > config.nodes.length) {
    throw new Error('quorum > config.nodes.length')
  }
  // We call random nodes for better security
  const request = jsonRPCCall<T>(method, params)
  const shuffleNodes = (arr: string[]) => [...arr].sort(() => Math.random() - 0.5)
  let allNodes = shuffleNodes(config.nodes)
  let currentBatchSize = Math.min(quorum, allNodes.length)
  let allResults: any[] = []
  let rpcError: RPCError | undefined
  while (currentBatchSize > 0 && allNodes.length > 0) {
    // Take next batch of nodes
    const batchNodes = allNodes.splice(0, currentBatchSize)
    const promises: Promise<any>[] = []
    const batchResults: any[] = []
    // Launch batch calls in parallel
    for (let i = 0; i < batchNodes.length; i++) {
      promises.push(
        request(batchNodes[i])
          .then((data) => batchResults.push(data))
          .catch((e) => {
            if (e instanceof RPCError) rpcError = e
          })
      )
    }
    await Promise.all(promises)
    allResults.push(...batchResults)
    // Check for consensus in successful results
    const consensusGroup = findConsensus(allResults, quorum)
    if (consensusGroup) {
      return consensusGroup[0]
    }
    // Prepare next batch
    currentBatchSize = Math.min(quorum, allNodes.length)
    if (currentBatchSize === 0) {
      // Without any result to compare, the nodes' own error says what is wrong
      if (rpcError && !allResults.length) throw rpcError
      throw new Error('No more nodes available.')
    }
  }
  throw new Error("Couldn't reach quorum.")
}

function findConsensus(results: any[], quorum: number) {
  const resultGroups = new Map<string, any[]>()
  for (const result of results) {
    const key = JSON.stringify(result)
    if (!resultGroups.has(key)) {
      resultGroups.set(key, [])
    }
    resultGroups.get(key)!.push(result)
  }
  return Array.from(resultGroups.values()).find((group) => group.length >= quorum)
}
