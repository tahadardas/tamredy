import { createBrowserUuid } from './browser_uuid';
import {useCallback, useEffect, useRef, useState} from 'react';
import {getJson,sendJson} from './session';
import {Table} from './ui';

const models = ['RECEIVABLES','PREPAID','HYBRID'] as const;
type Model=typeof models[number];
type Account={
  currency_code:string;financial_model:Model;credit_limit:string;prepaid_balance:string;
  reserved_balance:string;balance:string;settlement_required:boolean;version:number;
  reserved_prepaid:string;reserved_credit:string;available_prepaid:string;available_credit:string;
  administratively_restricted:boolean;restriction_reason:string|null;
};
type Statement={items:Account[];legacyStatus:string|null;legacy:{
  evidence_reference:string|null;currency_code?:string|null;
  prepaid_balance:string|number;reserved_balance:string|number;
}|null;
  operationalAccount:{currencyCode:string;configured:boolean};
  operationalModels:Record<Model,{available:boolean;reasonCode:string|null}>};
const currencyPattern=/^[A-Z][A-Z0-9_]{2,15}$/;
const moneyPattern=/^\d{1,16}(?:\.\d{1,2})?$/;
const zeroMoneyPattern=/^0+(?:\.0+)?$/;
const transactionIdPattern=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const otherCurrency='__historical_currency__';

