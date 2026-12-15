import { SegmentedControlView } from '@salilvnair/dui';
import { openTab } from './UncommittedBanner';

/** DDL or DML, at the top of either page's list */
export default function FormSwitch({ value }: { value: 'ddl' | 'insert' }) {
  return (
    <div style={{ marginBottom: 6 }}>
      <SegmentedControlView size="md" variant="rounded" fullWidth accentColor="var(--bs-accent)" value={value} onChange={v => { if (v !== value) openTab(v); }}
        options={[{ value: 'ddl', label: 'DDL, structure' }, { value: 'insert', label: 'DML, rows' }]} />
    </div>
  );
}
