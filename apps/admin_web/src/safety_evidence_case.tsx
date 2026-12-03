import {useCallback, useEffect, useState} from 'react';
import {api, errorAr, getJson, msgOf, sendJson} from './session';
import {Chip, Icon, Notice, Panel, Table} from './ui';
import {Modal} from './widgets';

const root = '/v1/admin/safety';
const clock = new Intl.DateTimeFormat('ar-SY',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Damascus'});
export const evidenceDate = (date: string) => clock.format(new Date(date));
export const caseStates: Record<string,string> = {
  RECEIVED:'وارد', ACKNOWLEDGED:'قيد المتابعة', ESCALATED:'مصعّد', RESOLVED:'محلول',
};
export const caseKinds: Record<string,string> = {
  SOS:'استغاثة', CHECKIN_MISSED:'تفقّد فائت', CHECKIN_HELP:'طلب مساعدة', SAFE_EXIT_REQUESTED:'طلب خروج آمن',
};
type Report = {id:string; state:string; kind:string; opened_at:string; reporter_name:string|null};
export type EvidenceWorkspace = {
  supervisor:boolean; canExport:boolean; exportConfigured:boolean; items:Report[]; hasMore:boolean;
};
type Approval = {
  id:string; exporter_name:string; purpose:string; recipient:string; case_reference:string|null;
  expires_at:string; current:boolean; exporter_active:boolean; bundle_id:string|null; sha256:string|null;
  purged_at:string|null; canGenerate:boolean; canDownload:boolean;
};
type CaseWorkspace = {report:Report; approvals:Approval[]; hasMore:boolean};
type Hold = {id:string; reference:string; reason:string; held_at:string; released_at:string|null; release_reason:string|null};
type Candidate = {id:string; name:string; role:string};
type Action = {kind:'approve'|'hold'} | {kind:'release'; hold:Hold};

function approvalLabel(approval: Approval): string {
  if (approval.purged_at) return 'أُزيل الملف وفق السياسة';
  if (!approval.exporter_active) return 'صلاحية المصدّر متوقفة';
  if (!approval.current) return 'انتهت الموافقة';
  return approval.bundle_id ? 'حزمة منشأة' : 'بانتظار إنشاء الحزمة';
}

export function EvidenceCase({id,access,onBack}: {id:string;access:EvidenceWorkspace;onBack:()=>void}) {
  const [detail,setDetail] = useState<CaseWorkspace>();
  const [holds,setHolds] = useState<Hold[]>([]);
  const [page,setPage] = useState(1);
  const [revision,refresh] = useState(0);
  const [busy,setBusy] = useState(false);
  const [loading,setLoading] = useState(true);
  const [error,setError] = useState('');
  const [loadError,setLoadError] = useState('');
  const [action,setAction] = useState<Action>();
  const base = `${root}/events/${id}`;
  const closeAction = useCallback(() => {if (!busy) {setAction(undefined);setError('');}},[busy]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError('');
    Promise.all([
      getJson(`${base}/evidence?page=${page}`) as Promise<CaseWorkspace>,
      access.supervisor ? getJson(`${base}/legal-holds`) as Promise<Hold[]> : Promise.resolve([]),
    ]).then(([next,nextHolds]) => {
      if (active) {setDetail(next);setHolds(nextHolds);}
    }).catch(error => {
      if (active) {setDetail(undefined);setHolds([]);setLoadError(msgOf(error));}
    }).finally(() => {if (active) setLoading(false);});
    return () => {active = false;};
  }, [base,access.supervisor,page,revision]);

  async function run(work:()=>Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {await work();}
    catch (error) {setError(msgOf(error));}
    finally {setBusy(false);}
  }

  async function download(bundle: string) {
    const response = await api(`${root}/exports/${bundle}`);
    if (!response.ok) throw new Error(errorAr(await response.json().catch(() => undefined),response.status));
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = `guardian-evidence-${bundle}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url),1000);
  }

  function open(next: Action) {setError('');setAction(next);}
  function save(fields: FormData) {
    if (!action) return;
    const field = (name:string) => String(fields.get(name) ?? '').trim();
    void run(async () => {
      if (action.kind === 'approve') {
        await sendJson('POST',`${base}/export-approvals`,{
          exporterId:field('exporter'),purpose:field('purpose'),recipient:field('recipient'),
          caseReference:field('reference')||undefined,
        });
        setPage(1);
      } else if (action.kind === 'hold') {
        await sendJson('POST',`${base}/legal-holds`,{reference:field('reference'),reason:field('reason')});
      } else if (action.kind === 'release') {
        await sendJson('POST',`${base}/legal-holds/${action.hold.id}/release`,{reason:field('reason')});
      }
      setAction(undefined);
      refresh(n => n+1);
    });
  }

  const report = detail?.report;
  const activeHold = holds.find(hold => !hold.released_at);
  return <>
    <div className="evidence-case-bar">
      <button className="pill" disabled={busy} onClick={onBack}>العودة إلى البلاغات</button>
      {report && <div>
        <h2>{caseKinds[report.kind] ?? report.kind} <bdi>#{id.slice(0,8)}</bdi></h2>
        <span className="hint">{caseStates[report.state] ?? report.state} · {evidenceDate(report.opened_at)}{report.reporter_name && ` · ${report.reporter_name}`}</span>
      </div>}
      <button className="pill" disabled={busy || loading} onClick={() => refresh(n => n+1)}>تحديث البلاغ</button>
    </div>
    {loadError && <Notice tone="danger"><span role="alert">{loadError}</span></Notice>}
    {error && !action && <Notice tone="danger"><span role="alert">{error}</span></Notice>}
    {loading && <p role="status">جارٍ تحميل السجل…</p>}
    {detail && !loading && <>
      <Panel title="الموافقات وحزم الأدلة" subtitle={access.supervisor
        ? 'يسجّل المشرف الموافقة، ثم ينشئ الموظف المحدد الحزمة وينزّلها من حسابه.'
        : 'تستطيع إنشاء الحزمة وتنزيلها طوال سريان الموافقة.'}
        action={access.supervisor && <button className="pill on" onClick={() => open({kind:'approve'})} disabled={busy}>تسجيل موافقة</button>}>
        {!access.exportConfigured && <Notice>إنشاء الحزم وتنزيلها يتطلب ضبط مفتاح تشفير الأدلة على الخادم.</Notice>}
        <Table head={['الغرض والجهة','موظف التصدير','انتهاء الموافقة','الحالة والإجراء']}
          emptyMessage="لا توجد موافقات مسجلة لهذا البلاغ."
          rows={detail.approvals.map(approval => [
            <div key={approval.id}><strong>{approval.purpose}</strong>
              <small className="evidence-meta">{approval.recipient}{approval.case_reference && ` · ${approval.case_reference}`}</small></div>,
            approval.exporter_name,
            evidenceDate(approval.expires_at),
            <div key="actions" className="evidence-cell-actions">
              <Chip tone={approval.purged_at || !approval.current ? 'default' : approval.bundle_id ? 'success' : 'info'}>
                {approvalLabel(approval)}
              </Chip>
              {approval.canGenerate && <button className="pill on" disabled={busy} onClick={() => void run(async () => {
                await sendJson('POST',`${base}/export`,{approvalId:approval.id});refresh(n => n+1);
              })}>إنشاء الحزمة</button>}
              {approval.canDownload && approval.bundle_id && <button className="pill on" disabled={busy} onClick={() => {
                if (approval.bundle_id) void run(() => download(approval.bundle_id!));
              }}><Icon name="download" size={16}/> تنزيل الحزمة</button>}
              {approval.sha256 && <details><summary>بصمة الملف</summary><code className="evidence-hash" dir="ltr">{approval.sha256}</code></details>}
            </div>,
          ])}/>
        {(page>1 || detail.hasMore) && <div className="evidence-actions">
          <button className="pill" disabled={busy || page<=1} onClick={() => setPage(n => n-1)}>السابق</button>
          <span>صفحة {page}</span>
          <button className="pill" disabled={busy || !detail.hasMore} onClick={() => setPage(n => n+1)}>التالي</button>
        </div>}
      </Panel>
      {access.supervisor && <Panel title="الحفظ القانوني" subtitle="يمنع الحفظ النشط التنظيف التلقائي لأدلة هذا البلاغ."
        action={<button className="pill" disabled={busy} onClick={() => open(activeHold ? {kind:'release',hold:activeHold} : {kind:'hold'})}>
          {activeHold ? 'إنهاء الحفظ' : 'تفعيل الحفظ'}
        </button>}>
        <Table head={['المرجع والسبب','تاريخ التفعيل','الحالة']}
          emptyMessage="لا يوجد سجل حفظ لهذا البلاغ."
          rows={holds.map(hold => [
            <div key={hold.id}><strong>{hold.reference}</strong><small className="evidence-meta">{hold.reason}</small></div>,
            evidenceDate(hold.held_at),
            hold.released_at
              ? <div key="released"><Chip>منتهٍ</Chip><small className="evidence-meta">{evidenceDate(hold.released_at)} · {hold.release_reason}</small></div>
              : <Chip tone="success">حفظ نشط</Chip>,
          ])}/>
      </Panel>}
    </>}
    {action && <EvidenceAction action={action} busy={busy} error={error} onClose={closeAction} onSave={save}/>}
  </>;
}

function EvidenceAction({action,busy,error,onClose,onSave}: {
  action:Action;busy:boolean;error:string;onClose:()=>void;onSave:(fields:FormData)=>void;
}) {
  const [candidates,setCandidates] = useState<Candidate[]>([]);
  const [query,setQuery] = useState('');
  const [search,setSearch] = useState('');
  const [loading,setLoading] = useState(action.kind === 'approve');
  const [lookupError,setLookupError] = useState('');
  const [revision,retry] = useState(0);
  useEffect(() => {
    if (action.kind !== 'approve') return;
    let active = true;
    setLookupError('');setLoading(true);
    getJson(`${root}/evidence/exporters?q=${encodeURIComponent(search)}`).then(rows => {
      if (active) setCandidates(rows);
    }).catch(error => {
      if (active) {setCandidates([]);setLookupError(msgOf(error));}
    }).finally(() => {if (active) setLoading(false);});
    return () => {active = false;};
  },[action.kind,search,revision]);

  const title = action.kind === 'approve' ? 'تسجيل موافقة تصدير' : action.kind === 'hold' ? 'تفعيل الحفظ القانوني' : 'إنهاء الحفظ القانوني';
  return <Modal title={title} onClose={onClose} maxWidth={620}>
    <form className="evidence-form" onSubmit={event => {
      event.preventDefault();onSave(new FormData(event.currentTarget));
    }}>
      {action.kind === 'approve' ? <>
        <div className="evidence-actions">
          <label>البحث عن الموظف<input type="search" maxLength={100} disabled={busy} value={query} onChange={event => setQuery(event.currentTarget.value)}/></label>
          <button type="button" className="pill" disabled={loading || busy} onClick={() => {
            setSearch(query.trim());retry(n => n+1);
          }}>بحث</button>
        </div>
        <label>الموظف المخوّل بالتصدير
          <select name="exporter" required disabled={busy || loading || !candidates.length} defaultValue="">
            <option value="" disabled>{loading ? 'جارٍ تحميل الموظفين…' : 'اختر موظفًا'}</option>
            {candidates.map(candidate => <option value={candidate.id} key={candidate.id}>{candidate.name} · {candidate.role === 'ADMIN' ? 'مشرف' : 'مراجع سريري'}</option>)}
          </select>
        </label>
        {lookupError && <p role="alert" className="err">{lookupError}</p>}
        {!loading && !lookupError && !candidates.length && <Notice>لا يوجد موظف آخر مخوّل يطابق البحث. التصدير يتطلب موافقة المشرف وحسابًا مستقلًا للتنفيذ.</Notice>}
        <label>غرض التصدير<textarea name="purpose" required maxLength={240} disabled={busy}/></label>
        <label>الجهة المستلمة<input name="recipient" required maxLength={160} disabled={busy}/></label>
        <label>مرجع المعاملة (اختياري)<input name="reference" maxLength={120} disabled={busy}/></label>
      </> : <>
        {action.kind === 'hold'
          ? <label>مرجع الحفظ<input name="reference" required maxLength={120} disabled={busy}/></label>
          : <p>قد يصبح هذا البلاغ خاضعًا للتنظيف التلقائي بعد إنهاء الحفظ، حسب سياسة الاحتفاظ.</p>}
        <label>{action.kind === 'release' ? 'سبب إنهاء الحفظ' : 'سبب الحفظ'}<textarea name="reason" required maxLength={240} disabled={busy}/></label>
      </>}
      {error && <p role="alert" className="err">{error}</p>}
      <div className="evidence-actions">
        <button className={action.kind === 'release' ? 'pill danger' : 'pill on'}
          disabled={busy || (action.kind === 'approve' && (loading || !candidates.length))}>
          {busy ? 'جارٍ الحفظ…' : title}
        </button>
        <button className="pill" type="button" onClick={onClose} disabled={busy}>رجوع</button>
      </div>
    </form>
  </Modal>;
}
