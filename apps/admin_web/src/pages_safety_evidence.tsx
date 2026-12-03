import {useEffect, useState} from 'react';
import {getJson, msgOf} from './session';
import {Chip, Icon, Notice, Panel, Table} from './ui';
import {EvidenceCase, caseKinds, caseStates, evidenceDate, type EvidenceWorkspace} from './safety_evidence_case';
import {SafetyRetentionPolicy} from './safety_retention_policy';
import './safety_evidence.css';

const root = '/v1/admin/safety';

export function SafetyEvidence() {
  const [workspace,setWorkspace] = useState<EvidenceWorkspace>();
  const [tab,setTab] = useState<'reports'|'retention'>('reports');
  const [selected,setSelected] = useState<string>();
  const [input,setInput] = useState('');
  const [query,setQuery] = useState('');
  const [filter,setFilter] = useState('');
  const [page,setPage] = useState(1);
  const [revision,refresh] = useState(0);
  const [loading,setLoading] = useState(true);
  const [error,setError] = useState('');

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    const params = new URLSearchParams({q:query,state:filter,page:String(page)});
    getJson(`${root}/evidence/workspace?${params}`).then(result => {
      if (active) setWorkspace(result);
    }).catch(error => {
      if (active) {setWorkspace(undefined);setError(msgOf(error));}
    }).finally(() => {if (active) setLoading(false);});
    return () => {active = false;};
  }, [query,filter,page,revision]);

  return <section className="evidence-workspace" aria-label="الأدلة والحفظ القانوني">
    {workspace?.supervisor && <div className="evidence-nav" role="group" aria-label="أقسام الأدلة والحفظ">
      <button className="pill" aria-pressed={tab === 'reports'} onClick={() => setTab('reports')}>
        <Icon name="doc" size={16}/> البلاغات والأدلة
      </button>
      <button className="pill" aria-pressed={tab === 'retention'} onClick={() => setTab('retention')}>
        <Icon name="clock" size={16}/> سياسة الاحتفاظ
      </button>
    </div>}
    {error && <Notice tone="danger"><span role="alert">{error}</span> <button className="pill" onClick={() => refresh(n => n+1)}>إعادة المحاولة</button></Notice>}
    {tab === 'retention' && workspace?.supervisor
      ? <SafetyRetentionPolicy/>
      : selected && workspace ? <EvidenceCase key={selected} id={selected} access={workspace} onBack={() => {
        setSelected(undefined);
        refresh(n => n+1);
      }}/>
      : <Panel title={workspace?.supervisor ? 'اختيار بلاغ' : 'بلاغات التصدير المسندة إليك'}
          subtitle="افتح البلاغ لعرض الموافقات والحزم الخاصة به.">
        <form className="evidence-filter" role="search" onSubmit={event => {
          event.preventDefault();setPage(1);setQuery(input.trim());
        }}>
          <label>البحث عن بلاغ
            <input type="search" value={input} maxLength={100} onChange={event => setInput(event.currentTarget.value)}
              placeholder={workspace?.supervisor ? 'الاسم أو رقم البلاغ' : 'رقم البلاغ'}/>
          </label>
          <label>الحالة
            <select value={filter} onChange={event => {setPage(1);setFilter(event.currentTarget.value);}}>
              <option value="">كل الحالات</option>
              {Object.entries(caseStates).map(([key,label]) => <option value={key} key={key}>{label}</option>)}
            </select>
          </label>
          <button type="submit" className="pill on"><Icon name="search" size={16}/> بحث</button>
        </form>
        {loading ? <p role="status">جارٍ تحميل البلاغات…</p> : workspace && <>
          <Table head={['البلاغ','الحالة','تاريخ الفتح','']} emptyMessage="لا توجد بلاغات مطابقة."
            rows={workspace.items.map(report => [
              <div key={report.id}><strong>{caseKinds[report.kind] ?? report.kind}</strong>
                <small className="evidence-meta"><bdi>#{report.id.slice(0,8)}</bdi>{report.reporter_name && ` · ${report.reporter_name}`}</small></div>,
              <Chip tone={report.state === 'RESOLVED' ? 'success' : report.state === 'ESCALATED' ? 'danger' : 'info'}>
                {caseStates[report.state] ?? report.state}
              </Chip>,
              evidenceDate(report.opened_at),
              <button type="button" className="pill" onClick={() => setSelected(report.id)}>فتح البلاغ</button>,
            ])}/>
          {(page>1 || workspace.hasMore) && <div className="evidence-actions">
            <button type="button" className="pill" disabled={page<=1} onClick={() => setPage(n => n-1)}>السابق</button>
            <span>صفحة {page}</span>
            <button type="button" className="pill" disabled={!workspace.hasMore} onClick={() => setPage(n => n+1)}>التالي</button>
          </div>}
        </>}
      </Panel>}
  </section>;
}
