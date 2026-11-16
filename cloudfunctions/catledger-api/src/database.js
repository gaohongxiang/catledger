const mysql = require('mysql2/promise')

let pool

class DatabaseConfigurationError extends Error {
  constructor() {
    super('Catledger database environment is incomplete')
    this.name = 'DatabaseConfigurationError'
    this.publicCode = 'SERVICE_NOT_CONFIGURED'
  }
}

function getDatabaseConfig(env = process.env) {
  const required = [
    'CATLEDGER_DB_HOST',
    'CATLEDGER_DB_USER',
    'CATLEDGER_DB_PASSWORD',
    'CATLEDGER_DB_NAME'
  ]

  if (required.some((key) => !env[key])) {
    throw new DatabaseConfigurationError()
  }

  const port = Number(env.CATLEDGER_DB_PORT || 3306)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DatabaseConfigurationError()
  }

  return {
    host: env.CATLEDGER_DB_HOST,
    port,
    user: env.CATLEDGER_DB_USER,
    password: env.CATLEDGER_DB_PASSWORD,
    database: env.CATLEDGER_DB_NAME,
    charset: 'utf8mb4',
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    waitForConnections: true,
    // 贷款页/首页 onShow 一次并发 4~5 个业务请求（loans.list + installmentSources + retainedCharges +
    // catalog.get + 费用同步），每个请求各持一条连接。上限 4 时会稳定排队打满，把瞬时建连抖动放大成
    // 「服务连接短暂中断」。放到 10 留出余量，正常并发不会再踩线。
    connectionLimit: 10,
    queueLimit: 0,
    // 3s 建连：冷启动/VPC 首连偶有慢握手，2s 曾把「刚开门还没热乎」误判成连不上。3s 仍远小于云函数
    // 超时，配合上方退避（3 次尝试总退避约 0.7s）也不会死等。
    connectTimeout: 3000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 0
  }
}

function createPool(config = getDatabaseConfig()) {
  return mysql.createPool(config)
}

function getPool() {
  if (!pool) {
    pool = createPool()
  }

  return pool
}

async function closePool() {
  if (!pool) {
    return
  }

  const activePool = pool
  pool = undefined
  await activePool.end()
}

module.exports = {
  DatabaseConfigurationError,
  closePool,
  createPool,
  getDatabaseConfig,
  getPool
}
