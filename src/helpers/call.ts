import { config } from '../config.js'
import { APIMethods, APIPaths, CallResponse } from '../types.js'

let rpcIndex = 0
let restIndex = 0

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

const post = async (url: string, body: unknown, timeout: number): Promise<unknown> => {
  const res = await fetch(url, {
    method: 'POST',
    body: JSON.stringify(body),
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

/** shoudRetry is false by default - i.e. no retry
 * on true, retry one more time
 */
export const jsonRPCCall = async <T>(
  url: string,
  method: string,
  params: any,
  timeout = config.timeout,
  shouldRetry = false
): Promise<T> => {
  const id = Math.floor(Math.random() * 100_000_000)
  try {
    const response = await post(url, { jsonrpc: '2.0', method, params, id }, timeout)
    return readResult(response as CallResponse, id)
  } catch (e) {
    if (e instanceof RPCError) {
      throw e
    }
    if (shouldRetry) {
      return jsonRPCCall(url, method, params, timeout, false)
    }
    throw e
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
  const responses = await post(url, body, timeout)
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

/** Sends `request` to the current node, moving to the next node on network or node failure */
export const withRPCFailover = async <T>(request: (node: string) => Promise<T>, retry: number) => {
  if (!Array.isArray(config.nodes)) {
    throw new Error('config.nodes is not an array')
  }
  for (let tries = 0; ; tries++) {
    try {
      return await request(config.nodes[rpcIndex])
    } catch (e) {
      // Another node would give the same answer, unless the fault is this node's own
      if ((e instanceof RPCError && !isNodeFault(e)) || tries >= retry) {
        throw e
      }
      changeRPCNode()
    }
  }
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
  return withRPCFailover((node) => jsonRPCCall<T>(node, method, params, timeout), retry)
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
  return withRPCFailover((node) => jsonRPCBatch(node, method, paramsList, timeout), retry)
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
  if (!Array.isArray(config.restNodes)) {
    throw new Error('config.restNodes is not an array')
  }
  let path = endpoint as string
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params || {})) {
    if (path.includes(`{${key}}`)) {
      path = path.replace(`{${key}}`, encodeURIComponent(String(value)))
    } else if (Array.isArray(value)) {
      value.forEach((v) => query.append(key, String(v)))
    } else {
      query.set(key, String(value))
    }
  }
  const search = query.size ? `?${query}` : ''
  for (let tries = 0; ; tries++) {
    const url = config.restNodes[restIndex] + apiMethods[api] + path + search
    let status = 0
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeout) })
      status = response.status
      if (status === 404) {
        throw new Error('HTTP 404 - Hint: can happen on wrong params')
      }
      if (status >= 500) {
        throw new Error(`HTTP ${status} from ${url}`)
      }
      // Trust the node's OpenAPI schema for the response shape
      return (await response.json()) as GetResponse<SafeGet<APIPaths[Api][P]>>
    } catch (e) {
      // A 404 means wrong params, not a bad node
      if (status === 404 || tries >= retry) {
        throw e
      }
      changeRESTNode()
    }
  }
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
  const shuffleNodes = (arr: string[]) => [...arr].sort(() => Math.random() - 0.5)
  let allNodes = shuffleNodes(config.nodes)
  let currentBatchSize = Math.min(quorum, allNodes.length)
  let allResults: any[] = []
  while (currentBatchSize > 0 && allNodes.length > 0) {
    // Take next batch of nodes
    const batchNodes = allNodes.splice(0, currentBatchSize)
    const promises: Promise<any>[] = []
    const batchResults: any[] = []
    // Launch batch calls in parallel
    for (let i = 0; i < batchNodes.length; i++) {
      promises.push(
        jsonRPCCall<T>(batchNodes[i], method, params, undefined, true)
          .then((data) => batchResults.push(data))
          .catch(() => {})
      )
    }
    await Promise.all(promises)
    allResults.push(...batchResults)
    // Check for consensus in successful results
    const consensusResult = findConsensus(allResults, quorum)
    if (consensusResult) {
      return consensusResult
    }
    // Prepare next batch
    currentBatchSize = Math.min(quorum, allNodes.length)
    if (currentBatchSize === 0) {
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
  const consensusGroup = Array.from(resultGroups.values()).find((group) => group.length >= quorum)
  return consensusGroup ? consensusGroup[0] : null
}

const changeRPCNode = (newNodeIndex = rpcIndex + 1) => {
  if (newNodeIndex > config.nodes.length - 1) {
    newNodeIndex = 0
  }
  rpcIndex = newNodeIndex
}

const changeRESTNode = (newNodeIndex = restIndex + 1) => {
  if (newNodeIndex > config.restNodes.length - 1) {
    newNodeIndex = 0
  }
  restIndex = newNodeIndex
}
