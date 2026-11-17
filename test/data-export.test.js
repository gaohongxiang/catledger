const test=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto')
const {isolatedMysql}=require('../scripts/isolated-mysql'),grants=require('../scripts/runtime-role-grants')
const {localServices,call,prepareSyntheticUpdate}=require('./helpers/local-services')
const {manifest,createDataExportService}=require('../cloudfunctions/catledger-api/src/data-export-service')
const {hashWechatSubject}=require('../cloudfunctions/catledger-api/src/handler')
// Retry metadata is operational, has no ledger revision, and is rebuilt after restore.
const maintenanceColumns = {
 catledger_import_files: new Set(['cleanup_retry_after','cleanup_failure_count']),
 catledger_finance_updates: new Set(['cleanup_retry_after','cleanup_failure_count'])
}

test('完整私有导出：隔离、宽 Unicode 分段、分页并发失效和两库恢复核对',{skip:!process.env.CATLEDGER_TEST_DB_HOST,timeout:120000},async t=>{
 let source,target
 try{
  source=await isolatedMysql();target=await isolatedMysql()
  const apiPool=await source.role('api',grants.api),importPool=await source.role('import',grants.importer)
  const services=localServices({apiPool,importPool,subject:'synthetic-export'}),api=(a,d)=>call(services.api,a,d),imp=(a,d)=>call(services.import,a,d)
  const user=await api('bootstrap'),uid=user.uid,categoryId=user.categories.find(c=>c.kind==='expense').id
  const account=async(type,amount,name,settings={})=>(await api('accounts.create',{requestId:randomUUID(),type,name,openingDisplayBalanceMinor:amount,occurredLocalAt:'2026-09-01T00:00:00',timezoneOffsetMinutes:-480,...settings})).accountId
  const asset=await account('wallet','100000','合成微信零钱'),debt=await account('credit','10000','合成负债',{statementDay:25,repaymentDay:10,creditLimitMinor:'200000'})
  const {loanId}=await api('loans.create',{requestId:randomUUID(),accountId:debt,name:'合成贷款',kind:'borrowing',baselinePrincipalMinor:'10000',baselineDate:'2026-09-01'})
  const period=await api('loans.savePeriod',{requestId:randomUUID(),loanId,loanVersion:1,periodNumber:1,dueDate:'2026-09-20',principalMinor:'1000',interestMinor:'100',feeMinor:'0'})
  const payment=await api('loans.record',{requestId:randomUUID(),mode:'new',kind:'repayment',assetAccountId:asset,totalMinor:'1100',occurredLocalAt:'2026-09-02T12:00:00',timezoneOffsetMinutes:-480,confirmed:true,
    allocations:[{loanId,version:2,principalMinor:'1000',interestMinor:'100',feeMinor:'0',interestTreatment:'expense',feeTreatment:'expense',interestCategoryId:categoryId}]})
  await api('loans.allocatePeriods',{requestId:randomUUID(),loanId,loanVersion:3,paymentId:payment.paymentId,version:1,confirmed:true,items:[{periodId:period.periodId,version:1,principalMinor:'500',interestMinor:'50',feeMinor:'0'}]})
  const manualRequest={requestId:randomUUID(),type:'expense',amountMinor:'800',sourceAccountId:asset,categoryId,note:'=SUM(1,2)\n合成 🐱',occurredLocalAt:'2026-09-03T12:00:00',timezoneOffsetMinutes:-480}
  const manual=await api('transactions.create',manualRequest)
  await api('transactions.create',{requestId:randomUUID(),type:'refund',amountMinor:'300',destinationAccountId:asset,originalTransactionId:manual.transactionId,occurredLocalAt:'2026-09-04T12:00:00',timezoneOffsetMinutes:-480})
  const update=await prepareSyntheticUpdate(services,4,'SYNTHETIC-EXPORT'),updateId=update.updateId
  const issue=(await imp('reviewIssues.list',{updateId,group:'accounts'})).items[0]
  let mapped=await imp('reviewIssues.resolveAccountMappings',{requestId:randomUUID(),updateId,updateVersion:update.appliedVersion,decisions:[{issueId:issue.issueId,issueVersion:issue.version,operation:'resolve',decision:'apply_fields',fields:{mappingAccountId:asset}}]})
  // 合成消费与前面的合成贷款利息同额；按现行历史核对流程明确为独立账目。
  const reviews=(await imp('reviewIssues.list',{updateId,status:'open'})).items.filter(row=>row.primaryReasonCode==='historical_duplicate_candidate')
  for(const review of reviews)mapped=await imp('reviewIssues.resolve',{requestId:randomUUID(),updateId,updateVersion:mapped.appliedVersion,
    issueId:review.issueId,issueVersion:review.version,decision:'confirm_distinct'})
  const postRequest={requestId:randomUUID(),updateId,version:mapped.appliedVersion}
  const postReceipt=await imp('financeUpdates.post',postRequest)
  const [[sourceTransaction]]=await source.owner.execute('SELECT transaction_id AS id FROM catledger_economic_event_transactions WHERE uid=? AND update_id=? LIMIT 1',[uid,updateId])
  const selection=(await api('loans.source',{transactionIds:[sourceTransaction.id]})).source
  const loanVersion=(await api('loans.get',{loanId})).loan.version
  const sourceData={mode:'correctExisting',kind:'repayment',totalMinor:'100',assetAccountId:asset,occurredLocalAt:'2026-09-01T12:00:00',timezoneOffsetMinutes:-480,confirmed:true,
    allocations:[{loanId,version:loanVersion,principalMinor:'80',interestMinor:'20',feeMinor:'0',interestTreatment:'expense',feeTreatment:'expense',interestCategoryId:categoryId}]}
  const linked=await api('loans.record',{...sourceData,requestId:randomUUID(),source:selection})
  await api('loans.correct',{...sourceData,requestId:randomUUID(),paymentId:linked.paymentId,version:1,loans:linked.loans,
    allocations:[{...sourceData.allocations[0],version:loanVersion+1,principalMinor:'70',interestMinor:'30'}]})
  const other=localServices({apiPool,importPool,subject:'synthetic-export-other'}),otherUser=await call(other.api,'bootstrap')
  // 新收费图必须有非空授权、跨期一次覆盖、自引用、实单来源与实际付款分配。
  const chargeLoan=await api('loans.create',{...require('./helpers/loan-charges').plan,requestId:randomUUID(),accountId:debt,feePerTermMinor:'100'})
  const lump=await api('transactions.create',{requestId:randomUUID(),type:'expense',sourceAccountId:debt,categoryId,amountMinor:'24000',occurredLocalAt:'2026-01-01T12:00:00',timezoneOffsetMinutes:-480})
  await api('loans.configureCharges',{...require('./helpers/loan-charges').authorization,requestId:randomUUID(),loanId:chargeLoan.loanId,version:chargeLoan.version,interestCategoryId:categoryId,feeCategoryId:categoryId,referenceLabel:'SYNTHETIC-EXPORT-COVER',oneOffCharges:[{key:'whole-interest',component:'interest',chargeDate:'2026-01-01',amountMinor:'24000',transactionId:lump.transactionId,covers:Array.from({length:12},(_,i)=>'period:'+(i+1)+':interest')}]})
  await api('loans.syncCharges',{requestId:randomUUID(),loanId:chargeLoan.loanId})
  const importHelpers=require('./helpers/loan-charges'),h={api,imp,services,accountId:debt}
  const statement=await importHelpers.prepareBank(h,{reference:'SYNTHETIC-EXPORT-COVER'});await importHelpers.postBank(h,statement)
  const chargeView=await api('loans.chargePlan',{loanId:chargeLoan.loanId}),fee=chargeView.items.find(c=>c.component==='fee'&&c.state==='recorded')
  assert.ok(fee)
  await api('loans.record',{requestId:randomUUID(),mode:'new',kind:'repayment',assetAccountId:asset,totalMinor:'1100',occurredLocalAt:'2026-09-04T12:00:00',timezoneOffsetMinutes:-480,confirmed:true,allocations:[{loanId:chargeLoan.loanId,version:chargeView.loanVersion,principalMinor:'1000',interestMinor:'0',feeMinor:'100',interestTreatment:'expense',feeTreatment:'accrued',chargeAllocations:[{chargeId:fee.chargeId,component:'fee',amountMinor:'100'}]}]})
  const historyDebt=await account('credit','600000','合成历史分期')
  const historical=await api('loans.create',{...require('./helpers/loan-charges').plan,requestId:randomUUID(),accountId:historyDebt,baselinePrincipalMinor:'600000',repayments:[{periodNumber:1,paid:true},{periodNumber:2,paid:true}]})
  assert.ok((await api('loans.chargePlan',{loanId:historical.loanId})).items.every(c=>c.balanceAdjustmentId))
  const historyView=await api('loans.installment',{loanId:historical.loanId,periodNumber:1})
  const historyFee=(await api('loans.chargePlan',{loanId:historical.loanId})).items.find(c=>c.periodNumber===1)
  const historyTransfer=await api('transactions.create',{requestId:randomUUID(),type:'transfer',sourceAccountId:asset,destinationAccountId:historyDebt,
    amountMinor:'52000',occurredLocalAt:'2026-09-05T12:00:00',timezoneOffsetMinutes:-480})
  const historySource=(await api('loans.source',{transactionIds:[historyTransfer.transactionId]})).source
  await api('loans.record',{requestId:randomUUID(),mode:'associate',kind:'repayment',source:historySource,assetAccountId:asset,totalMinor:'52000',
    occurredLocalAt:'2026-09-05T12:00:00',timezoneOffsetMinutes:-480,confirmed:true,allocations:[{loanId:historical.loanId,version:historyView.loanVersion,
      period:{periodNumber:1,version:historyView.period.version},principalMinor:'50000',interestMinor:'2000',feeMinor:'0',interestTreatment:'accrued',feeTreatment:'expense',
      chargeAllocations:[{chargeId:historyFee.chargeId,component:'interest',amountMinor:'2000'}]}]})
  // 整组删除的创建归属、删除快照、失效收费标记也必须可完整导出和恢复。
  const removedDebt=await account('credit','600000','合成已删除分期')
  const removedLoan=await api('loans.create',{...require('./helpers/loan-charges').plan,baselinePrincipalMinor:'600000',accountId:removedDebt,requestId:randomUUID(),repayments:[{periodNumber:1,paid:true}]})
  const removal=await api('loans.deleteImpact',{loanId:removedLoan.loanId,version:removedLoan.version})
  await api('loans.delete',{loanId:removedLoan.loanId,version:removedLoan.version,requestId:randomUUID(),confirmed:true,previewToken:removal.previewToken})
  // 可靠银行/平台来源的人工决定必须连同原身份与操作依据恢复，不能只验证新表为空。
  const paired=await require('./helpers/bank-pairing').setup({apiPool,importPool,count:1,subject:'synthetic-export',existingAccountId:debt})
  const pairScope=await paired.pairings()
  await paired.resolve({scopeToken:pairScope.scopeToken,selection:{mode:'all_except',excludedPairKeys:[]}})
  // UE46：新人工文本（含清空）、退款关系与未完成组成必须与原表一起导出，并由下方两库逐列恢复证明。
  const editorBatch=await prepareSyntheticUpdate(services,3,'SYNTHETIC-EXPORT-EDITOR')
  const editorRows=(await imp('economicEvents.list',{updateId:editorBatch.updateId})).items
  const editorSave=async(index,change)=>imp('financeUpdates.setReview',{requestId:randomUUID(),updateId:editorBatch.updateId,
    updateVersion:(await imp('financeUpdates.summary',{updateId:editorBatch.updateId})).update.version,eventId:editorRows[index].eventId,
    eventVersion:editorRows[index].version,editorVersion:1,...change})
  const editorOriginal=await editorSave(0,{fields:{economicNature:'expense',ledgerAccountId:asset,amountMinor:'10000',note:'',counterparty:''}})
  await editorSave(1,{fields:{economicNature:'refund',ledgerAccountId:asset,amountMinor:'2500'},
    decisions:{refund:{mode:'link',kind:'event',id:editorRows[0].eventId,version:editorOriginal.event.version}}})
  await editorSave(2,{fields:{ledgerAccountId:asset},composition:{kind:'payment',incomplete:true,evidenceNote:'合成未填第二付款端',
    parts:[{accountId:asset,amountMinor:'100'},{accountId:null,amountMinor:null}]}})
  // 只在一次性库播种超宽审计行，证明大字段不会截坏 UTF-8。
  const renamedSource=(await imp('financeUpdates.summary',{updateId})).sources[0]
  const originalFile=(await imp('imports.getFile',{importId:renamedSource.importId,includeOptions:false,pageSize:1})).import
  await imp('imports.renameFile',{requestId:randomUUID(),importId:originalFile.importId,version:originalFile.version,displayName:'合成导出改名🐱.csv'})
  const localSnapshot = await imp('financeUpdates.prepareSnapshot', { requestId: randomUUID(), updateId: editorBatch.updateId,
    version: (await imp('financeUpdates.summary', { updateId: editorBatch.updateId })).update.version })
  for(const table of Object.keys(maintenanceColumns))await source.owner.execute(`UPDATE ${table}
    SET cleanup_retry_after=DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 1 DAY),cleanup_failure_count=3,updated_at=updated_at WHERE uid=?`,[uid])
  const wide='合成🐱\n"'.repeat(40000)
  await source.owner.execute('UPDATE catledger_finance_actions SET decision_json=? WHERE uid=? LIMIT 1',[JSON.stringify({syntheticWide:wide}),uid])
  const revision=async()=>String((await source.owner.execute('SELECT data_revision AS v FROM catledger_users WHERE uid=?',[uid]))[0][0].v)
  const startData={requestId:randomUUID()},job=await api('dataExports.start',startData),rev=await revision()
  assert.equal(job.schemaVersion,37);assert.deepEqual(await api('dataExports.start',startData),job);await api('bootstrap');assert.equal(await revision(),rev)
  await assert.rejects(call(other.api,'dataExports.page',{exportId:job.exportId}),{publicCode:'NOT_FOUND'})
  const records=[],parts=[];let cursor=null,terminal=null,pageCount=0
  do{
   const page=await api('dataExports.page',{exportId:job.exportId,...(cursor?{cursor}:{})})
   assert.ok(page.bytes<=65536&&page.rows<=50);assert.equal(Buffer.byteLength(page.text),page.bytes);assert.equal(page.text.includes('\ufffd'),false)
   if(page.nextCursor&&pageCount===0)await assert.rejects(call(other.api,'dataExports.page',{exportId:job.exportId,cursor:page.nextCursor}))
   parts.push(page.text);cursor=page.nextCursor;terminal=page.completeToken;pageCount++
  }while(cursor)
  assert.ok(pageCount>4);for(const line of parts.join('').trimEnd().split('\n'))records.push(JSON.parse(line))
  const done=await api('dataExports.finish',{exportId:job.exportId,completeToken:terminal});assert.equal(done.rows,records.length)
  const exportedWide=records.find(r=>r.table==='catledger_finance_actions'&&r.row.decision_json.syntheticWide);assert.equal(exportedWide.row.decision_json.syntheticWide,wide)
  const exportedFile=records.find(r=>r.table==='catledger_import_files'&&r.row.import_id===originalFile.importId).row
  assert.equal(exportedFile.display_name,'合成导出改名🐱.csv');assert.equal(exportedFile.original_file_name,originalFile.fileName)
  assert.ok(!parts.join('').includes(otherUser.uid));assert.ok(records.every(r=>!Object.hasOwn(r.row,'uid')))
  assert.ok(records.some(r=>r.table==='catledger_loans'&&r.row.deleted_at&&r.row.deletion_snapshot_json.schema===1))
  assert.ok(records.some(r=>r.table==='catledger_loan_charges'&&r.row.plan_removed_at))
  assert.ok(records.some(r=>r.table==='catledger_transactions'&&r.row.creation_provenance_json?.kind==='loan'))
  assert.ok(records.some(r=>r.table==='catledger_bank_channel_decisions'&&r.row.decision==='same'&&r.row.bank_identity_id&&r.row.platform_identity_id))
  assert.ok(records.some(r=>r.table==='catledger_import_review_objects'&&r.row.object_id===localSnapshot.snapshot.objectId))
  assert.ok(records.some(r=>r.table==='catledger_import_review_chunks'&&r.row.object_id===localSnapshot.snapshot.objectId&&r.row.content_text.length))
  assert.ok(records.some(r=>r.table==='catledger_economic_events'&&r.row.field_sources_json.editorOverrides?.note===''&&r.row.field_sources_json.editorOverrides?.counterparty===''))
  assert.ok(records.some(r=>r.table==='catledger_economic_events'&&r.row.field_sources_json.editorOverrides?.incompleteComposition?.parts[1].amountMinor===null))
  assert.ok(records.some(r=>r.table==='catledger_economic_event_relations'&&r.row.source_event_id===editorRows[1].eventId&&r.row.target_event_id===editorRows[0].eventId&&r.row.status==='confirmed'))
  for(const name of ['catledger_loan_charge_contracts','catledger_loan_charges','catledger_loan_charge_sources','catledger_loan_charge_allocations','catledger_loan_charge_audit'])assert.ok(records.some(r=>r.table===name),name+' must be nonempty')
  for(const [table,column] of [['catledger_loan_charges','historical_settled_minor'],['catledger_loan_charge_allocations','historical_replaced_minor'],['catledger_loan_period_allocations','historical_principal_minor']])
    assert.ok(records.some(r=>r.table===table&&BigInt(r.row[column])>0n),column+' must contain real confirmation facts')
  await t.test('清单覆盖当前全部业务表与业务列，导出逐行等于原库',async()=>{
   const [tables]=await source.owner.query('SELECT DISTINCT TABLE_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND COLUMN_NAME=\'uid\'')
   // 账户类型迁移日志是服务端内部审计，不属于用户私有账本导出。
   assert.deepEqual(tables.map(t=>t.name).filter(n=>!['catledger_users','catledger_user_identities','catledger_data_exports','catledger_account_type_migration_log'].includes(n)).sort(),manifest.map(t=>t.name).sort())
   for(const table of manifest){
    const [columns]=await source.owner.query('SELECT COLUMN_NAME AS name,EXTRA AS extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION',[table.name])
    assert.deepEqual(table.columns.slice().sort(),columns.filter(c=>c.name!=='uid'&&!/VIRTUAL GENERATED|STORED GENERATED/.test(c.extra)&&!maintenanceColumns[table.name]?.has(c.name)).map(c=>c.name).sort())
    const [original]=await source.owner.execute(`SELECT ${table.columns.join(',')} FROM ${table.name} WHERE uid=? ORDER BY ${table.keys.join(',')}`,[uid])
    assert.deepEqual(records.filter(r=>r.table===table.name).map(r=>r.row),original.map(r=>({...r})))
   }
  })
  await t.test('恢复保持外键开启，逐表和余额/收支/贷款/期次完全相同',async()=>{
   const restoreConnection=await target.owner.getConnection()
   try{
   const [[foreignKeys]]=await restoreConnection.query('SELECT @@SESSION.foreign_key_checks AS enabled')
   assert.equal(Number(foreignKeys.enabled),1,'恢复连接必须保持外键检查开启')
   const emptyTables=['catledger_users','catledger_user_identities','catledger_data_exports',...manifest.map(table=>table.name)]
   const [[empty]]=await restoreConnection.query('SELECT '+emptyTables.map(table=>`(SELECT COUNT(*) FROM ${table})`).join('+')+' AS totalRows')
   assert.equal(Number(empty.totalRows),0,'只恢复到本次创建且尚无业务或身份记录的隔离库')
   const newUid='1234567891',subject='synthetic-restored-export'
   await restoreConnection.execute("INSERT INTO catledger_users(uid,status) VALUES(?,'active')",[newUid])
   await restoreConnection.execute("INSERT INTO catledger_user_identities(uid,provider,subject_hash) VALUES(?,'wechat-mini',?)",[newUid,hashWechatSubject(subject)])
   const refunds=[]
   const restoreRows=[]
   for(const table of manifest){
    let rows=records.filter(r=>r.table===table.name)
    if(table.name==='catledger_categories')rows.sort((a,b)=>Number(Boolean(a.row.parent_id))-Number(Boolean(b.row.parent_id)))
    if(table.name==='catledger_loan_charges'){
     const ordered=[],seen=new Set()
     while(rows.length){const ready=rows.filter(r=>!r.row.covered_by_charge_id||seen.has(r.row.covered_by_charge_id));assert.ok(ready.length,'coverage graph must be acyclic');ready.forEach(r=>seen.add(r.row.charge_id));ordered.push(...ready);rows=rows.filter(r=>!seen.has(r.row.charge_id))}
     rows=ordered
    }
    restoreRows.push(...rows)
   }
   for(const entry of restoreRows){const table=manifest.find(t=>t.name===entry.table),row={...entry.row}
    if(table.name==='catledger_transactions'&&row.original_transaction_id){refunds.push([row.original_transaction_id,newUid,row.transaction_id]);row.original_transaction_id=null}
    await restoreConnection.execute(`INSERT INTO ${table.name}(uid,${table.columns.join(',')}) VALUES(${['uid',...table.columns].map(()=>'?').join(',')})`,[newUid,...table.columns.map(k=>table.json.includes(k)&&row[k]!=null?JSON.stringify(row[k]):row[k])])
   }
   for(const values of refunds)await restoreConnection.execute('UPDATE catledger_transactions SET original_transaction_id=?,updated_at=updated_at WHERE uid=? AND transaction_id=?',values)
   const [[afterRestore]]=await restoreConnection.query('SELECT @@SESSION.foreign_key_checks AS enabled')
   assert.equal(Number(afterRestore.enabled),1)
   for(const table of manifest){const [rows]=await restoreConnection.execute(`SELECT ${table.columns.join(',')} FROM ${table.name} WHERE uid=? ORDER BY ${table.keys.join(',')}`,[newUid]);assert.deepEqual(rows.map(r=>({...r})),records.filter(r=>r.table===table.name).map(r=>r.row))}
   for(const table of Object.keys(maintenanceColumns)){
    const [[state]]=await target.owner.execute(`SELECT COUNT(*) AS total,
      SUM(cleanup_retry_after IS NULL AND cleanup_failure_count=0) AS resetCount FROM ${table} WHERE uid=?`,[newUid])
    assert.ok(Number(state.total)>0)
    assert.equal(Number(state.resetCount),Number(state.total),'恢复后重建维护调度，不继承原库失败退避')
   }
   const restored=localServices({apiPool:target.owner,importPool:target.owner,subject}),read=(a,d)=>call(restored.api,a,d)
   for(const [action,data]of [['accounts.list',{}],['statistics.get',{month:'2026-09'}],['loans.get',{loanId}],['loans.periods',{loanId}],['loans.planAllocation',{loanId,paymentId:payment.paymentId}],['loans.chargePlan',{loanId:chargeLoan.loanId}],['loans.chargePlan',{loanId:historical.loanId}]]){
    const actual=await read(action,data),expected=await api(action,data)
    const business=({readVersion,uid,dataRevision,unchanged,...value})=>value
    if(actual.readVersion){assert.equal(actual.uid,newUid);assert.equal(actual.readVersion,1);assert.equal(actual.unchanged,false)}
    assert.deepEqual(business(actual),business(expected))
   }
   const replayState=async()=>(await restoreConnection.execute(`SELECT data_revision AS revision,
    (SELECT COUNT(*) FROM catledger_transactions WHERE uid=?) AS transactions,
    (SELECT COUNT(*) FROM catledger_mutation_receipts WHERE uid=?) AS receipts FROM catledger_users WHERE uid=?`,[newUid,newUid,newUid]))[0][0]
   const beforeReplay=await replayState()
   assert.deepEqual(await read('transactions.create',manualRequest),manual,'API旧请求恢复后返回原回执')
   assert.deepEqual(await call(restored.import,'financeUpdates.post',postRequest),postReceipt,'导入旧请求恢复后返回原回执')
   assert.deepEqual(await replayState(),beforeReplay,'回执重放不能新增账目、回执或推进数据修订')
   }finally{restoreConnection.release()}
  })
  await t.test('导出中发生任一函数写入即失效，重放不升修订；过期拒绝',async()=>{
   const draft=await api('dataExports.start',{requestId:randomUUID()}),first=await api('dataExports.page',{exportId:draft.exportId})
   const request={requestId:randomUUID(),files:[{fileName:'合成等待.csv',size:10}]}
   await imp('imports.prepareMany',request);const v=await revision();await imp('imports.prepareMany',request);assert.equal(await revision(),v)
   await assert.rejects(api('dataExports.page',{exportId:draft.exportId,cursor:first.nextCursor}),{publicCode:'EXPORT_CHANGED'})
   const expired=createDataExportService({getPool:()=>apiPool,now:()=>Date.now()+7200000})
   await assert.rejects(expired.page({provider:'wechat-mini',subjectHash:hashWechatSubject('synthetic-export'),data:{exportId:draft.exportId}}),{publicCode:'EXPORT_EXPIRED'})
   await assert.rejects(api('dataExports.finish',{exportId:draft.exportId,completeToken:first.nextCursor}),{publicCode:'VALIDATION_ERROR'})
  })
 }finally{try{await source?.close()}finally{await target?.close()}}
})
