// 账户类型的唯一登记源。
//
// 重要：本文件由 catledger-import/src 手写，cloudfunctions/catledger-api/src 与
// miniprogram 的纯规则副本由脚本同步；业务代码不要在本地再维护 type/nature 映射。
// R1 阶段只允许旧类型创建；loan/borrow 已在登记表中预留，待 R2 迁移后再加入 CREATABLE_TYPES。

const LEGACY_TYPE_TO_NATURE = Object.freeze({
  cash: 'asset',
  bank: 'asset',
  wallet: 'asset',
  credit: 'liability',
  other_asset: 'asset',
  other_liability: 'liability'
})

const TARGET_TYPE_TO_NATURE = Object.freeze({
  ...LEGACY_TYPE_TO_NATURE,
  loan: 'liability',
  borrow: 'liability'
})

const LEGACY_TYPES = Object.freeze(Object.keys(LEGACY_TYPE_TO_NATURE))
// R1 的创建白名单保持旧类型；R2 才把 loan/borrow 放入 CREATABLE_TYPES。
const CREATABLE_TYPES = LEGACY_TYPES
const ALL_TYPES = Object.freeze(Object.keys(TARGET_TYPE_TO_NATURE))

const ASSET_TYPES = Object.freeze(['cash', 'bank', 'wallet', 'other_asset'])
const LEGACY_LIABILITY_TYPES = Object.freeze(['credit', 'other_liability'])
const LIABILITY_TYPES = Object.freeze(['credit', 'loan', 'borrow', 'other_liability'])
const INSTALLMENT_CAPABLE_TYPES = Object.freeze(['credit', 'loan', 'other_liability'])
const CREDIT_CARD_TYPES = Object.freeze(['credit'])

function natureOf(type) {
  return Object.prototype.hasOwnProperty.call(TARGET_TYPE_TO_NATURE, type)
    ? TARGET_TYPE_TO_NATURE[type]
    : null
}

function isKnownType(type) {
  return natureOf(type) != null
}

function isAssetType(type) {
  return ASSET_TYPES.includes(type)
}

function isLiabilityType(type) {
  return LIABILITY_TYPES.includes(type)
}

module.exports = {
  LEGACY_TYPE_TO_NATURE,
  TARGET_TYPE_TO_NATURE,
  LEGACY_TYPES,
  CREATABLE_TYPES,
  ALL_TYPES,
  ASSET_TYPES,
  LEGACY_LIABILITY_TYPES,
  LIABILITY_TYPES,
  INSTALLMENT_CAPABLE_TYPES,
  CREDIT_CARD_TYPES,
  natureOf,
  isKnownType,
  isAssetType,
  isLiabilityType
}
