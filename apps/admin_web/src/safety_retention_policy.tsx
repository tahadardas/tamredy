import {useCallback, useEffect, useState} from 'react';
import {getJson, msgOf, sendJson} from './session';
import {Notice, Panel, Table} from './ui';
import {Modal} from './widgets';
import {evidenceDate} from './safety_evidence_case';

type Days = {pointDays:number;exportDays:number};
type Policy = {
  policy:{point_days:number;export_days:number;created_at:string}|null;
  recentRuns:{point_count:number;export_count:number;ran_at:string}[];
};
const path = '/v1/admin/safety/retention-policy';
const validDays = (value:number) => Number.isInteger(value) && value>=1 && value<=365;

export function SafetyRetentionPolicy() {
  const [rights,setRights] = useState<Policy>();
  const [point,setPoint] = useState('');
  const [bundles,setBundles] = useState('');
  const [confirm,setConfirm] = useState<Days>();
  const [revision,retry] = useState(0);
  const [loading,setLoading] = useState(true);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const close = useCallback(() => {if (!busy) {setConfirm(undefined);setError('');}},[busy]);
  useEffect(() => {
    let active = true;
    setLoading(true);setError('');
    getJson(path).then((result:Policy) => {
      if (!active) return;
      setRights(result);
      setPoint(result.policy ? String(result.policy.point_days) : '');
      setBundles(result.policy ? String(result.policy.export_days) : '');
    }).catch(error => {
      if (active) {setRights(undefined);setError(msgOf(error));}
    }).finally(() => {if (active) setLoading(false);});
    return () => {active = false;};
  },[revision]);

  const days = {pointDays:Number(point),exportDays:Number(bundles)};
  const changed = days.pointDays !== rights?.policy?.point_days || days.exportDays !== rights?.policy?.export_days;
  async function save() {
    if (!confirm || busy) return;
    setBusy(true);setError('');
    try {await sendJson('POST',path,confirm);setConfirm(undefined);retry(n => n+1);}
    catch (error) {setError(msgOf(error));}
    finally {setBusy(false);}
  }

  return <>
    <Panel title="مدد الاحتفاظ" subtitle="تُطبّق على بيانات المواقع وحزم الأدلة المؤهلة للتنظيف التلقائي.">
      {error && !confirm && <Notice tone="danger"><span role="alert">{error}</span> <button className="pill" onClick={() => retry(n => n+1)}>إعادة المحاولة</button></Notice>}
      {loading ? <p role="status">جارٍ تحميل سياسة الاحتفاظ…</p> : rights && <>
        <p className="hint">{rights.policy ? `آخر تعديل · ${evidenceDate(rights.policy.created_at)}` : 'لم تُضبط سياسة تنظيف تلقائي.'}</p>
        <form className="evidence-filter" onSubmit={event => {
          event.preventDefault();
          if (validDays(days.pointDays) && validDays(days.exportDays) && changed) setConfirm(days);
        }}>
          <label>بيانات المواقع بالأيام<input type="number" min={1} max={365} step={1} required value={point} onChange={event => setPoint(event.currentTarget.value)}/></label>
          <label>حزم الأدلة بالأيام<input type="number" min={1} max={365} step={1} required value={bundles} onChange={event => setBundles(event.currentTarget.value)}/></label>
          <button type="submit" className="pill on" disabled={!changed || !validDays(days.pointDays) || !validDays(days.exportDays)}>مراجعة التغيير</button>
        </form>
        <Notice tone="info">تستثني السياسة البلاغات المفتوحة والأدلة التي يشملها حفظ قانوني نشط.</Notice>
      </>}
    </Panel>
    {!loading && rights && <Panel title="سجل التنظيف التلقائي">
      <Table head={['وقت التنفيذ','نقاط المواقع المحذوفة','الحزم المُزالة']} emptyMessage="لا توجد عمليات تنظيف مسجّلة."
        rows={rights.recentRuns.map(run => [evidenceDate(run.ran_at),run.point_count,run.export_count])}/>
    </Panel>}
    {confirm && <Modal title="تأكيد سياسة الاحتفاظ" onClose={close} maxWidth={560}>
      <p>سيُحتفظ ببيانات المواقع {confirm.pointDays} يومًا وبحزم الأدلة {confirm.exportDays} يومًا قبل أن تصبح مؤهلة للتنظيف.</p>
      {error && <p className="err" role="alert">{error}</p>}
      <div className="evidence-actions">
        <button type="button" className="pill on" disabled={busy} onClick={() => void save()}>{busy ? 'جارٍ الحفظ…' : 'حفظ السياسة'}</button>
        <button type="button" className="pill" disabled={busy} onClick={close}>رجوع</button>
      </div>
    </Modal>}
  </>;
}
