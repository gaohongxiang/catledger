const { randomInt } = require('node:crypto')

const RETRYABLE_DATABASE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'ER_CON_COUNT_ERROR',
  'ER_LOCK_DEADLOCK',
  'ER_LOCK_WAIT_TIMEOUT',
  'ER_SERVER_SHUTDOWN',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR'
])

function databaseErrorCode(error) {
  let current = error
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string') return current.code
    current = current.cause
  }
  return ''
}

function isRetryableDatabaseError(error) {
  return RETRYABLE_DATABASE_CODES.has(databaseErrorCode(error))
}

async function safeRollback(connection) {
  if (!connection || typeof connection.rollback !== 'function') return
  try {
    await connection.rollback()
  } catch (error) {
    // Preserve the original database failure; the next attempt uses a new connection.
  }
}

// 连接被拒（ECONNREFUSED）与建连超时（ETIMEDOUT）几乎总是瞬时的：数据库实例切换、连接数瞬时打满、
// 冷启动那一刻 VPC 抖动。连接数满（ER_CON_COUNT_ERROR）、死锁等业务级错误走 isRetryableDatabaseError
// 的常规重试；传输层集合只收纯连接异常，语义保持清晰。
const RETRYABLE_TRANSPORT_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ETIMEDOUT'])

async function waitBeforeDatabaseRetry(attempt) {
  // 传输层抖动常常是云函数冷启动/VPC 首连、连接数瞬时打满，恢复窗口可达数百毫秒。退避上限提到 800ms、
  // 基数 100ms（attempt 0/1/2 的上限约 100/200/400ms），让第 2、3 次尝试有更高概率落在恢复窗口内，
  // 扛住冷启动首波；三次尝试总退避最坏约 0.7s，仍远小于云函数超时。随机起点避免并发请求齐步重连。
  const maximumDelayMs = Math.min(800, 100 * (2 ** attempt))
  const delayMs = randomInt(1, maximumDelayMs + 1)
  await new Promise((resolve) => setTimeout(resolve, delayMs))
}

module.exports = {
  databaseErrorCode,
  isRetryableDatabaseError,
  isRetryableTransportError: (error) => RETRYABLE_TRANSPORT_CODES.has(databaseErrorCode(error)),
  safeRollback,
  waitBeforeDatabaseRetry
}