export function NurseFinancialAccounts({nurseId}:{nurseId:string}) {
  const endpoint=`/v1/admin/nurses/${nurseId}/financial-accounts`;
  const [statement,setStatement]=useState<Statement|null>(null);
  const [currency,setCurrency]=useState('');
  const [currencyChoice,setCurrencyChoice]=useState('');
  const [model,setModel]=useState<Model>('RECEIVABLES');
  const [limit,setLimit]=useState('');
  const [selected,setSelected]=useState<Account|null>(null);
  const [restricted,setRestricted]=useState(false);
  const [reason,setReason]=useState('');
  const [proof,setProof]=useState('');
  const [evidence,setEvidence]=useState('');
  const [reviewCurrency,setReviewCurrency]=useState('');
  const [reviewConfirmed,setReviewConfirmed]=useState(false);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const inFlight=useRef(false);
  const attempts=useRef(new Map<string,string>());
  const load=useCallback(async()=>{setStatement(await getJson(endpoint));},[endpoint]);
  const modelUnavailable = (value:Model) => currency === statement?.operationalAccount.currencyCode &&
    value !== selected?.financial_model && !statement.operationalModels[value].available;
  useEffect(()=>{void load().catch((e:Error)=>setError(e.message));},[load]);
  const currencyOptions=[...new Set([
    statement?.operationalAccount.currencyCode, statement?.legacy?.currency_code,
    ...(statement?.items.map(account=>account.currency_code) ?? []),
  ].filter((code):code is string => typeof code==='string' && currencyPattern.test(code)))];
  const reviewAccount=statement?.items.find(account=>account.currency_code===reviewCurrency) ??
    statement?.items.find(account=>account.currency_code===statement.operationalAccount.currencyCode) ??
    (statement?.items.length===1 ? statement.items[0] : undefined);
  const legacyPrepaid=String(statement?.legacy?.prepaid_balance ?? '');
  const legacyReserved=String(statement?.legacy?.reserved_balance ?? '');
  const knownLegacyBalances=moneyPattern.test(legacyPrepaid)&&moneyPattern.test(legacyReserved);
  const reservedClear=knownLegacyBalances&&zeroMoneyPattern.test(legacyReserved);
  const zeroPrepaid=knownLegacyBalances&&zeroMoneyPattern.test(legacyPrepaid);
  const canDocumentReview=!!reviewAccount&&reservedClear&&
    (zeroPrepaid?reviewConfirmed:evidence.trim().length>=4&&transactionIdPattern.test(proof.trim()));
  function select(account:Account|null) {
    setSelected(account);
    setCurrency(account?.currency_code ?? '');
    setCurrencyChoice(account?.currency_code ?? '');
    setModel(account?.financial_model ?? 'RECEIVABLES');
    setLimit(account?.credit_limit ?? '');
    setRestricted(account?.administratively_restricted ?? false);
    setReason(account?.restriction_reason ?? '');
  }
  async function mutate(method:string,path:string,body:unknown) {
    if(inFlight.current)return;
    inFlight.current=true;setBusy(true);setError('');
    const attempt=JSON.stringify({method,path,body});
    const key=attempts.current.get(attempt) ?? createBrowserUuid();
    attempts.current.set(attempt,key);
    try {
      await sendJson(method,path,body,{'Idempotency-Key':key});
      attempts.current.delete(attempt);
      await load();
      select(null);
      setReviewConfirmed(false);
      setProof('');setEvidence('');
    } catch(e) {setError((e as Error).message);}
    finally {inFlight.current=false;setBusy(false);}
  }
  function save() {
    if(!currencyPattern.test(currency)||!moneyPattern.test(limit)||modelUnavailable(model)||(restricted&&!reason.trim()))return;
    if(!selected){
      void mutate('POST',endpoint,{currencyCode:currency,financialModel:model,creditLimit:limit});
      return;
    }
    void mutate('PATCH',`${endpoint}/${encodeURIComponent(currency)}`,{
      expectedVersion:selected.version,financialModel:model,creditLimit:limit,
      administrativelyRestricted:restricted,restrictionReason:reason.trim()||undefined,
    });
  }
  function documentReview() {
    if (!reviewAccount||!canDocumentReview) return;
    void mutate('POST',`/v1/admin/nurses/${nurseId}/financial-reconciliation`,{
      currencyCode:reviewAccount.currency_code,
      expectedVersion:reviewAccount.version,
      evidenceReference:zeroPrepaid
        ? `أكد الموظف مراجعة الحساب القديم. الرصيد المسبق والمحجوز المسجّل صفر. الحساب المختار للتوثيق: ${reviewAccount.currency_code}.`
        : evidence.trim(),
      ...(zeroPrepaid?{}:{proofTransactionId:proof.trim()}),
    });
  }
  return <section>
    <h4>الحساب المالي</h4>
    {error && <p role="alert" className="hint err">{error}</p>}
    {statement?.legacy?.evidence_reference && <p className="hint">مرجع التسوية التاريخية: {statement.legacy.evidence_reference}</p>}
    {statement && !statement.operationalAccount.configured && <p className="hint">يحتاج الممرض إلى حساب بعملة التشغيل {statement.operationalAccount.currencyCode}.</p>}
    {statement?.legacyStatus && <section aria-label="مراجعة الحساب القديم">
      <h4>مراجعة الحساب القديم</h4>
      <p>الرصيد المسبق القديم <bdi dir="ltr">{legacyPrepaid||'—'}</bdi> · الرصيد المحجوز القديم <bdi dir="ltr">{legacyReserved||'—'}</bdi></p>
      {!statement.items.length && <p className="hint">هيّئ الحساب المالي أولًا باستخدام النموذج أدناه.</p>}
      {!knownLegacyBalances && <p className="hint">تعذر تحديد الأرصدة القديمة. حدّث البيانات قبل التوثيق.</p>}
      {knownLegacyBalances && !reservedClear && <p className="hint">يوجد رصيد قديم محجوز. أحِل الحساب إلى المسؤول المالي لمراجعة الحجوزات.</p>}
      {statement.items.length>0 && <label>الحساب المستخدم للتوثيق<select disabled={busy} value={reviewAccount?.currency_code ?? ''}
        onChange={e=>{setReviewCurrency(e.target.value);setReviewConfirmed(false);setProof('');setEvidence('');}}>
        {!reviewAccount && <option value="">اختر عملة الحساب</option>}
        {statement.items.map(account=><option key={account.currency_code} value={account.currency_code}>{account.currency_code}</option>)}
      </select></label>}
      {reviewAccount && reservedClear && <>
        {zeroPrepaid ? <>
          <p className="hint">يسجل النظام مرجع المراجعة تلقائيًا. لا تُسجَّل حركة نقدية.</p>
          <label className="check"><input type="checkbox" checked={reviewConfirmed} disabled={busy}
            onChange={e=>setReviewConfirmed(e.target.checked)}/>
            أؤكد مراجعة الحساب القديم واختيار حساب {reviewAccount.currency_code} للتوثيق
          </label>
        </> : <>
          <p className="hint">يوجد رصيد مسبق قديم. اطلب من المسؤول المالي مرجع المراجعة ومعرّف القيد الذي يثبت الرصيد والعملة.</p>
          <div className="form">
            <label>مرجع مراجعة الرصيد<input value={evidence} maxLength={200} onChange={e=>setEvidence(e.target.value)}/></label>
            <label>معرّف القيد المثبت للرصيد<input dir="ltr" value={proof} onChange={e=>setProof(e.target.value)}/></label>
          </div>
        </>}
      </>}
      <div className="actions">
        <button className="pill on" disabled={busy||!canDocumentReview} onClick={documentReview}>توثيق مراجعة الحساب القديم</button>
        {error && <button className="pill" disabled={busy} onClick={()=>{setError('');setReviewConfirmed(false);void load().catch((e:Error)=>setError(e.message));}}>تحديث البيانات</button>}
      </div>
    </section>}
    {statement && !!statement.items.length && <Table head={['العملة','النموذج','حد الائتمان','الرصيد المسبق','المسبق المحجوز','الائتمان المحجوز','المسبق المتاح','الائتمان المتاح','المستحقات','الحالة','']}
      rows={statement.items.map(a=>[a.currency_code,a.financial_model,a.credit_limit,a.prepaid_balance,a.reserved_prepaid,a.reserved_credit,a.available_prepaid,a.available_credit,a.balance,
        a.settlement_required?'موقوف ماليًا':'مهيأ',<button className="pill" onClick={()=>select(a)}>السياسة / التسوية</button>])}/>}
    <div className="form">
      <label>العملة<select disabled={!!selected||!statement||busy} value={currencyChoice}
        onChange={e=>{setCurrencyChoice(e.target.value);setCurrency(e.target.value===otherCurrency?'':e.target.value);}}>
        <option value="">اختر العملة</option>
        {currencyOptions.map(code=><option key={code} value={code} disabled={!selected&&statement?.items.some(account=>account.currency_code===code)}>
          {code===statement?.operationalAccount.currencyCode?`${code} — عملة التشغيل`:code}
        </option>)}
        <option value={otherCurrency}>عملة أخرى موثّقة</option>
      </select></label>
      {!selected && currencyChoice===otherCurrency && <label>رمز العملة الموثّقة<input dir="ltr" value={currency}
        onChange={e=>setCurrency(e.target.value.trim().toUpperCase())}/></label>}
      <label>النموذج المالي<select value={model} onChange={e=>setModel(e.target.value as Model)}>{models.map(m=><option key={m} disabled={modelUnavailable(m)}>{m}</option>)}</select></label>
      {currency === statement?.operationalAccount.currencyCode && <p className="hint">يتطلب تفعيل الرصيد المسبق مسار تمويل معتمدًا. للحسابات التشغيلية الجديدة، اختر المستحقات وحد الائتمان المعتمد.</p>}
      <label>حد الائتمان<input dir="ltr" inputMode="decimal" value={limit} onChange={e=>setLimit(e.target.value)}/></label>
      {selected && <>
        <label><input type="checkbox" checked={restricted} onChange={e=>setRestricted(e.target.checked)}/> حظر مالي إداري</label>
        {restricted && <label>سبب الحظر<input value={reason} maxLength={200} onChange={e=>setReason(e.target.value)}/></label>}
      </>}
    </div>
    <div className="actions">
      <button className="pill on" disabled={busy||!currencyPattern.test(currency)||!moneyPattern.test(limit)||modelUnavailable(model)||(restricted&&!reason.trim())} onClick={save}>{selected?'حفظ السياسة':'تهيئة الحساب'}</button>
      {selected && <button className="pill" disabled={busy} onClick={()=>select(null)}>حساب جديد</button>}
    </div>
  </section>;
}
